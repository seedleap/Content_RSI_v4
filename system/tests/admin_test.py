"""只使用临时目录，直接替换 HTTP 传输，覆盖工坊用到的后台协议。"""
import base64
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

repo = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(repo), str(repo / ".agents/skills/loopit-add-official-accounts/scripts")]
tmp = tempfile.TemporaryDirectory()
os.umask(0o077)
os.environ.clear()
os.environ.update(HOME=tmp.name, CONTENT_RSI_V4_GAMES_DIR=str(Path(tmp.name) / "games"))
from system.recommend import admin, explore, tag
import official
from loopit_admin import Admin, API, KEYS, SCOPES, Stop

origin = "https://admin.invalid"
config = admin.DEFAULT_ADMIN_CONFIG_PATH
settings = dict(origin=origin, prefix="demo-")
pid = "abcdef01-2345-6789-abcd-0123456789ab"
tail = [dict(pid="old", vv=67)]


def reply(data, status=200):
    return status, {}, json.dumps(dict(success=status == 200, data=data)).encode()


class BackOffice(unittest.TestCase):
    def setUp(self):
        self.assertEqual(official.REPO, repo)
        self.assertEqual(config, Path(tmp.name) / ".loopit-ops/admin-explore.json")
        admin.QUEUE.mkdir(parents=True, exist_ok=True)
        official.write(config, dict(baseUrl=origin, token="fake"))
        self.requests = []
        self.current = dict(version="9007199254740993", status="synced", items=tail)
        # Exercise the normal client loader, stopping every request before a socket opens.
        for swap in (patch("urllib.request.OpenerDirector.open", side_effect=self.open),
                     patch.object(official, "logged_in", return_value=True)):
            swap.start()
            self.addCleanup(swap.stop)

    def open(self, req, timeout):
        self.assertTrue(req.get_header("User-agent").startswith("Content-RSI-V4/"))
        self.assertEqual(req.get_header("Authorization"), "Bearer fake")
        status, headers, data = self.transport(req.get_method(), req.full_url, req.data)
        result = BytesIO(data)
        result.code, result.headers = status, headers
        return result

    def transport(self, method, url, raw):
        self.assertTrue(url.startswith(origin + "/"))
        data = json.loads(raw) if raw else None
        self.requests.append((method, url, data))
        if url == origin + admin.LIST:
            if method == "GET":
                return reply(dict(current=self.current))
            self.assertEqual((method, data["expected_version"]), ("PUT", self.current["version"]))
            self.assertEqual(data["items"], [dict(pid=pid, vv=500)] + self.current["items"])
            if getattr(self, "conflict", False):
                return reply({}, 409)
            self.current = dict(version="9007199254740994", status="synced", items=data["items"])
            return reply(self.current)
        if url == origin + "/tags":
            return reply(dict(version="5", synced=True, pids=[pid]))
        if url.startswith(origin + KEYS + "/user-preview?uid="):
            user = dict(uid=url.split("=")[-1], nickname="Alice", account_status="active", eligible=True)
            return reply(dict(user=user, eligible=True, active_key_count=0, max_active_keys=2))
        if method == "GET" and url == origin + KEYS + "/3":
            return reply(dict(key=dict(self.issued, uid="3", key_id="3")))
        self.assertEqual((method, url), ("POST", origin + KEYS))
        self.assertEqual(data, dict(uid=data["uid"], name="demo-Alice", scopes=SCOPES, expires_in_days=90))
        if data["uid"] == "2":
            raise TimeoutError()
        now = datetime.now(timezone.utc)
        meta = dict(uid=data["uid"], name=data["name"], key_id="1", scopes=SCOPES, status="active",
                    env="prod", created_at=now.isoformat(), expires_at=(now + timedelta(days=90)).isoformat())
        self.issued = meta
        return reply(dict(key=meta, api_url=API, secret="lpk_prod_1_" + "x" * 43))

    def recommend(self, *args, project=pid):
        with patch.object(sys, "argv", ["explore", admin.__file__, project, "500", *args]):
            return explore.main()

    def test_apply(self):
        view = self.recommend()
        result = self.recommend(view["version"], view["plannedHash"])
        self.assertEqual((result["currentVv"], result["queueHash"]), (500, view["plannedHash"]))
        self.assertEqual([r[0] for r in self.requests], ["GET", "GET", "GET", "PUT", "GET"])
        backup = next((admin.QUEUE / "backups").glob("*preput*.json"))
        self.assertEqual(official.load(backup)["rawResponse"]["data"]["current"]["items"], tail)
        self.assertTrue(tag.main(admin.__file__, "/tags", pid, "status")["synced"])

    def test_conflict(self):
        view = self.recommend()
        args = (view["version"], view["plannedHash"])
        self.current["items"] = [dict(pid="different", vv=67)]
        self.assertTrue(self.recommend(*args)["notSubmitted"])
        self.current["items"] = tail
        self.conflict = True
        self.assertEqual(self.recommend(*args), dict(notSubmitted=True, conflict=True))
        self.assertEqual(sum(r[0] == "PUT" for r in self.requests), 1)

    def test_staging(self):
        for path, value in [(admin.QUEUE / "staging-pids.json", ["S1"]),
                            (official.HOMES / "staging/bindings/s2.json", dict(pid="s2")),
                            (Path(tmp.name) / "games/demo/releases/staging.json", dict(projectId="s3"))]:
            path.parent.mkdir(parents=True, exist_ok=True)
            official.write(path, value)
        for target in ["s1", "s2", "s3"]:
            with self.assertRaises(ValueError):
                self.recommend(project=target)
        official.write(admin.QUEUE / "staging-pids.json", "S1")
        with self.assertRaises(ValueError):
            self.recommend()
        official.write(admin.QUEUE / "staging-pids.json", ["S1"])
        self.assertFalse(self.requests)
        # 远端名单里已有的历史测试项目原样保留，不阻塞新的正式项目推荐。
        self.current["items"] = tail + [dict(pid="s1", vv=500)]
        view = self.recommend()
        result = self.recommend(view["version"], view["plannedHash"])
        self.assertEqual((result["currentVv"], result["queueHash"]), (500, view["plannedHash"]))
        self.assertEqual(self.current["items"], [dict(pid=pid, vv=500)] + tail + [dict(pid="s1", vv=500)])

    def test_enroll(self):
        with self.assertRaisesRegex(Stop, "wrong_admin_environment"):
            Admin(repo, dict(settings, origin="https://other.invalid"))
        for folder in [official.PRIV, official.HOMES, official.STATE]:
            official.directory(folder)
        official.write(official.PRIV / "official-admin.json", settings)
        official.write(official.POOL, dict(accounts={}, splitAccounts=[], tieBreakOrder=[], allocationMode="random"))
        self.assertEqual(official.pool_homes(official.read_pool()), [])
        self.assertEqual(official.Enroll().one("1"), "ready")
        self.assertFalse(official.STATE.joinpath("1").exists())
        job = official.Enroll(True)
        job.batch = official.STATE / "batch"
        official.directory(job.batch)
        self.assertEqual(job.one("1"), "added")
        self.assertEqual(job.one("1"), "existing")
        with self.assertRaisesRegex(Stop, "issue_unknown"):
            job.one("2")
        self.assertEqual(official.Enroll(True).one("2"), "issue_unknown")
        with self.assertRaisesRegex(Stop, "missing_import"):
            official.supplied("", ["3"])
        imports = official.supplied("3 lpk_prod_3_" + "x" * 43, ["3"])
        existing = official.Enroll(True, imports)
        existing.batch = job.batch
        self.assertEqual(existing.one("3"), "added")
        self.assertEqual(existing.sources["imported"], 1)
        self.assertEqual([r[2]["uid"] for r in self.requests if r[0] == "POST"], ["1", "2"])
        self.assertEqual(official.read_pool()["splitAccounts"], ["uid-1", "uid-3"])

    def test_refresh(self):
        token = "a." + base64.urlsafe_b64encode(json.dumps(dict(exp=time.time()+3600)).encode()).decode() + ".b"
        official.write(config, dict(baseUrl=origin, token=token, refreshToken="fake-refresh"))
        calls = []

        def refresh(method, url, headers, raw, timeout):
            calls.append((method, url))
            if url.endswith("/refresh"):
                return 200, {}, json.dumps(dict(status="ok", token=token, refresh_token="rotated")).encode()
            return reply({}, 401 if len(calls) != 3 else 200)

        client = admin.AdminExploreClient(config, http_call=refresh)
        client.get_list()
        self.assertEqual(official.load(config)["refreshToken"], "rotated")
        with self.assertRaises(ValueError):
            client.put_list(tail, expected_version="1")
        self.assertEqual([r[0] for r in calls], ["GET", "POST", "GET", "PUT"])


if __name__ == "__main__":
    unittest.main()
