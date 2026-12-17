"""Test double for the installed explore_pid_queue.py. The list lives in $LOOPIT_OPS_DATA_DIR/queue.json."""
import json
import os
from pathlib import Path

ROOT = Path(os.environ["LOOPIT_OPS_DATA_DIR"])
DEFAULT_ADMIN_CONFIG_PATH = ROOT / "default-admin.json"
SECRET = "secret-must-not-leak"


def mode():
    return (ROOT / "mode").read_text()


class VersionConflictError(Exception):
    pass


def load_ops_catalog():
    pid = json.loads((ROOT / "release.json").read_text())["results"][0]["projectId"]
    return {"stagingPids": ["staging-pid"] + ([pid] if mode() == "staging" else [])}


def validate_explore_items(items, allow_empty=False, staging_pids=()):
    rows = []
    for item in items:
        pid, vv = str(item["pid"]), int(item["vv"])
        if pid in staging_pids or vv <= 0 or pid in [r["pid"] for r in rows]:
            raise ValueError("rejected item " + SECRET)
        rows.append({"pid": pid, "vv": vv})
    if not rows and not allow_empty:
        raise ValueError("empty list")
    return rows


def _default_http_call(method, url, headers, payload, timeout):
    assert headers["User-Agent"].startswith("Content-RSI-V4/")
    with open(ROOT / "calls", "a") as log:
        log.write(method + "\n")
    current = mode()
    if current == "cloudflare":
        return 403, {}, json.dumps({"error_code": 1010, "detail": SECRET})
    if current == "denied":
        return 403, {}, json.dumps({"detail": SECRET})
    file = ROOT / "queue.json"
    queue = json.loads(file.read_text())
    if method == "GET":
        return 200, {}, json.dumps({"current": queue})
    if current == "refused" or payload["expected_version"] != queue["version"]:
        return 409, {}, "{}"
    items = payload["items"][:1] if current == "lost-tail" else payload["items"]
    queue.update(version=str(int(queue["version"]) + 1), items=items, pid_count=len(items))
    file.write_text(json.dumps(queue))
    if current == "lost-reply":
        raise ConnectionError("connection reset " + SECRET)
    return 200, {}, json.dumps({"current": queue})


class AdminExploreClient:
    def __init__(self, config_path, http_call=_default_http_call):
        assert str(config_path) == os.environ["CONTENT_RSI_V4_EXPLORE_CONFIG"]
        self.http_call = http_call

    def _request(self, method, payload=None):
        status, _, body = self.http_call(method, "https://admin.invalid/explore",
                                         {"Authorization": "Bearer " + SECRET}, payload, 30)
        if status == 409:
            raise VersionConflictError(SECRET)
        if status != 200:
            raise RuntimeError("HTTP %s %s" % (status, SECRET))
        return json.loads(body)

    def get_list(self):
        return self._request("GET")

    def put_list(self, items, *, expected_version):
        return self._request("PUT", {"items": items, "expected_version": expected_version})


def sync_explore_queue(client, head, *, apply, expected_version, preserve_remote, staging_pids, max_sync_retries):
    assert apply and preserve_remote and max_sync_retries == 0
    if mode() == "conflict":
        # Another session publishes between our check and this sync.
        file = ROOT / "queue.json"
        queue = json.loads(file.read_text())
        items = [{"pid": "other-session", "vv": 14}] + queue["items"]
        queue.update(version=str(int(queue["version"]) + 1), items=items, pid_count=len(items))
        file.write_text(json.dumps(queue))
    current = client.get_list()["current"]
    if current["version"] != expected_version:
        raise VersionConflictError()
    rows = validate_explore_items(current["items"], allow_empty=True, staging_pids=staging_pids)
    pids = {row["pid"] for row in head}
    result = client.put_list(head + [row for row in rows if row["pid"] not in pids], expected_version=expected_version)
    return {"action": "published_new_version", "synced": True, "remoteAfter": {"version": result["current"]["version"]}}
