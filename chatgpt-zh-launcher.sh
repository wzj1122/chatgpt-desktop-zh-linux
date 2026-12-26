#!/bin/sh
# ChatGPT 中文启动器（含启动守护）：
#   - 首次启动时选一个随机回环端口，以临时 CDP 调试模式启动 ChatGPT；
#   - 后台守护 chatgpt-zh-guard.mjs 在启动阶段检查/注入 Statsig 中文语言层缓存；
#   - 中文语言层生效后，界面使用应用自带的 zh-CN 资源，不修改 /usr/lib 安装包；
#   - ChatGPT 主进程退出后守护自动结束。
#
# 环境变量：
#   CHATGPT_BIN     自定义 ChatGPT 可执行文件（默认 /usr/bin/chatgpt）
#   CHATGPT_ZH_NODE 自定义 Node 可执行文件（默认从 PATH 与常见安装位置查找）
#   CHATGPT_ZH_NO_GUARD=1  只启动应用，不启用守护（排障用）

APP="${CHATGPT_BIN:-/usr/bin/chatgpt}"
SCRIPT_PATH="$(readlink -f -- "$0" 2>/dev/null || echo "$0")"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd)"
GUARD="$SCRIPT_DIR/chatgpt-zh-guard.mjs"
NODE_BIN="${CHATGPT_ZH_NODE:-}"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/codex-zh-fix"
mkdir -p "$STATE_DIR"

rotate_log() {
  f="$1"
  if [ -f "$f" ] && [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -gt 1048576 ]; then
    mv -f "$f" "$f.old"
  fi
}
rotate_log "$STATE_DIR/guard.log"
rotate_log "$STATE_DIR/app-launch.log"

# 已有实例在运行（无论是否由本启动器启动）：只做激活/传参，守护由首个启动器负责。
if pgrep -f '^/usr/lib/chatgpt/ChatGPT( |$)' >/dev/null 2>&1; then
  exec "$APP" "$@"
fi

if [ "$CHATGPT_ZH_NO_GUARD" = "1" ]; then
  exec "$APP" "$@"
fi

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  for cand in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.volta/bin/node \
              "$HOME"/.local/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$cand" ]; then
      NODE_BIN="$cand"
      break
    fi
  done
fi

PY_BIN="$(command -v python3 2>/dev/null || true)"
[ -n "$PY_BIN" ] || PY_BIN=/usr/bin/python3
PORT="$("$PY_BIN" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()' 2>/dev/null || true)"
[ -n "$PORT" ] || PORT=9333

nohup "$APP" --remote-debugging-port="$PORT" --remote-allow-origins='*' "$@" \
  >> "$STATE_DIR/app-launch.log" 2>&1 </dev/null &
APP_PID=$!

if [ -x "$NODE_BIN" ] && [ -f "$GUARD" ]; then
  nohup "$NODE_BIN" "$GUARD" --port "$PORT" --pid "$APP_PID" \
    >> "$STATE_DIR/guard.log" 2>&1 </dev/null &
else
  echo "$(date '+%F %T') 找不到可用的 Node 或守护脚本，已跳过守护（界面可能仍为英文）" \
    >> "$STATE_DIR/guard.log"
fi

exit 0
