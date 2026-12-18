import {
    accessSync,
    constants,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const name = 'local.feishu-codex.dashboard'
const escapeXml = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

// 只配置下次登录，不在正在运行的服务内部启动第二个消费者。
export function loginAgent(enable?: boolean, dir = join(homedir(), 'Library', 'LaunchAgents')) {
    const file = join(dir, name + '.plist')
    if (enable === undefined) return existsSync(file)
    if (enable === existsSync(file)) return enable
    if (!enable) {
        const text = readFileSync(file, 'utf8')
        if (!text.includes('<string>' + name + '</string>') || !text.includes(escapeXml(root)))
            throw Error('agent mismatch')
        renameSync(file, file + '.disabled')
        return false
    }
    if (existsSync(join(dir, 'local.feishu-codex.plist'))) throw Error('existing group agent')
    const codex =
        process.env.CODEX_BIN ??
        (process.env.PATH ?? '')
            .split(':')
            .filter((p) => p.startsWith('/'))
            .map((p) => join(p, 'codex'))
            .find(existsSync)
    if (!codex?.startsWith('/')) throw Error('missing codex')
    accessSync(codex, constants.X_OK)
    const app = process.env.DORAEMON_APP
    if (app && !app.endsWith('/Doraemon.app/Contents/MacOS/Doraemon')) throw Error('invalid app')
    if (app) accessSync(app, constants.X_OK)
    const args = app
        ? [app, '--login']
        : [process.execPath, join(root, 'src/private-service.ts'), '--admin', '--all-local']
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${args.map((a) => '<string>' + escapeXml(a) + '</string>').join('')}</array>
<key>WorkingDirectory</key><string>${escapeXml(root)}</string>
<key>EnvironmentVariables</key><dict><key>CODEX_BIN</key><string>${escapeXml(codex)}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key>${app ? '<dict><key>SuccessfulExit</key><false/></dict>' : '<true/>'}<key>ThrottleInterval</key><integer>30</integer>
</dict></plist>`
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, xml, { flag: 'wx', mode: 0o600 })
    return true
}
