"""仅从本机正式号池移除本次被拒的账号，保留登录目录和作品档案。"""
import json
import os
import stat
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from system.recommend.admin import locked, write_private


def remove(expected):
    private = Path.home() / ".loopit-publisher-private"
    pool = private / "official-accounts.json"
    profiles = Path.home() / ".loopit-profiles"
    alias = expected["id"]
    parent = private.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        return False
    # 与按 UID 加号共用同一把锁。等锁期间别的进程可能已删号、换号或换 Key。
    with locked(private / "official-allocator.lock"):
        info = pool.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.getuid() or info.st_mode & 0o077):
            return False
        cfg = json.loads(pool.read_text(encoding="utf-8"))
        if not isinstance(cfg["splitAccounts"], list) or not isinstance(cfg.get("tieBreakOrder", []), list):
            return False
        row = cfg["accounts"].get(alias)
        if row is None:
            return alias not in cfg["splitAccounts"] and alias not in cfg.get("tieBreakOrder", [])
        home = (profiles / (row.get("loopitHome") or alias)).resolve()
        if (cfg["allocationMode"] != "random" or alias not in cfg["splitAccounts"]
                or row.get("env") != "prod" or row["enabled"] is not True
                or not row.get("keyId") or any(row.get(k) != expected[k] for k in ("id", "uid", "keyId"))
                or str(home) != expected["home"] or home == (profiles / "staging").resolve()):
            return False
        del cfg["accounts"][alias]
        for field in ("splitAccounts", "tieBreakOrder"):
            if field in cfg:
                cfg[field] = [name for name in cfg[field] if name != alias]
        if cfg.get("defaultLegacyAccount") == alias:
            del cfg["defaultLegacyAccount"]
        write_private(pool, cfg)
        return True


if __name__ == "__main__":
    sys.exit(0 if remove(json.load(sys.stdin)) else 1)
