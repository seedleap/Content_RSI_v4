"""工坊共用的后台客户端。地址和会话只从私有配置读取，保留旧工坊使用的调用接口。"""
import base64
import fcntl
import hashlib
import json
import os
import re
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener

OPS = Path(os.environ.get("LOOPIT_OPS_DATA_DIR") or "~/.loopit-ops").expanduser()
DEFAULT_ADMIN_CONFIG_PATH = OPS / "admin-explore.json"
QUEUE = OPS / "explore-queue"
LIST = "/api/game-probe/explore-pid-list"


class VersionConflictError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HTTPError(req.full_url, code, "redirect", headers, fp)


def _default_http_call(method, url, headers, body, timeout):
    req = Request(url, data=body, headers=headers, method=method)
    try:
        response = build_opener(NoRedirect).open(req, timeout=timeout)
    except HTTPError as e:
        response = e
    with response:
        return response.code, {k.lower(): v for k, v in response.headers.items()}, response.read()


@contextmanager
def locked(path):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def write_private(path, value):
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf8") as out:
            json.dump(value, out, ensure_ascii=False)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def bearer(value):
    return re.sub(r"(?i)^bearer\s+", "", (value or "").strip())


def expires(token):
    # 仅用于决定何时续期。登录和权限一律由后台判断。
    try:
        return int(json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "==="))["exp"])
    except (ValueError, TypeError, IndexError, KeyError, OverflowError):
        return 0


class AdminExploreClient:
    def __init__(self, config_path, http_call=_default_http_call):
        self.path = Path(config_path)
        self.http = http_call
        self.base_url = self.token = self.refresh = ""
        self.load()

    def load(self):
        cfg = json.loads(self.path.read_text(encoding="utf8"))
        origin = (cfg.get("baseUrl") or cfg.get("base_url") or "").strip().rstrip("/")
        url = urlsplit(origin)
        if (url.scheme != "https" or not url.hostname or url.username is not None or url.path
                or url.query or url.fragment or (self.base_url and self.base_url != origin)):
            raise ValueError("后台地址无效或已更换")
        self.base_url = origin
        self.token = bearer(cfg.get("token") or cfg.get("accessToken") or cfg.get("access_token"))
        self.refresh = bearer(cfg.get("refreshToken") or cfg.get("refresh_token") or cfg.get("admin_refresh_token"))
        return cfg

    def update(self, sliding=None):
        # 与旧客户端共用配置锁。并发时先重新读取，避免用旧会话覆盖刚轮换的登录。
        previous = self.token, self.refresh
        with locked(self.path.with_name("." + self.path.name + ".lock")):
            cfg = self.load()
            if sliding:
                if not expires(sliding) or expires(sliding) < expires(self.token) or previous != (self.token, self.refresh):
                    return
                self.token = sliding
            else:
                if previous != (self.token, self.refresh) and self.token:
                    return
                if not self.refresh:
                    raise ValueError("需要后台登录")
                status, _, raw = self.http("POST", self.base_url + "/api/auth/refresh",
                                           {"Content-Type": "application/json", "Accept": "application/json"},
                                           json.dumps({"refresh_token": self.refresh}).encode(), 20)
                data = json.loads(raw)
                if status != 200 or data.get("status") != "ok" or not data.get("token"):
                    raise ValueError("后台登录已失效")
                self.token = bearer(data["token"])
                self.refresh = bearer(data.get("refreshToken") or data.get("refresh_token")) or self.refresh
            cfg.update(token=self.token, refreshToken=self.refresh, updatedAt=datetime.now(timezone.utc).isoformat(),
                       source="sliding-header" if sliding else "refresh-api")
            write_private(self.path, cfg)

    def headers(self):
        now = time.time()
        exp = expires(self.refresh)
        if self.refresh and (expires(self.token) <= now + 300 or (exp and exp <= now + 86400)):
            self.update()
        if not self.token:
            raise ValueError("缺少后台登录")
        return {"Authorization": "Bearer " + self.token, "Accept": "application/json"}

    def _request_json(self, method, path, payload=None, allow_statuses=(200,)):
        body = None if payload is None else json.dumps(payload, ensure_ascii=False).encode()
        headers = self.headers()
        if body is not None:
            headers["Content-Type"] = "application/json"
        for attempt in range(2):
            status, reply, raw = self.http(method, self.base_url + path, headers, body, 20)
            sliding = bearer(reply.get("x-admin-auth-token"))
            if sliding:
                self.update(sliding)
            try:
                data = json.loads(raw)
            except ValueError:
                data = {}
            if not isinstance(data, dict):
                data = {}
            expired = status == 401 or (data.get("success") is False and
                                       str(data.get("errorCode", data.get("code"))) == "401")
            # 只允许读请求在明确失效后续期再查。签发和投放的请求不会自动重发。
            if expired and self.refresh and not attempt and method == "GET":
                self.update()
                headers["Authorization"] = "Bearer " + self.token
                continue
            if status not in allow_statuses or expired:
                raise ValueError("后台请求未通过")
            return status, data

    def get_list(self):
        _, data = self._request_json("GET", LIST)
        if data.get("success") is False:
            raise ValueError("名单读取失败")
        return data.get("data", data)

    def put_list(self, items, *, expected_version):
        status, data = self._request_json("PUT", LIST, {"items": items, "expected_version": expected_version}, (200, 409))
        if status == 409:
            raise VersionConflictError()
        if data.get("success") is False:
            raise ValueError("名单更新未确认")
        return data.get("data", data)


