#!/bin/zsh
set -eu
cd "$(dirname "$0")/.."
app="$PWD/dist/Doraemon.app"
res="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$res" dist/Doraemon.iconset dist/swift-cache
export CLANG_MODULE_CACHE_PATH="$PWD/dist/swift-cache"
cp mac/Info.plist "$app/Contents/"
node --input-type=module - "$(command -v node)" "$(command -v codex)" <<'NODE'
import {writeFileSync} from 'node:fs'
const [node,codex]=process.argv.slice(2)
writeFileSync('dist/Doraemon.app/Contents/Resources/paths.json',JSON.stringify({node,codex,root:process.cwd()}))
NODE
swift mac/Icon.swift dist/Doraemon.iconset
iconutil -c icns dist/Doraemon.iconset -o "$res/Doraemon.icns"
swiftc -swift-version 5 -parse-as-library -target arm64-apple-macos14.0 -O mac/Doraemon.swift mac/Onboarding.swift mac/Workspace.swift mac/Dashboard.swift mac/BindingDrawer.swift -o "$app/Contents/MacOS/Doraemon"
codesign --force --sign - --identifier local.feishu-codex.Doraemon "$app"
codesign --verify --strict "$app"
