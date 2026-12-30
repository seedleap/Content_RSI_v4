"""Test double for the installed explore_pid_queue.py. The list lives in $LOOPIT_OPS_DATA_DIR/queue.json.
The same fake site serves the source list used by tag.py from sources.json."""
import fcntl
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


def sources(method, path, headers, payload):
    """产线来源名单，按接口说明应答。sources-mode 每行是下一次请求的意外，用完后恢复正常。"""
    assert headers["Authorization"] == "Bearer " + SECRET
    with open(ROOT / "sources.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        file, plan = ROOT / "sources.json", ROOT / "sources-mode"
        steps = plan.read_text().split("\n") if plan.exists() else []
        step = steps.pop(0) if steps and steps != [""] else ""
        plan.write_text("\n".join(steps))
        with open(ROOT / "calls", "a") as log:
            log.write("%s %s%s\n" % (method, path, " " + step if step else ""))
        if step.isdigit():
            return int(step), {}, json.dumps({"detail": SECRET})
        if step == "down":
            raise ConnectionError("connection reset " + SECRET)
        if step == "broken":
            raise TypeError("unexpected argument " + SECRET)
        if step == "odd":
            return 200, {}, json.dumps({"rows": [SECRET]})
        state = json.loads(file.read_text())
        if step == "rival":
            state.update(version=str(int(state["version"]) + 1), pids=state["pids"] + ["rival-" + state["version"]])
            file.write_text(json.dumps(state))
        if method == "GET":
            body = {"generation_source": "video", **state}
            return 200, {}, json.dumps({"data": body} if step == "wrapped" else body)
        assert method == "POST" and headers["Content-Type"] == "application/json"
        state["pids"] = state["pids"] or []
        if payload["expected_version"] != state["version"]:
            return 409, {}, json.dumps({"detail": SECRET})
        if path.endswith("/retry"):
            state["synced"] = step != "unsynced"
        else:
            pids = payload["pids"]
            if set(pids) & set(state["pids"]) or len(state["pids"]) + len(pids) > 5000:
                return 400, {}, json.dumps({"detail": SECRET})
            state.update(version=str(int(state["version"]) + 1), pids=state["pids"] + pids, synced=step != "unsynced")
        file.write_text(json.dumps(state))
        if step == "lost":
            raise ConnectionError("connection reset " + SECRET)
        return 200, {}, json.dumps({**state, "superseded": False})


def _default_http_call(method, url, headers, payload, timeout):
    """与真实客户端一致，请求体只收编码后的 JSON 字节，字典要由调用方先转换。"""
    assert headers["User-Agent"].startswith("Content-RSI-V4/")
    if payload is not None:
        if not isinstance(payload, bytes):
            raise TypeError("request body must be bytes " + SECRET)
        payload = json.loads(payload)
    if url.startswith("https://admin.invalid/sources/"):
        return sources(method, url.removeprefix("https://admin.invalid"), headers, payload)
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
        data = None if payload is None else json.dumps(payload).encode()
        status, _, body = self.http_call(method, "https://admin.invalid/explore",
                                         {"Authorization": "Bearer " + SECRET}, data, 30)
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
    head = validate_explore_items(head, staging_pids=staging_pids)
    rows = validate_explore_items(current["items"], allow_empty=True)
    pids = {row["pid"] for row in head}
    result = client.put_list(head + [row for row in rows if row["pid"] not in pids], expected_version=expected_version)
    return {"action": "published_new_version", "synced": True, "remoteAfter": {"version": result["current"]["version"]}}
