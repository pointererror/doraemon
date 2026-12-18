#!/bin/zsh
set -eu
cd "$(dirname "$0")/.."
label=local.feishu-codex
target="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
case "${1:-}" in
render|install)
  node --input-type=module - "$(command -v node)" "$(command -v codex)" "$1" "$plist" <<'NODE'
import {writeFileSync,mkdirSync} from 'node:fs'
import {dirname} from 'node:path'
const [node,codex,cmd,file]=process.argv.slice(2)
import {appIdForProject} from './src/config.ts'
const app=appIdForProject()
if(!codex.startsWith('/'))throw Error('invalid config')
const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const plist=`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>local.feishu-codex</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(process.cwd())}/src/service.ts</string></array>
<key>WorkingDirectory</key><string>${xml(process.cwd())}</string>
<key>EnvironmentVariables</key><dict>
<key>FEISHU_APP_ID</key><string>${app}</string>
<key>CODEX_BIN</key><string>${xml(codex)}</string>
</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>StandardErrorPath</key><string>${xml(process.env.HOME)}/Library/Logs/feishu-codex.log</string>
</dict></plist>`
if(cmd==='render')console.log(plist)
else{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,plist,{flag:'wx',mode:0o600})}
NODE
  ;;
start) launchctl bootstrap "$target" "$plist";;
stop) launchctl bootout "$target/$label";;
status) launchctl print "$target/$label" | grep -E 'state =|pid =|last exit code';;
*) echo 'agent.sh render|install|start|stop|status'; exit 2;;
esac
