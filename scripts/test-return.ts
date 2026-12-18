import { spawn } from 'node:child_process'
import { mkdtempSync, existsSync, mkdirSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { Desktop } from '../src/desktop.ts'
import { session, deliver } from '../src/codex.ts'
import assert from 'node:assert/strict'

const dir = mkdtempSync('/private/tmp/bridge-')
process.env.CODEX_HOME = dir
delete process.env.CODEX_THREAD_ID
const control = dir + '/app-server-control'
mkdirSync(control)
const socket = control + '/app-server-control.sock'
const child = spawn('codex', ['app-server', '--listen', 'unix://' + socket], { cwd: dir, stdio: 'ignore' })
try {
    for (let i = 0; i < 100 && !existsSync(socket); i++) await sleep(50)
    assert.ok(existsSync(socket), 'missing test socket')
    await session(async (rpc) => {
        console.log('initialized')
        const { thread } = await rpc('thread/start', {
            cwd: dir,
            approvalPolicy: 'never',
            sandbox: 'read-only',
        })
        console.log('shared thread', thread.status.type)
        const ok = await deliver(thread.id, 'test', '模拟答复')
        assert.ok(ok)
        console.log('inject accepted')
        const desktop = new Desktop()
        assert.equal(await desktop.status(thread), '原会话已连接')
        const { project } = await rpc('project/create', {
            name: 'bridge temporary test',
            roots: [{ path: dir }],
            idempotencyKey: crypto.randomUUID(),
        })
        const created = await desktop.create(project)
        assert.equal(created.projectId, project.id)
        console.log('project and thread creation accepted')
    }, true)
} finally {
    child.kill()
}
