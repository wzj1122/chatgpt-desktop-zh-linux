#!/bin/sh
# ChatGPT Desktop Linux 中文启动器安装脚本（用户级，不需要 root）
set -eu

SCRIPT_PATH="$(readlink -f -- "$0" 2>/dev/null || echo "$0")"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd)"
LAUNCHER="$SCRIPT_DIR/chatgpt-zh-launcher.sh"
CACHE_TOOL="$SCRIPT_DIR/chatgpt-zh-cache.mjs"
GUARD="$SCRIPT_DIR/chatgpt-zh-guard.mjs"

if [ ! -f "$LAUNCHER" ] || [ ! -f "$CACHE_TOOL" ] || [ ! -f "$GUARD" ]; then
  echo "错误：请在完整的项目目录中运行本脚本。" >&2
  exit 1
fi

chmod +x "$LAUNCHER" "$GUARD" "$CACHE_TOOL" 2>/dev/null || true

BIN_DIR="$HOME/.local/bin"
APP_DIR="$HOME/.local/share/applications"
mkdir -p "$BIN_DIR" "$APP_DIR"

ln -sfn "$LAUNCHER" "$BIN_DIR/chatgpt-zh-launcher"
ln -sfn "$CACHE_TOOL" "$BIN_DIR/chatgpt-zh-cache"

write_desktop() {
  target="$1"
  tmp="$target.tmp.$$"
  cat > "$tmp" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=ChatGPT
Name[zh_CN]=ChatGPT
GenericName=AI assistant
GenericName[zh_CN]=AI 助手
Comment=ChatGPT by OpenAI
Comment[zh_CN]=OpenAI ChatGPT 桌面客户端（含 Codex）
Exec="$LAUNCHER" %U
Icon=chatgpt
Terminal=false
StartupNotify=true
StartupWMClass=chatgpt
Categories=Utility;Development;
Keywords=AI;ChatGPT;Codex;OpenAI;
MimeType=x-scheme-handler/codex;x-scheme-handler/https;x-scheme-handler/http;text/csv;application/vnd.openxmlformats-officedocument.wordprocessingml.document;application/vnd.openxmlformats-officedocument.presentationml.presentation;text/tab-separated-values;application/vnd.ms-excel;application/vnd.ms-excel.sheet.macroEnabled.12;application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;
EOF
  chmod 755 "$tmp"
  mv -f "$tmp" "$target"
}

write_desktop "$APP_DIR/chatgpt.desktop"

DESKTOP_DIR=""
for d in "$HOME/桌面" "$HOME/Desktop"; do
  if [ -d "$d" ]; then
    DESKTOP_DIR="$d"
    break
  fi
done

if [ -n "$DESKTOP_DIR" ]; then
  write_desktop "$DESKTOP_DIR/ChatGPT.desktop"
  gio set "$DESKTOP_DIR/ChatGPT.desktop" metadata::trusted true 2>/dev/null || true
fi

update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true

echo "已安装："
echo "  启动器: $BIN_DIR/chatgpt-zh-launcher"
echo "  缓存工具: $BIN_DIR/chatgpt-zh-cache"
echo "  菜单项: $APP_DIR/chatgpt.desktop"
[ -n "$DESKTOP_DIR" ] && echo "  桌面图标: $DESKTOP_DIR/ChatGPT.desktop"
echo
echo "下一步：完全退出 ChatGPT（若正在运行），然后从应用菜单或桌面图标重新打开。"
echo "启动守护会在首次启动时自动检查并注入中文语言层；界面加载可能需要 30~40 秒。"
echo "手动修复：chatgpt-zh-cache（需先完全退出 ChatGPT）；恢复：chatgpt-zh-cache --restore"
