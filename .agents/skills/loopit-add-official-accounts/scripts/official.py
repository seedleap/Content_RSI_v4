#!/usr/bin/env python3
"""Provision the local V4 official pool. By default only preview the given UIDs."""
import argparse
import fcntl
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from collections import Counter
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from loopit_admin import API, Admin, Stop, key_id, logged_in, receipt, require

REPO = Path(__file__).resolve().parents[4]
PRIV = Path.home()/".loopit-publisher-private"
HOMES = Path.home()/".loopit-profiles"
POOL = PRIV/"official-accounts.json"
STATE = PRIV/"uid-enrollment"
BIN = Path.home()/".loopit-ops/toolkits/current/runtime/bin/launch-loopit"
UID = re.compile(r"[1-9][0-9]{0,18}")
OVERRIDES = ("GAMES_DIR", "STAGING_HOME", "PROD_HOME", "LOOPIT_BIN", "EXPLORE_CONFIG")
V4_CHECK = """
import {recommendationAccounts,stagingAccount} from './system/release/accounts.ts'
const {homes,binary}=recommendationAccounts()
const {staging}=stagingAccount()
console.log(JSON.stringify({homes,binary,staging:staging.home}))
"""


def parse_uids(text):
    values = [v for v in re.split(r"[\s,，、;；\\]+", text.lstrip("\ufeff")) if v]
    require(values and all(UID.fullmatch(v) and int(v) < 2**63 for v in values), "invalid_uids")
    ordered = list(dict.fromkeys(values))
    return ordered, len(values)-len(ordered)


def supplied(text, uids):
    pairs = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        fields = line.split()
        require(len(fields) == 2 and fields[0] in uids and fields[0] not in pairs, "invalid_import")
        uid, secret = fields
        key_id(secret)
        require(secret not in pairs.values(), "duplicate_key")
        pairs[uid] = secret
    require(set(pairs) == set(uids), "missing_import")  # Import mode can never fall back to issuing.
    return pairs


