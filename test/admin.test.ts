import fs from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Client } from '@larksuiteoapi/node-sdk'
import { Store } from '../src/store.ts'
import { RelayQueue } from '../src/relay.ts'
import { NativeQueue } from '../src/native-queue.ts'
import { Admin, handleCommand } from '../src/admin.ts'
import { Worker } from '../src/worker.ts'
import { loginAgent } from '../src/login-agent.ts'
const id = randomUUID(),
    other = randomUUID()
const data = {
    chat: 'oc_demo',
    thread: id,
    revision: null,
    active: true,
    readers: ['ou_dev'],
    owners: { 产品: 'ou_product' },
    all: false,
}
function setup() {
    const store = new Store(':memory:'),
        relay = new RelayQueue(':memory:', true)
    const queue = new NativeQueue(relay, [id], async () => {
        throw Error('unexpected')
    })
    const client = {
        im: {
            chat: {
                list: async () => ({ code: 0, data: { items: [{ chat_id: data.chat, name: '测试群' }] } }),
            },
            chatMembers: {
                get: async () => ({
                    code: 0,
                    data: {
                        items: ['ou_dev', 'ou_product'].map((member_id) => ({ member_id, name: '成员' })),
                    },
                }),
            },
        },
    } as unknown as Client
    const read = async () => ({
        projects: [],
        threads: [id, other].map((id) => ({ id, name: '联调', projectId: null, cwd: '/tmp', updatedAt: 1 })),
    })
    return new Admin({ store, relay, queue, client, read, dir: mkdtempSync(join(tmpdir(), 'admin-')) })
}
test('群配置校验成员、版本和会话，默认绑定切换、解除后可重新绑定', async () => {
    const a = setup()
    await a.request('settings', { ...a.settings, groups: false })
    assert.equal(a.settings.groups, false)
    await assert.rejects(a.bind({ ...data, readers: ['ou_wrong'] }))
    await assert.rejects(a.bind({ ...data, owners: { 产品: 'ou_other' } }))
    await assert.rejects(a.bind({ ...data, thread: randomUUID() }))
    await a.bind(data)
    assert.equal(a.settings.groups, false)
    await assert.rejects(a.bind(data))
    const store = a.ports.store
    const first = store.bindings()[0]
    assert.ok(!('mode' in first))
    await a.bind({ ...data, revision: first.revision, thread: other, active: false })
    const b = store.bindings()[0]
    assert.equal(b.thread, other)
    assert.equal(b.state, 'paused')
    await assert.rejects(a.request('unbind', first))
    await a.request('unbind', b)
    assert.equal(a.snapshot().bindings.length, 0)
    await a.bind(data)
    assert.equal(a.snapshot().bindings.length, 1)
})
test('同群默认绑定和指定需求，消息权限和全局停用阻断待发送的回答', async () => {
    const a = setup(),
        store = a.ports.store
    await a.bind(data)
    const b = store.bindings()[0]
    store.put({ ...b, code: 'B02', primary: false, thread: other, name: '其他需求', revision: randomUUID() })
    const m = { mid: 'a', user: 'ou_dev', chat: data.chat, text: '什么规则' }
    store.receive({ ...m, user: 'ou_other', mid: 'blocked' })
    store.receive(m)
    store.receive({ ...m, mid: 'b', text: 'B02 规则' })
    assert.equal(store.jobs('queued').length, 2)
    assert.equal(store.linked('a')?.origin, id)
    assert.equal(store.linked('b')?.origin, other)
    let enabled = true
    const worker = new Worker(store, {
        send: async () => {
            throw Error('should not send')
        },
        deliver: async () => false,
    })
    worker.advance = async () => {
        enabled = false
        return '测试'
    }
    worker.enabled = () => enabled
    await worker.tick()
    assert.equal(store.jobs('queued').length, 2)
    assert.ok(!JSON.stringify(a.snapshot()).includes(m.text))
})
test('群聊默认开启，未绑定的群不处理，手动关闭后重启仍关闭', async () => {
    const a = setup()
    assert.equal(a.settings.groups, true)
    a.ports.store.receive({ user: 'ou_dev', chat: data.chat, mid: 'unbound', text: '规则' })
    assert.equal(a.ports.store.jobs('queued').length, 0)
    await a.request('settings', { ...a.settings, groups: false })
    assert.equal(new Admin(a.ports).settings.groups, false)
})
test('设置范围、持久化和全群开关', async () => {
    const a = setup()
    await assert.rejects(a.request('settings', { ...a.settings, minutes: 0 }))
    await a.request('settings', { ...a.settings, minutes: 15, memory: 3 })
    const again = new Admin(a.ports)
    assert.equal(again.ports.queue.minutes, 15)
    assert.equal(again.settings.memory, 3)
    await a.bind({ ...data, all: true, readers: [] })
    a.ports.store.receive({ user: 'ou_other', chat: data.chat, mid: 'a', text: '规则' })
    assert.equal(a.ports.store.jobs('queued').length, 1)
})
test('登录项只在隔离目录渲染，启动参数走统一服务', () => {
    const dir = mkdtempSync(join(tmpdir(), 'login-'))
    assert.equal(loginAgent(true, dir), true)
    const text = readFileSync(join(dir, 'local.feishu-codex.dashboard.plist'), 'utf8')
    assert.match(text, /--admin/)
    assert.doesNotMatch(text, /secret|token/i)
    assert.equal(loginAgent(false, dir), false)
})

