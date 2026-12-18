import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pairingSession } from '../src/pairing.ts'
import { appIdForProject, projectConfig } from '../src/config.ts'

test('向导只允许有效期内首次正确私聊配对，忽略群、过期、旧消息及重放', () => {
    const session = pairingSession(100)
    const event = (text: string, type = 'p2p', when = 101) => ({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_demo' } },
        message: {
            message_type: 'text',
            chat_type: type,
            message_id: 'm',
            chat_id: 'c',
            create_time: when,
            content: JSON.stringify({ text }),
        },
    })
    const correct = '配对 ' + session.code
    assert.equal(session.accept(event(correct, 'group'), 110), undefined)
    assert.equal(session.accept(event(correct, 'p2p', 99), 110), undefined)
    assert.equal(session.accept(event('配对 invalid'), 110), undefined)
    assert.equal(session.accept(event(correct), 110), 'ou_demo')
    assert.equal(session.accept(event(correct), 111), undefined)
    const next = pairingSession(100)
    assert.equal(next.accept(event('配对 ' + next.code), 900100), undefined)
})

test('新用户配置优先，旧配置仍可读，错误配置不能回退到另一个应用', (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'dora-config-'))
    ctx.after(() => rmSync(dir, { recursive: true, force: true }))
    const legacy = pathToFileURL(join(dir, '.env.local'))
    const local = join(dir, 'app.env')
    writeFileSync(legacy, 'FEISHU_APP_ID=cli_old')
    const get = () => appIdForProject(undefined, projectConfig(local, legacy))
    const prior = process.env.FEISHU_APP_ID
    delete process.env.FEISHU_APP_ID
    try {
        assert.equal(get(), 'cli_old')
        writeFileSync(local, 'FEISHU_APP_ID=cli_new')
        assert.equal(get(), 'cli_new')
        writeFileSync(local, 'invalid')
        assert.throws(get, /FEISHU_APP_ID/)
        assert.equal(readFileSync(legacy, 'utf8'), 'FEISHU_APP_ID=cli_old')
    } finally {
        if (prior !== undefined) process.env.FEISHU_APP_ID = prior
    }
})

test('配对子进程可用自定义名称，密钥只经管道传入，已绑定身份不能被替换', async (ctx) => {
    const { spawn } = await import('node:child_process')
    const { mkdirSync, readdirSync } = await import('node:fs')
    const { createInterface } = await import('node:readline')
    const { once } = await import('node:events')
    const home = mkdtempSync(join(tmpdir(), 'dora-pair-'))
    ctx.after(() => rmSync(home, { recursive: true, force: true }))
    const dir = join(home, 'Library', 'Application Support', 'feishu-codex')
    mkdirSync(dir, { recursive: true })
    // 只在测试子进程替换 SDK 与钥匙串，禁止读真实凭据或连接飞书。
    const fixture = `
        import * as Lark from '@larksuiteoapi/node-sdk'
        import child from 'node:child_process'
        import {syncBuiltinESMExports} from 'node:module'
        import {createInterface} from 'node:readline'
        child.execFileSync = () => 'simulated-value'
        syncBuiltinESMExports()
        Lark.Client.prototype.request = async () => ({bot:{open_id:'ou_bot', app_name:'开发小助手'}})
        let handler
        Lark.EventDispatcher.prototype.register = function(events) {
            handler=events['im.message.receive_v1']
            return this
        }
        Lark.WSClient.prototype.start = async function(){
            createInterface({input:process.stdin}).on('line',text=>handler({
                sender:{sender_type:'user', sender_id:{open_id:'ou_example'}},
                message:{create_time:String(Date.now()),message_type:'text',chat_type:'p2p',
                    chat_id:'oc_test',message_id:'one',content:JSON.stringify({text})}
            }))
            this.onReady()
        }
        await import('./scripts/pair.ts')
    `
    async function run(appId: string) {
        const p = spawn(process.execPath, ['--input-type=module', '-e', fixture], {
            env: { HOME: home, DORAEMON_APP: 'fixture' },
            timeout: 8000,
        })
        const exit = once(p, 'close')
        p.stdin.on('error', () => {})
        p.stdin.write(JSON.stringify({ appId, secret: 'simulated-value' }) + '\n')
        const phases: string[] = []
        for await (const line of createInterface({ input: p.stdout })) {
            if (line === 'AUTHENTICATED') {
                phases.push('auth')
                p.stdin.write('CONNECT\n')
            } else if (/^PAIR [a-f0-9]{12}$/.test(line)) {
                phases.push('pair')
                p.stdin.write('配对 ' + line.slice(5) + '\n')
            } else phases.push('unexpected')
        }
        return { code: (await exit)[0], phases }
    }
    assert.deepEqual(await run('cli_example'), { code: 0, phases: ['auth', 'pair'] })
    const app = join(dir, 'app.env')
    const owner = join(dir, 'private-owner.sha256')
    assert.equal(readFileSync(app, 'utf8'), 'FEISHU_APP_ID=cli_example\n')
    const digest = readFileSync(owner, 'utf8')
    assert.match(digest, /^[\da-f]{64}$/)
    assert.deepEqual(await run('cli_other'), { code: 2, phases: [] })
    assert.equal(readFileSync(owner, 'utf8'), digest)
    assert.equal(readFileSync(app, 'utf8'), 'FEISHU_APP_ID=cli_example\n')
    assert.equal(
        readdirSync(dir).some((name) => readFileSync(join(dir, name)).includes('simulated-value')),
        false,
    )
})
