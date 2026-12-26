"""把一个正式号 PID 登记到后台的产线来源名单，也可以只查询。完整名单不离开 Python。

登录沿用本机推荐工具：先让它照常读一次推荐名单，再用同一后台地址和请求头访问来源名单。
接口只追加，每次写入都带刚读到的版本。写完一律重新读取，以读到的名单为准，
所以断线、版本冲突或重复执行都不会重复登记，也不会改动别的 PID。
"""
import json
from pathlib import Path
import random
import re
import sys
import time
from urllib.parse import urlsplit

sys.path.append(str(Path(__file__).resolve().parent))
from explore import http_call, load_tool  # noqa: E402

LIMIT = 5000
TURNS = 6
TIMEOUT = 10
DEADLINE = 40


class Stop(Exception):
    """再试也没有用，参数是交给调用方的原因代号。"""


class Lost(Exception):
    """没有拿到明确答复，重新读取名单才知道结果。"""


def connect(script, diagnostic):
    tool, config = load_tool(script)
    call = http_call(tool, diagnostic)
    if call is None:
        raise Stop("tool")
    seen = {}

    def watch(method, url, headers, payload, timeout):
        result = call(method, url, headers, payload, timeout)
        if method == "GET" and result[0] == 200:
            seen.update(url=url, headers=dict(headers))
        return result

    try:
        tool.AdminExploreClient(config_path=config, http_call=watch).get_list()
    except Exception:
        # 推荐名单自身的状态与这里无关，读到了就能用。
        if not seen:
            raise Stop(diagnostic.get("problem", "login")) from None
    url = urlsplit(seen["url"])
    return call, url.scheme + "://" + url.netloc, seen["headers"]


def unwrap(row):
    # 接口说明没有写外层结构，直接返回或包在 data、current 里都接受。
    found = {}
    while isinstance(row, dict):
        found.update(row)
        row = next((row[key] for key in ("data", "current") if isinstance(row.get(key), dict)), None)
    return found


def parse(body):
    try:
        row = unwrap(json.loads(body))
        version, synced = row["version"], row["synced"]
        pids = [] if row["pids"] is None else row["pids"]
    except (ValueError, TypeError, KeyError):
        raise Stop("format") from None
    if not (isinstance(version, str) and re.fullmatch(r"\d+", version) and isinstance(synced, bool)
            and isinstance(pids, list) and all(isinstance(p, str) for p in pids)):
        raise Stop("format")
    return version, pids, synced


def main(script, api, pid, mode):
    diagnostic = {}
    state = {"listed": False, "synced": False}

    def send(method, path="", payload=None):
        extra = {}
        if payload is not None and not any(key.lower() == "content-type" for key in headers):
            extra["Content-Type"] = "application/json"
        # 借用的传输只收编码后的请求体。
        data = None if payload is None else json.dumps(payload).encode()
        try:
            status, _, body = call(method, origin + api + path, {**headers, **extra}, data, TIMEOUT)
        except (TypeError, ValueError, AttributeError):
            # 本机代码与推荐工具对不上，重试也不会好，不能说成断线。
            raise Stop("client") from None
        except Exception:
            raise Lost from None
        if status >= 500:
            raise Lost
        if status not in (200, 400, 409):
            raise Stop(diagnostic.get("problem", str(status)))
        return status, body

    try:
        call, origin, headers = connect(script, diagnostic)
        start = time.monotonic()
        problem = None
        for turn in range(TURNS):
            if problem:
                time.sleep(random.uniform(0.2, 0.6) * turn)
            if time.monotonic() - start > DEADLINE:
                break
            try:
                status, body = send("GET")
                if status != 200:
                    raise Stop(str(status))
                version, pids, synced = parse(body)
                state.update(listed=pid in pids, synced=pid in pids and synced, version=version)
                if mode == "status" or state["synced"]:
                    return state
                if not state["listed"] and problem == "400":
                    break
                if turn == TURNS - 1:
                    break
                if state["listed"]:
                    send("POST", "/retry", {"expected_version": version})
                    problem = "sync"
                elif len(pids) >= LIMIT:
                    raise Stop("full")
                else:
                    status, _ = send("POST", "", {"expected_version": version, "pids": [pid]})
                    problem = {200: None, 409: "conflict"}.get(status, str(status))
            except Lost:
                problem = "network"
        return {**state, "problem": problem or "unconfirmed"}
    except Stop as stop:
        return {**state, "problem": str(stop)}


if __name__ == "__main__":
    try:
        print(json.dumps(main(*sys.argv[1:])))
    except Exception:
        # 客户端的异常可能带有凭据或其他作品的信息，不往外传。
        sys.exit(1)
