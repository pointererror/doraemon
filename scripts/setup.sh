#!/bin/zsh
set -euo pipefail
cd "${0:A:h:h}"
fail() { print -u2 -- "安装中止：$1"; exit 1; }
case "${1:-}" in
  ''|--stage) ;;
  *) fail '仅支持 npm run setup 或 npm run setup -- --stage' ;;
esac
print '1/4  正在检查 Mac 和 Codex'
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || fail '请在 Apple Silicon Mac 的原生终端运行。'
os=$(sw_vers -productVersion)
(( ${os%%.*} >= 14 )) || fail '需要 macOS 14 或更新版本。'
node -e 'const [m,n]=process.versions.node.split(".").map(Number);process.exit(m>24||m===24&&n>=14?0:1)' || fail '需要 Node.js 24.14 或更新版本。'
xcrun --find swiftc >/dev/null 2>&1 || fail '请先运行 xcode-select --install。'
[[ -d /Applications/ChatGPT.app ]] || fail '请将 ChatGPT 安装到 /Applications。'
cli=/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
if [[ -x "$cli" ]]; then export PATH="${cli:h}:$PATH"; fi
command -v codex >/dev/null || fail '请安装 Codex CLI。'
codex queue --help >/dev/null 2>&1 || fail '请更新 ChatGPT 或 Codex CLI，需要支持 codex queue。'
codex login status >/dev/null 2>&1 || fail '请先登录 Codex，确保终端和桌面使用同一账号。'
[[ -z "${CODEX_HOME:-}" || "$CODEX_HOME" == "$HOME/.codex" ]] || fail '菜单应用使用默认 ~/.codex，请先确认 Codex 目录。'
target="$HOME/Applications/Doraemon.app"
if [[ -z "${1:-}" ]]; then
  if pgrep -x Doraemon >/dev/null; then fail '请先从菜单栏退出 Doraemon 后重试。'; fi
  if [[ -e "$target" || -L "$target" ]]; then
    [[ ! -L "$target" && "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$target/Contents/Info.plist")" == local.feishu-codex.Doraemon ]] || fail '同名应用不是本项目，未覆盖。'
  fi
fi
print '2/4  正在安装锁定版本的依赖'
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run check
print '3/4  正在编译和验证签名'
npm run mac:build
if [[ "${1:-}" == --stage ]]; then
  print '4/4  已生成 dist/Doraemon.app，未安装或启动。'
  exit 0
fi
print '4/4  正在安装并打开 Doraemon'
mkdir -p "$HOME/Applications"
stage=$(mktemp -d "$HOME/Applications/.doraemon.XXXXXXXX")
ditto dist/Doraemon.app "$stage/Doraemon.app"
codesign --verify --strict "$stage/Doraemon.app"
if [[ -d "$target" ]]; then mv "$target" "$stage/previous.app"; fi
if ! mv "$stage/Doraemon.app" "$target"; then
  if [[ -d "$stage/previous.app" ]]; then mv "$stage/previous.app" "$target"; fi
  fail '安装失败，请检查 Applications 目录。'
fi
if [[ -d "$stage/previous.app" ]]; then
  mv "$stage/previous.app" "$HOME/.Trash/Doraemon-$(uuidgen).app" || print "旧版保留在 $stage"
fi
rmdir "$stage" 2>/dev/null || true
open "$target"
print '安装完成。请保留源码目录及 node_modules。'