def load_ops_catalog():
    """只取测试项目。历史测试名单随私有数据保留，不连接旧工坊或扫描旧运营目录。"""
    profiles = Path(os.environ.get("LOOPIT_PROFILES_DIR") or "~/.loopit-profiles").expanduser()
    games = Path(os.environ.get("CONTENT_RSI_V4_GAMES_DIR") or Path(__file__).resolve().parents[2] / "games")
    history = QUEUE / "staging-pids.json"
    previous = json.loads(history.read_text()) if history.exists() else []
    if not isinstance(previous, list) or not all(isinstance(pid, str) and pid.strip() for pid in previous):
        raise ValueError("历史测试项目名单无效")
    staging = set(previous)
    for paths in ((profiles / "staging/bindings").rglob("*.json"), games.glob("*/releases/staging.json")):
        for file in paths:
            if file.is_symlink():
                raise ValueError("测试项目记录路径异常")
            row = json.loads(file.read_text())
            if isinstance(row, dict):
                pid = row.get("projectId") or row.get("pid")
                if pid:
                    staging.add(pid)
    return {"stagingPids": {pid.strip().lower() for pid in staging}}


def validate_explore_items(items, *, allow_empty=False, staging_pids=()):
    if not isinstance(items, list) or len(items) > 5000 or (not items and not allow_empty):
        raise ValueError("名单大小无效")
    seen, rows = set(), []
    for row in items:
        pid, vv = row["pid"].strip(), int(row["vv"])
        if not pid or pid.lower() in staging_pids or pid.lower() in seen or not 1 <= vv <= 2147483647:
            raise ValueError("项目或额度无效")
        seen.add(pid.lower())
        if re.fullmatch(r"[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}", pid):
            pid = pid.lower()
        rows.append({"pid": pid, "vv": vv})
    return rows


def sync_explore_queue(client, head, *, apply, expected_version, preserve_remote, staging_pids, max_sync_retries):
    """只支持工坊的单项追加。explore.py 的 Guard 还会核对名单摘要与预期版本。"""
    if (not apply or not preserve_remote or max_sync_retries or len(head) != 1
            or not re.fullmatch(r"[1-9]\d*", expected_version)):
        raise ValueError("无效推荐请求")
    backups = QUEUE / "backups"
    backups.mkdir(parents=True, exist_ok=True, mode=0o700)
    with locked(QUEUE / ".sync.lock"):
        before = client.get_list()
        cur = before["current"]
        if cur["version"] != expected_version or cur["status"] != "synced":
            raise VersionConflictError()
        tail = cur.get("items")
        if tail is None:
            tail = [{"pid": p, "vv": cur["target_vv"]} for p in cur["pids"]]
        head = validate_explore_items(head, staging_pids=staging_pids)
        items = validate_explore_items(head + tail)
        digest = hashlib.sha256(json.dumps(before, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        write_private(backups / f"{time.time_ns()}_v{expected_version}_preput_{digest[:8]}.json", {
            "schema": "loopit-explore-pid-list-backup/v1", "backedUpAt": datetime.now(timezone.utc).isoformat(),
            "sourceEndpoint": "GET " + LIST, "rawResponseSha256": digest,
            "rawResponse": {"success": True, "data": before},
        })
        if client.get_list()["current"]["version"] != expected_version:
            raise VersionConflictError()
        after = client.put_list(items, expected_version=expected_version)
        return {"action": "published_new_version", "synced": after.get("status") == "synced",
                "remoteAfter": {"version": str(after.get("version") or "")}}
