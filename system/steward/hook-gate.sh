#!/bin/sh
# V4 飞书总管轻量生命周期门禁：非总管会话 <2ms 直接放行，不启动 Node。
if [ -z "$V4_STEWARD_ACTIVE" ]; then
  case "$1" in
    PreToolUse) printf '{"decision":"allow"}\n' ;;
    Stop) printf '{"decision":"stop"}\n' ;;
    *) printf '{}\n' ;;
  esac
  exit 0
fi

NODE_BIN="${V4_STEWARD_NODE_BIN:-node}"
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$NODE_BIN" --experimental-strip-types --no-warnings "$DIR/hook.ts" "$1"