def protected(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else (
        stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    require(valid and info.st_uid == os.getuid() and not info.st_mode & 0o077, "unsafe_private_path")


def directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    protected(path, True)


def load(path):
    protected(path)
    return json.loads(path.read_text(encoding="utf-8"))


def write(path, data):
    """Replace on the same filesystem; never leave partially written JSON."""
    fd, name = tempfile.mkstemp(dir=path.parent, prefix="." + path.name + "-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


@contextmanager
def locked(file):
    with os.fdopen(os.open(file, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+") as f:
        protected(file)
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("pool_busy") from None
        yield


def read_pool():
    protected(PRIV, True)
    protected(HOMES, True)
    cfg = load(POOL)
    accounts, split, order = cfg["accounts"], cfg["splitAccounts"], cfg["tieBreakOrder"]
    require(cfg["allocationMode"] == "random" and isinstance(accounts, dict)
            and isinstance(split, list) and isinstance(order, list)
            and len(set(split)) == len(split) and set(split) <= set(accounts)
            and len(set(order)) == len(order) and set(order) <= set(accounts), "bad_pool")
    seen = set()
    for alias, row in accounts.items():
        uid = row["uid"]
        require(alias == row["id"] and isinstance(uid, str) and UID.fullmatch(uid)
                and uid not in seen, "bad_account")
        seen.add(uid)
    return cfg


def pool_homes(cfg):
    result = []
    for alias in cfg["splitAccounts"]:
        row = cfg["accounts"][alias]
        if row["enabled"] is not True:
            continue
        path = HOMES/(row.get("loopitHome") or alias)
        protected(path, True)
        protected(path/"credentials.json")
        require(row["env"] == "prod" and (path/"credentials.json").stat().st_size > 0,
                "invalid_profile")
        result.append(str(path.resolve()))
    require(result and len(result) == len(set(result))
            and str((HOMES/"staging").resolve()) not in result, "profile_collision")
    return result


def runtime_status():
    require(not any("CONTENT_RSI_V4_" + name in os.environ for name in OVERRIDES),
            "custom_environment")
    require((REPO/"system/release/accounts.ts").is_file() and os.access(BIN, os.X_OK),
            "missing_v4")
    require(Path.cwd().resolve() == REPO.resolve(), "use_main_directory")
    git = subprocess.check_output(["git", "worktree", "list", "--porcelain"],
                                  cwd=REPO, stderr=subprocess.DEVNULL, text=True)
    first = git.split("\n\n")[0].splitlines()
    require(first[0] == "worktree " + str(REPO.resolve()) and "branch refs/heads/main" in first,
            "not_main")
    homes = pool_homes(read_pool())
    command = ["node", "--no-warnings", "--experimental-strip-types", "--input-type=module",
               "-e", V4_CHECK]
    raw = subprocess.check_output(command, cwd=REPO, stderr=subprocess.DEVNULL, timeout=20)
    v4 = json.loads(raw)
    require(v4["homes"] == homes and v4["staging"] == str((HOMES/"staging").resolve())
            and v4["binary"] == str(BIN), "v4_pool_mismatch")
    return len(homes)


def current(cfg, uid):
    for alias, row in cfg["accounts"].items():
        if row["uid"] == uid:
            return "existing" if row["enabled"] is True and alias in cfg["splitAccounts"] else "disabled"
    return None


def paths(uid):
    require(UID.fullmatch(uid), "invalid_uids")
    alias = "uid-" + uid
    return alias, STATE/uid, HOMES/("official-" + alias)


def merge(uid, stage, home, meta, batch, prefix):
    """The old pool stays valid even if interrupted after moving the login."""
    alias, _, dest = paths(uid)
    with locked(PRIV/"official-allocator.lock"):
        cfg = read_pool()
        if current(cfg, uid):
            return "pool_changed"
        require(alias not in cfg["accounts"] and not any(
            r.get("keyId") == meta["key_id"] or
            (HOMES/(r.get("loopitHome") or r["id"])).resolve() == dest.resolve()
            for r in cfg["accounts"].values()), "profile_collision")
        if not (batch/"before.json").exists():
            write(batch/"before.json", cfg)
        if home != dest:
            require(home == stage/"profile" and not os.path.lexists(dest), "profile_collision")
            home.rename(dest)
        nick = meta["name"][len(prefix):]
        cfg["accounts"][alias] = dict(id=alias, name=nick + " 正式号", shortName=nick,
                                      owner=nick, uid=uid, keyId=meta["key_id"], env="prod",
                                      loopitHome=str(dest), enabled=True)
        cfg["splitAccounts"].append(alias)
        cfg["tieBreakOrder"].append(alias)
        pool_homes(cfg)
        write(POOL, cfg)
        require(current(read_pool(), uid) == "existing", "merge_check_failed")
    return "added"


class Enroll:
    def __init__(self, apply=False, imports=None):
        self.apply = apply
        self.imports = imports or {}
        self._admin = None
        self.batch = None
        self.sources = Counter()
        self.expiries = set()

    @property
    def admin(self):
        if self._admin is None:
            self._admin = Admin(REPO, load(PRIV/"official-admin.json"))
        return self._admin

    def finish(self, uid, meta, source):
        _, stage, dest = paths(uid)
        home = stage/"profile"
        if os.path.lexists(dest):
            require(not os.path.lexists(home), "profile_collision")
            home = dest
        protected(home, True)
        protected(home/"credentials.json")
        require(load(home/"enrollment.json") == meta, "unmatched_profile")
        require(logged_in(BIN, home), "login_failed")
        result = merge(uid, stage, home, meta, self.batch, self.admin.prefix)
        if result == "added":
            self.sources[source] += 1
            self.expiries.add(meta["expires_at"][:10])
        return result

    def one(self, uid):
        cfg = read_pool()
        old = current(cfg, uid)
        if old:
            return old
        alias, stage, dest = paths(uid)
        if alias in cfg["accounts"]:
            return "profile_collision"
        provided = self.imports.get(uid)
        if os.path.lexists(stage):
            protected(stage, True)
            if (stage/"saved.json").is_file():
                meta = load(stage/"saved.json")
                if provided:
                    require(key_id(provided) == meta["key_id"], "different_pending_key")
                if not self.apply:
                    return "pending"
                fresh = receipt(self.admin.detail(meta["key_id"]), uid,
                                meta["name"][len(self.admin.prefix):], meta["key_id"], self.admin.prefix)
                require(meta == fresh, "metadata_mismatch")
                return self.finish(uid, meta, "resumed")
            if (stage/"attempt.json").exists() and not provided:
                return "issue_unknown"
            if os.path.lexists(stage/"profile"):
                return "needs_review"
        if os.path.lexists(dest):
            return "profile_collision"
        state, nick = self.admin.preview(uid, bool(provided))
        if state not in ("ready", "import"):
            return state
        if provided:
            kid = key_id(provided)
            meta = receipt(self.admin.detail(kid), uid, nick, kid, self.admin.prefix)
        if not self.apply:
            return state
        directory(stage)
        if provided:
            secret = provided
        else:
            # A persisted intent survives command timeouts and prevents a second automatic POST.
            attempt = stage/"attempt.json"
            require(not os.path.lexists(attempt), "issue_unknown")
            write(attempt, dict(uid=uid, name=self.admin.prefix+nick, batch=self.batch.name))
            try:
                reply = self.admin.issue(uid, nick)
            except Stop as e:
                # Rejection is conclusive. Uncertain outcomes keep the intent in place.
                if str(e) in ("key_limit_reached", "account_unavailable", "admin_401",
                              "admin_403", "admin_429", "admin_cloudflare1010"):
                    attempt.rename(self.batch/(uid + ".rejected.json"))
                    if str(e) in ("key_limit_reached", "account_unavailable"):
                        return "full" if str(e) == "key_limit_reached" else "ineligible"
                raise
            secret = reply["secret"]
        home = stage/"profile"
        home.mkdir(mode=0o700)
        # Preserve the one-time response privately even if later checks fail.
        require(isinstance(secret, str) and secret.strip(), "issue_unknown")
        write(home/"credentials.json", dict(api_url=API, key=secret))
        if not provided:
            require(reply["api_url"].rstrip("/") == API, "wrong_api")
            meta = receipt(reply["key"], uid, nick, key_id(secret), self.admin.prefix)
        write(home/"enrollment.json", meta)
        write(stage/"saved.json", meta)
        return self.finish(uid, meta, "imported" if provided else "issued")

    def run(self, uids, duplicates, initial):
        if self.apply:
            directory(STATE)
            self.batch = Path(tempfile.mkdtemp(prefix="batch-", dir=STATE))
            write(self.batch/"uids.json", uids)
        results = {}
        halted = None
        for uid in uids:
            try:
                code = self.one(uid)
            except Stop as e:
                code = str(e)
                halted = code
            except Exception:
                code = halted = "check_interrupted"
            results[uid] = code
            if self.batch:
                write(self.batch/"results.json", results)
            print(uid, code, flush=True)
            if halted:
                break
        size = runtime_status()
        summary = dict(before=initial, after=size, unique=len(uids), duplicates=duplicates,
                       counts=dict(Counter(results.values())), unprocessed=len(uids)-len(results))
        if self.batch:
            summary["addedBy"] = dict(self.sources)
            summary["expiryDatesUTC"] = sorted(self.expiries)
            summary["report"] = str(self.batch/"results.json")
            write(self.batch/"summary.json", summary)
        print(json.dumps(summary, ensure_ascii=False), flush=True)
        problems = {"login_failed", "pool_changed", "profile_collision", "issue_unknown",
                    "needs_review", "check_nickname", "disabled", "same_name"}
        return 2 if halted or problems.intersection(results.values()) else 0


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description="预览或添加本机 Loopit V4 正式号", allow_abbrev=False)
    flags = parser.add_mutually_exclusive_group()
    flags.add_argument("--apply", action="store_true", help="实际签发、校验并加入正式号池")
    flags.add_argument("--status", action="store_true", help="只读核对 V4 当前正式号池")
    parser.add_argument("--uid-file", type=Path, help="纯文本 UID 清单，默认从标准输入读取")
    parser.add_argument("--keys-stdin", action="store_true", help="仅导入已有 Key，需另给 UID 文件")
    args = parser.parse_args()
    if args.status:
        require(not args.uid_file and not args.keys_stdin, "status_without_inputs")
        print(json.dumps(dict(enabled=runtime_status(), allocation="random", stagingSeparate=True)))
        return 0
    require(not args.keys_stdin or (args.uid_file and not sys.stdin.isatty()), "private_input_required")
    text = args.uid_file.read_text(encoding="utf-8") if args.uid_file else sys.stdin.read()
    uids, duplicates = parse_uids(text)
    imports = supplied(sys.stdin.read(), uids) if args.keys_stdin else None
    initial = runtime_status()
    job = Enroll(args.apply, imports)
    if args.apply:
        with locked(PRIV/"uid-enrollment.lock"):
            return job.run(uids, duplicates, initial)
    return job.run(uids, duplicates, initial)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("已中断。可用原 UID 清单继续，未确认的签发不会自动重发。", file=sys.stderr)
        sys.exit(130)
    except Stop as e:
        print(str(e), file=sys.stderr)
        sys.exit(2)
    except Exception as e:
        print("操作停止，检查本机配置或依赖。", type(e).__name__, file=sys.stderr)
        sys.exit(2)
