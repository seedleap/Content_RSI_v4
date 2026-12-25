"""Content_RSI_v4's narrow adapter to the installed explore_pid_queue.py. No raw queue leaves Python."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sys


def digest(items):
    return hashlib.sha256(json.dumps(items, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def load_tool(script):
    spec = importlib.util.spec_from_file_location("explore_pid_queue", script)
    tool = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = tool
    spec.loader.exec_module(tool)
    return tool, Path(os.environ.get("CONTENT_RSI_V4_EXPLORE_CONFIG") or tool.DEFAULT_ADMIN_CONFIG_PATH)


def http_call(tool, diagnostic):
    """The installed transport with our client name. Notes why the site refused a request."""
    transport = getattr(tool, "_default_http_call", None)
    if transport is None:
        return None
    version = json.loads((Path(__file__).resolve().parents[2] / "package.json").read_text())["version"]

    def request(method, url, headers, payload, timeout):
        result = transport(method, url, {**headers, "User-Agent": "Content-RSI-V4/" + version}, payload, timeout)
        status, _, body = result
        diagnostic.clear()
        if status in (401, 403, 429):
            diagnostic["problem"] = str(status)
            if status == 403:
                try:
                    error = json.loads(body)
                    if isinstance(error, dict) and str(error.get("error_code")) == "1010":
                        diagnostic["problem"] = "cloudflare1010"
                except (ValueError, TypeError):
                    pass
        return result

    return request


def admin_client(tool, config, diagnostic):
    # The installed client exposes its transport as a constructor argument.
    # Keep its authentication, redirect policy, timeouts and response handling.
    request = http_call(tool, diagnostic)
    if request is None:
        return tool.AdminExploreClient(config_path=config)
    return tool.AdminExploreClient(config_path=config, http_call=request)


def main():
    script, project, vv, *expected = sys.argv[1:]
    tool, config = load_tool(script)
    staging = tool.load_ops_catalog()["stagingPids"]
    head = tool.validate_explore_items([{"pid": project, "vv": int(vv)}], staging_pids=staging)
    pid = head[0]["pid"]
    diagnostic = {}
    client = admin_client(tool, config, diagnostic)

    def snapshot(response):
        cur = response["current"]
        version = cur["version"]
        if cur["status"] != "synced" or not re.fullmatch(r"[1-9]\d*", version):
            raise ValueError("Unsettled queue")
        items = cur.get("items")
        if items is None and isinstance(cur.get("pids"), list):
            items = [{"pid": p, "vv": cur["target_vv"]} for p in cur["pids"]]
        if not isinstance(items, list) or str(cur.get("pid_count", len(items))) != str(len(items)):
            raise ValueError("Incomplete queue")
        for row in items:
            if not re.fullmatch(r"[1-9]\d*", str(row["vv"])):
                raise ValueError("Bad VV")
        rows = tool.validate_explore_items(items, allow_empty=True, staging_pids=staging)
        existing = next((i["vv"] for i in rows if i["pid"] == pid), None)
        return dict(version=version, currentVv=existing, queueHash=digest(rows),
                    plannedHash=digest(rows if existing else head + rows))

    if not expected:
        try:
            return snapshot(client.get_list())
        except Exception:
            if diagnostic:
                return diagnostic
            raise

    # The original tool takes its own lock, backs up, checks the version and preserves the tail.
    # Also reject an incomplete GET or a different payload even if a version is reused.
    version, planned = expected

    class Guard:
        sent = False
        conflict = False

        def get_list(self):
            response = client.get_list()
            view = snapshot(response)
            self.conflict = view["version"] != version
            if self.conflict or view["currentVv"] or view["plannedHash"] != planned:
                raise ValueError("Queue changed")
            return response

        def put_list(self, items, *, expected_version):
            if expected_version != version or digest(items) != planned:
                raise ValueError("Payload changed")
            self.sent = True
            try:
                return client.put_list(items, expected_version=version)
            except tool.VersionConflictError:
                self.sent = False  # HTTP 409 refused the write.
                self.conflict = True
                raise

    guard = Guard()
    try:
        result = tool.sync_explore_queue(guard, head, apply=True, expected_version=version,
                                         preserve_remote=True, staging_pids=staging, max_sync_retries=0)
    except Exception:
        if not guard.sent:
            return {"notSubmitted": True, "conflict": guard.conflict, **diagnostic}
        raise
    if result["action"] != "published_new_version" or result["synced"] is not True:
        raise ValueError("Sync not confirmed")
    view = snapshot(client.get_list())
    if view["version"] != result["remoteAfter"]["version"]:
        raise ValueError("Readback version changed")
    return view


if __name__ == "__main__":
    try:
        print(json.dumps(main()))
    except Exception:
        # Exceptions from the client may contain credentials or other games' information.
        sys.exit(1)