test('菜单栏登录项启动应用，手动退出后不拉起第二个机器人', () => {
    const dir = mkdtempSync(join(tmpdir(), 'menu-'))
    const app = join(dir, 'Doraemon.app/Contents/MacOS')
    const { mkdirSync, writeFileSync } = fs
    mkdirSync(app, { recursive: true })
    const exe = join(app, 'Doraemon')
    writeFileSync(exe, '', { mode: 0o700 })
    const previous = process.env.DORAEMON_APP
    try {
        process.env.DORAEMON_APP = exe
        loginAgent(true, dir)
        const xml = readFileSync(join(dir, 'local.feishu-codex.dashboard.plist'), 'utf8')
        assert.ok(xml.includes(exe))
        assert.match(xml, /SuccessfulExit<\/key><false\/>/)
        assert.doesNotMatch(xml, /private-service|--admin/)
        loginAgent(false, dir)
    } finally {
        if (previous === undefined) delete process.env.DORAEMON_APP
        else process.env.DORAEMON_APP = previous
    }
})
test('原生管道按编号返回，拒绝未知命令，异常不泄露参数', async () => {
    const a = setup()
    const id = randomUUID()
    const call = (method: string, data = {}) => handleCommand(a, JSON.stringify({ id, method, data }))
    assert.deepEqual(await call('state'), { id, result: a.snapshot() })
    assert.deepEqual(await call('settings', { ...a.settings, groups: false }), { id, result: a.settings })
    assert.equal(a.settings.groups, false)
    assert.equal(await call('unknown'), undefined)
    assert.equal(await handleCommand(a, 'bad'), undefined)
    assert.deepEqual(await call('bind', { invalid: 'test-input' }), { id, error: 'failed' })
})
test('原生工作台通过管道命令新建、暂停、拒绝过期版本并解除群授权', async () => {
    const admin = setup()
    const call = async (method: string, data: object) => {
        const id = randomUUID()
        const reply = await handleCommand(admin, JSON.stringify({ id, method, data }))
        assert.equal(reply?.id, id)
        return reply
    }
    assert.equal((await call('bind', data))?.result, true)
    const first = admin.snapshot().bindings[0]
    assert.equal(first.thread, id)
    assert.equal((await call('bind', { ...data, revision: first.revision, active: false }))?.result, true)
    assert.equal((await call('unbind', first))?.error, 'stale')
    const current = admin.snapshot().bindings[0]
    assert.equal(current.state, 'paused')
    assert.equal((await call('unbind', current))?.result, true)
    assert.equal(admin.snapshot().bindings.length, 0)
})
test('指定成员留空不会开放全群提问', async () => {
    const a = setup()
    await a.bind({ ...data, readers: [], all: false })
    const saved = a.snapshot().bindings[0]
    assert.equal(saved.all, false)
    assert.deepEqual(saved.readers, [])
    a.ports.store.receive({ user: 'ou_dev', chat: data.chat, mid: 'visitor', text: '进度' })
    assert.equal(a.ports.store.jobs('queued').length, 0)
})

test('旧模式字段不再影响绑定，重新保存保留群和会话', async () => {
    const a = setup()
    await a.bind(data)
    const store = a.ports.store
    const legacy = { ...store.bindings()[0], mode: 'fork' }
    store.put(legacy)
    assert.ok(!('mode' in a.snapshot().bindings[0]))
    assert.ok(!('mode' in store.get(legacy.code)!))
    await a.bind({ ...data, revision: legacy.revision })
    const edited = store.bindings()[0]
    assert.equal(edited.thread, legacy.thread)
    assert.equal(edited.chat, legacy.chat)
    assert.ok(!('mode' in edited))
})

test('旧回答范围不进入工作台或新绑定，编辑保留成员与负责人', async () => {
    const a = setup()
    await a.bind(data)
    const store = a.ports.store
    const legacy = { ...store.bindings()[0], topics: ['需求规则'] }
    store.put(legacy)
    assert.ok(!('topics' in a.snapshot().bindings[0]))
    assert.ok(!('topics' in store.get(legacy.code)!))
    await a.bind({ ...data, revision: legacy.revision })
    const edited = store.bindings()[0]
    assert.deepEqual(edited.readers, legacy.readers)
    assert.deepEqual(edited.owners, legacy.owners)
    assert.ok(!('topics' in edited))
})
