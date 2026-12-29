"""Loopit Admin production client. No key material in exceptions, logs or argv."""
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone

API = "https://api.loopit.me/api/v1/codex/local"
KEYS = "/api/codex-mcp-keys"
SCOPES = ["backend.deploy", "game.publish", "project.manage"]
DAYS = 90
SECRET = re.compile(r"lpk_prod_([1-9][0-9]{0,18})_[A-Za-z0-9_-]{43}")


class Stop(Exception):
    """Only locally authored, display-safe status codes go here."""


def require(ok, code):
    if not ok:
        raise Stop(code)


def key_id(secret):
    match = SECRET.fullmatch(secret) if isinstance(secret, str) else None
    require(match, "invalid_key_format")
    return match[1]


def valid_name(nick, prefix):
    return (isinstance(nick, str) and nick.strip() == nick and bool(nick)
            and not re.search(r"[\x00-\x1f\x7f]|lpk_", nick, re.I)
            and len((prefix + nick).encode("utf-16-le")) <= 128)


def receipt(meta, uid, nick, kid, prefix):
    """Keep only the public portion needed to verify and resume this UID."""
    require(valid_name(nick, prefix) and isinstance(kid, str) and kid.isascii() and kid.isdigit(),
            "metadata_mismatch")
    expected = dict(uid=uid, key_id=kid, env="prod", name=prefix + nick, status="active")
    require(all(meta.get(k) == v for k, v in expected.items())
            and sorted(meta.get("scopes") or []) == SCOPES
            and not meta.get("revoked_at"), "metadata_mismatch")
    try:
        start, end = (datetime.fromisoformat(meta[k].replace("Z", "+00:00"))
                      for k in ("created_at", "expires_at"))
        require(abs((end-start).total_seconds() - DAYS*86400) < 2
                and end > datetime.now(timezone.utc), "expiry_mismatch")
    except (ValueError, TypeError, KeyError, AttributeError):
        raise Stop("expiry_mismatch") from None
    return dict(expected, scopes=SCOPES, created_at=meta["created_at"], expires_at=meta["expires_at"])


class Admin:
    """Use the same authenticated transport as V4. Never replay an issuance POST."""
    def __init__(self, repo, settings):
        sys.path.insert(0, str(repo))
        from system.recommend import admin as tool
        from system.recommend.explore import http_call
        origin, self.prefix = settings["origin"], settings["prefix"]
        require(isinstance(self.prefix, str) and self.prefix.strip() and valid_name("a", self.prefix)
                and origin.startswith("https://"), "invalid_admin_settings")
        self.diagnostic = {}
        transport = http_call(tool, self.diagnostic)
        require(transport, "missing_transport")
        self.sent = set()

        def guarded(method, url, headers, body, timeout):
            if method == "POST" and url == origin + KEYS:
                uid = json.loads(body)["uid"]
                require(uid not in self.sent, "blocked_replay")
                self.sent.add(uid)
            else:
                require((method == "GET" and url.startswith(origin + KEYS))
                        or (method == "POST" and url == origin + "/api/auth/refresh"),
                        "unexpected_destination")
            return transport(method, url, headers, body, timeout)

        self.client = tool.AdminExploreClient(config_path=tool.DEFAULT_ADMIN_CONFIG_PATH, http_call=guarded)
        require(self.client.base_url == origin, "wrong_admin_environment")

    def request(self, suffix, payload=None):
        writing = payload is not None
        self.diagnostic.clear()
        try:
            status, reply = self.client._request_json(
                "POST" if writing else "GET", KEYS + suffix, payload=payload,
                allow_statuses=(200, 201, 400, 403, 409, 422, 429))
        except Exception:
            problem = self.diagnostic.get("problem")
            if problem in ("401", "403", "429", "cloudflare1010"):
                raise Stop("admin_" + problem) from None
            raise Stop("issue_unknown" if writing else "admin_unavailable") from None
        if status in (401, 403, 429):
            raise Stop("admin_" + str(status))
        data = reply.get("data")
        if status in (200, 201) and reply.get("success") is True and isinstance(data, dict):
            return data
        reason = data.get("reason") if isinstance(data, dict) else None
        if writing and reason in ("key_limit_reached", "account_unavailable"):
            raise Stop(reason)
        raise Stop("issue_unknown" if writing else "admin_unavailable")

    def preview(self, uid, importing=False):
        view = self.request("/user-preview?uid=" + uid)
        user = view["user"]
        require(user["uid"] == uid, "preview_mismatch")
        nick = (user.get("nickname") or "").strip()
        count, limit = view["active_key_count"], view["max_active_keys"]
        require(type(count) is int and type(limit) is int and count >= 0 and limit > 0,
                "preview_mismatch")
        if not importing and count >= min(2, limit):
            return "full", ""
        if user.get("account_status") != "active" or user.get("banned"):
            return "ineligible", ""
        if not valid_name(nick, self.prefix):
            return "check_nickname", ""
        if importing:
            return "import", nick
        if view.get("eligible") is not True or user.get("eligible") is not True:
            return "ineligible", nick
        if count:
            page = self.request("?uid=" + uid + "&status=active")
            active = page["items"]
            require(all(k["uid"] == uid and k["env"] == "prod" and k["status"] == "active"
                        for k in active), "preview_changed")
            if len(active) >= min(2, limit):
                return "full", nick
            require(not page.get("has_more") and len(active) == count, "preview_changed")
            if any(k["name"].startswith(self.prefix) for k in active):
                return "same_name", nick
        return "ready", nick

    def detail(self, kid):
        require(kid.isascii() and kid.isdigit(), "invalid_key_id")
        return self.request("/" + kid)["key"]

    def issue(self, uid, nick):
        return self.request("", dict(uid=uid, name=self.prefix + nick, scopes=SCOPES,
                                     expires_in_days=DAYS))


def logged_in(binary, home):
    env = {k: os.environ[k] for k in ("HOME", "LANG", "PATH", "TMPDIR") if k in os.environ}
    env.update(LOOPIT_HOME=str(home), LOOPIT_NO_BROWSER="1", CI="true")
    try:
        result = subprocess.run([str(binary), "projects"], env=env, cwd=home,
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=35)
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False
