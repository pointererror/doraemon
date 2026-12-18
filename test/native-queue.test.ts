import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matchesRollout, NativeQueue } from '../src/native-queue.ts'
import { RelayQueue } from '../src/relay.ts'
import { Store } from '../src/store.ts'
import { PrivateChat } from '../src/private-chat.ts'
import { Navigation } from '../src/navigation.ts'
import type { Feedback } from '../src/cards.ts'

const t = { id: randomUUID(), name: '测试', projectId: null, cwd: '/tmp', updatedAt: 1 }
const receipt = { mid: 'message', id: 'id', card: 'card' }
function fixture() {
    const queue = new RelayQueue(':memory:', true)
    const sent: string[] = []
    const cards: Feedback[] = []
    const turns: any[] = []
    const reply = async (_mid: string, _id: string, f: Feedback, card?: string) => {
        cards.push(f)
        return card ?? 'card'
    }
    const io = {
        loaded: async () => true,
        send: async (thread: string, prompt: string) => {
            assert.equal(thread, t.id)
            sent.push(prompt)
            return true
        },
        turns: async () => turns,
    }
    const restart = () => new NativeQueue(queue, [t.id], reply, io)
    return { queue, sent, cards, turns, reply, io, restart, native: restart() }
}

function result(prompt: string, text = '结果', id = 'right') {
    return {
        id,
        status: 'completed',
        items: [
            { type: 'userMessage', content: [{ type: 'text', text: prompt }] },
            { type: 'agentMessage', phase: 'commentary', text: '中间过程' },
            { type: 'agentMessage', phase: 'final_answer', text },
        ],
    }
}

test('仅本人选择授权会话后投递，去重并匹配原轮，乱序状态不能覆盖最终卡片', async () => {
    const { queue, native, sent, cards, reply, turns, restart } = fixture()
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    nav.history = async () => ({ turn: undefined, next: null })
    const unexpected = async () => {
        throw Error('不允许替代回答')
    }
    const chat = new PrivateChat(new Store(':memory:'), {
        navigation: nav,
        reply,
        independent: unexpected,
        requirement: unexpected,
    })
    const send = (text: string, mid: string = randomUUID(), user = 'ou_owner') =>
        chat.receive({ mid, user, chat: 'oc_test', text })
    await send('配对 ' + chat.pairingCode)
    await send('最近会话')
    await send('选择 1')
    assert.match(cards.at(-1)!.text, /原生队列可用/)
    await send('问题', 'other', 'ou_wrong')
    assert.equal(sent.length, 0)
    await Promise.all([send('问题', 'one'), send('问题', 'one')])
    assert.equal(sent.length, 1)
    assert.match(sent[0], /^【飞书本人 [a-f0-9-]+】问题$/)
    assert.equal(queue.peek(t.id), undefined)
    assert.ok(!JSON.stringify(queue.db.prepare('SELECT * FROM relay').all()).includes('问题'))
    turns.push(result('无关轮次', '错答', 'other'), { ...result(sent[0]), status: 'inProgress' })
    await native.tick()
    assert.equal(cards.at(-1)?.state, 'thinking')
    turns[1] = result(sent[0])
    const next = restart()
    await Promise.all([next.tick(), next.tick()])
    await next.tick()
    assert.equal(cards.at(-1)?.text, '结果')
    assert.equal(cards.filter((c) => c.state === 'done').length, 1)
    assert.equal((await nav.stop()).state, 'failed')
})
test('非授权、离线、敏感输入、无回执均拒绝，不回退其他通道', async () => {
    const { io, native, sent } = fixture()
    assert.equal((await native.enqueue({ ...t, id: randomUUID() }, '测试', receipt)).state, 'failed')
    assert.equal((await native.enqueue(t, 'password', receipt)).state, 'failed')
    assert.equal((await native.enqueue(t, '测试', { ...receipt, card: undefined })).state, 'failed')
    io.loaded = async () => {
        throw Error('offline')
    }
    assert.equal((await native.enqueue(t, '测试', receipt)).state, 'failed')
    assert.equal(sent.length, 0)
})
test('并发占位、CLI 超时、重启后只读等待，不补发且超时可见', async () => {
    const { native, queue, io, sent, cards, restart } = fixture()
    io.send = async (_, prompt) => {
        sent.push(prompt)
        throw Error('timeout')
    }
    const results = await Promise.all([
        native.enqueue(t, '测试', receipt),
        native.enqueue(t, '另一个', { ...receipt, mid: 'two' }),
    ])
    assert.equal(results.filter((f) => f.state === 'queued').length, 1)
    queue.db.exec('UPDATE relay SET deadline=0')
    await native.tick()
    assert.equal(cards.length, 0)
    await restart().tick()
    assert.match(cards.at(-1)!.text, /超时/)
    assert.equal((await native.enqueue(t, '测试', receipt)).state, 'failed')
    assert.equal(sent.length, 1)
})
test('不回传敏感回答、多轮重复命中、混合输入或失败结果', async () => {
    for (const variant of ['sensitive', 'duplicate', 'mixed', 'interrupted', 'commentary']) {
        const { native, sent, cards, turns } = fixture()
        await native.enqueue(t, '问题', receipt)
        native.posted(receipt.mid)
        const item = result(sent[0], variant === 'sensitive' ? 'password' : '不应回传')
        turns.push(item)
        if (variant === 'mixed') item.items.push(result('另一个').items[0])
        if (variant === 'duplicate') turns.push(result(sent[0], '不应回传', 'two'))
        if (variant === 'interrupted') item.status = 'interrupted'
        if (variant === 'commentary') item.items.pop()
        await native.tick()
        assert.equal(cards.length, 1)
        assert.doesNotMatch(cards[0].text, /password|不应回传|中间过程/)
    }
})

test('尚未落盘的中断、未知状态和缺失最终回答均等待，同轮完成后只回传一次', async () => {
    const { native, sent, cards, turns, restart } = fixture()
    await native.enqueue(t, '问题', receipt)
    native.posted(receipt.mid)
    const complete = result(sent[0])
    turns.push({ ...complete, items: complete.items.slice(0, 1), status: 'interrupted', completedAt: null })
    await native.tick()
    assert.deepEqual(
        cards.map((c) => c.state),
        ['thinking'],
    )
    const resumed = restart()
    for (const status of ['interrupted', 'unknown', 'inProgress', 'completed']) {
        turns[0].status = status
        await resumed.tick()
    }
    assert.equal(cards.length, 1)
    turns[0] = complete
    await resumed.tick()
    await resumed.tick()
    assert.deepEqual(
        cards.map((c) => c.state),
        ['thinking', 'done'],
    )
    assert.equal(cards[1].text, '结果')
    assert.equal(sent.length, 1)
})

test('确认结束的中断和失败不返回答案，未确认的中断到期后提示核对', async () => {
    for (const status of ['interrupted', 'failed', 'timeout']) {
        const { native, sent, cards, turns, queue } = fixture()
        await native.enqueue(t, '问题', receipt)
        native.posted(receipt.mid)
        const expired = status === 'timeout'
        if (expired) queue.db.exec('UPDATE relay SET deadline=0')
        turns.push({
            ...result(sent[0]),
            status: expired ? 'interrupted' : status,
            completedAt: expired ? null : 100,
        })
        await native.tick()
        assert.equal(cards[0].state, 'failed')
        assert.match(cards[0].text, expired ? /超时/ : /中断|失败/)
    }
})

test('授权会话全文预览、历史翻页、返回原页与授权隔离', async () => {
    const { native } = fixture()
    const threads = [...Array.from({ length: 5 }, () => ({ ...t, id: randomUUID() })), t]
    const nav = new Navigation(async () => ({ projects: [], threads }))
    nav.native = native
    const reads: (string | null)[] = []
    nav.history = async (id, cursor) => {
        assert.equal(id, t.id)
        reads.push(cursor)
        return {
            turn: cursor
                ? result('之前', '旧回答')
                : result('【飞书本人 ' + randomUUID() + '】问答', '长'.repeat(180) + '末尾'),
            next: cursor ? null : 'older',
        }
    }
    await nav.command('最近会话')
    const denied = await nav.command('选择 1')
    assert.match(denied!.text, /未授权/)
    assert.equal(reads.length, 0)
    await nav.command('返回列表')
    const page = await nav.command('下一页')
    const card = await nav.command('选择 1')
    assert.equal(nav.action(page!.buttons![0].key), undefined)
    assert.match(card!.text, /问答/)
    assert.doesNotMatch(card!.text, /飞书本人|中间过程/)
    assert.match(card!.text, /末尾/)
    assert.doesNotMatch(JSON.stringify(card!.buttons), /展开全文|收起/)
    assert.match((await nav.command('更早一轮'))!.text, /旧回答/)
    assert.match((await nav.command('刷新最新'))!.text, /问答/)
    assert.deepEqual(reads, [null, 'older', null])
    assert.match((await nav.command('返回列表'))!.text, /2\/2/)
    await nav.command('选择 1')
    threads.pop()
    assert.equal((await nav.command('刷新最新'))!.state, 'failed')
    assert.equal(reads.length, 4)
})

test('最近活跃排序、搜索、重启恢复与旧项目失效，首条普通文本不能直接投递', async () => {
    const { Preferences } = await import('../src/preferences.ts')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const file = join(mkdtempSync(join(tmpdir(), 'nav-')), 'prefs.json')
    const { native, sent } = fixture()
    const data = { projects: [], threads: [{ ...t, id: randomUUID(), name: '另一个', updatedAt: 2 }, t] }
    const make = () => {
        const nav = new Navigation(async () => data)
        nav.native = native
        nav.preferences = new Preferences(file)
        nav.browsing = true
        nav.history = async () => ({ turn: undefined, next: null })
        return nav
    }
    const nav = make()
    const first = await nav.command('最近会话')
    assert.ok(first!.buttons![0].locked)
    await nav.command('搜索 测试')
    await nav.command('选择 1')
    const { readFileSync, writeFileSync } = await import('node:fs')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...saved, pins: [saved.last] }))
    const next = make()
    assert.match((await next.command('项目内容有变化'))!.hint!, /未发送/)
    assert.equal(next.thread?.id, t.id)
    assert.equal(sent.length, 0)
    data.threads[1] = { ...t, cwd: '/different' }
    assert.match((await make().command('当前会话'))!.text, /未选择/)
    data.threads[1] = t
    data.threads.reverse()
    const recent = await next.command('最近会话')
    assert.match(recent!.buttons![0].row!, /另一个/)
    assert.doesNotMatch(JSON.stringify(recent), /★|收藏/)
    const detail = await next.command('选择 2')
    assert.doesNotMatch(JSON.stringify(detail), /收藏/)
    const { renderCard } = await import('../src/cards.ts')
    const rows = JSON.parse(renderCard(detail!)).body.elements.filter((e: any) => e.tag === 'column_set')
    assert.deepEqual(
        rows.map((row: any) => row.columns.map((c: any) => c.elements[0].text.content)),
        [['刷新最新'], ['返回列表', '切换项目']],
    )
    for (const command of ['收藏', '取消收藏', '收藏夹'])
        assert.match((await next.command(command))!.text, /最近会话/)
})

test('回传失败后按原任务重读，错误卡片、其他项目不可用，不重复执行', async () => {
    const { queue, native, io, sent, turns } = fixture()
    await native.enqueue(t, '提问', receipt)
    native.posted(receipt.mid)
    turns.push(result(sent[0], '原来的答案'))
    const broken = new NativeQueue(
        queue,
        [t.id],
        async () => {
            throw Error('delivery')
        },
        io,
    )
    await broken.tick()
    const job = native.tasks([t])[0].job
    assert.equal(native.receipt(job, 'wrong'), undefined)
    assert.equal(native.receipt(job, receipt.card)?.thread, t.id)
    assert.equal((await native.recover(job, [])).state, 'failed')
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    const home = await nav.command('首页')
    const entry = home!.buttons!.find((b) => b.label === '任务记录')!
    assert.equal(nav.action(entry.key), '任务记录')
    const list = await nav.command(nav.action(entry.key)!)
    assert.equal(list!.title, '任务记录')
    assert.equal(nav.action(list!.buttons![0].key), '任务 ' + job)
    const answer = await nav.recover(job)
    assert.equal(answer.text, '原来的答案')
    assert.deepEqual(
        answer.buttons!.map((b) => b.label),
        ['重新获取回答', '最近会话'],
    )
    assert.equal((await nav.command('我的任务'))!.title, '任务记录')
    turns[0] = result(sent[0], '轮次不符', 'different')
    assert.equal((await native.recover(job, [t])).state, 'failed')
    assert.equal(sent.length, 1)
})
test('桌面审批、等待输入、恢复执行各更新一次，完成后可从任务卡查看', async () => {
    const { native, cards, turns, sent } = fixture()
    await native.enqueue(t, '测试', receipt)
    native.posted(receipt.mid)
    turns.push({ ...result(sent[0]), status: 'inProgress' })
    for (const flag of ['等待审批', '等待审批', '等待输入', undefined] as const) {
        native.wait = async () => flag
        await native.tick()
    }
    assert.deepEqual(
        cards.map((c) => c.title),
        ['等待审批', '等待输入', '处理中'],
    )
    turns[0].status = 'completed'
    await native.tick()
    assert.equal(cards.at(-1)?.buttons?.[0].label, '查看会话')
    assert.equal((await native.recover(native.tasks([t])[0].job, [t])).text, '结果')
    assert.equal(sent.length, 1)
})

test('原任务按钮校验账号、卡片和任务，重读不会重复投递', async () => {
    const { native, reply, turns, cards, sent } = fixture()
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    nav.history = async () => ({ turn: undefined, next: null })
    const no = async () => {
        throw Error('wrong mode')
    }
    const chat = new PrivateChat(new Store(':memory:'), {
        navigation: nav,
        reply,
        independent: no,
        requirement: no,
    })
    const send = (text: string) => chat.receive({ mid: randomUUID(), chat: 'chat', user: 'ou_test', text })
    await send('配对 ' + chat.pairingCode)
    await send('最近会话')
    await send('选择 1')
    await send('联调')
    turns.push({ ...result(sent[0]), status: 'failed', completedAt: 100 })
    await native.tick()
    const key = cards.at(-1)?.buttons?.[0].key
    assert.ok(key?.startsWith('receipt:'))
    const event = {
        operator: { open_id: 'ou_test' },
        context: { open_chat_id: 'chat', open_message_id: 'card' },
        action: { value: { navigation: key } },
    }
    assert.equal(chat.click({ ...event, operator: { open_id: 'ou_other' } }), false)
    assert.equal(chat.click({ ...event, context: { ...event.context, open_message_id: 'other' } }), false)
    turns[0] = result(sent[0])
    assert.equal(chat.click(event), true)
    assert.equal(chat.click(event), false)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(cards.at(-1)?.text, '结果')
    assert.equal(sent.length, 1)
})

test('本人全会话动态加入新项目，未加载可预览、不可投递，移除或读取失败立即失效', async () => {
    const { queue, io, reply, sent } = fixture()
    const other = { ...t, id: randomUUID(), projectId: 'p2', cwd: '/other' }
    let threads: (typeof t | typeof other)[] = [t]
    let offline = false
    const native = new NativeQueue(
        queue,
        async () => {
            if (offline) throw Error('offline')
            return { projects: [], threads }
        },
        reply,
        io,
    )
    const nav = new Navigation(() => native.readCatalog())
    nav.native = native
    nav.history = async () => ({ turn: result('测试', '历史回答'), next: null })
    await nav.command('首页')
    assert.ok(native.authorized(t))
    assert.ok(!native.authorized(other))
    threads = [other, t]
    io.loaded = async () => false
    const page = await nav.command('最近会话')
    assert.equal(page?.buttons?.filter((b) => b.row && !b.locked).length, 2)
    const detail = await nav.command('选择 1')
    assert.match(detail!.text, /历史回答/)
    assert.match(detail!.subtitle!, /发送时加载/)
    assert.equal((await nav.task('不要发送', receipt)).state, 'failed')
    assert.ok(!native.authorized({ ...other, cwd: '/changed' }))
    threads = [t]
    io.loaded = async () => true
    assert.equal((await nav.task('不要发送', receipt)).state, 'failed')
    assert.ok(!native.authorized(other))
    offline = true
    await assert.rejects(native.readCatalog())
    assert.ok(!native.authorized(t))
    assert.equal(sent.length, 0)
})

test('全会话重启后只对当前索引中的任务回传，查询和卡片复核使用相同范围', async () => {
    const { queue, io, reply, turns, cards, sent } = fixture()
    let threads = [t]
    const start = () => new NativeQueue(queue, async () => ({ projects: [], threads }), reply, io)
    const native = start()
    await native.readCatalog()
    await native.enqueue(t, '问题', receipt)
    native.posted(receipt.mid)
    turns.push(result(sent[0]))
    const restarted = start()
    threads = []
    await restarted.tick()
    assert.equal(cards.length, 0)
    threads = [t]
    await restarted.tick()
    assert.equal(cards.at(-1)?.state, 'done')
    const task = restarted.tasks(threads)[0]
    assert.ok(restarted.receipt(task.job, receipt.card))
    threads = []
    await restarted.readCatalog()
    assert.equal(restarted.receipt(task.job, receipt.card), undefined)
    assert.equal((await restarted.recover(task.job, [t])).state, 'failed')
    assert.equal(sent.length, 1)
})

test('已配对本人可按需求进入原会话，支持长代码、链接、编辑工具，过程只显示类型', async () => {
    const { Owner } = await import('../src/owner.ts')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const owner = new Owner(join(mkdtempSync(join(tmpdir(), 'owner-test-')), 'owner'), 'test')
    owner.bind('ou_owner')
    const { native, reply, cards, sent, turns } = fixture()
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    nav.history = async () => ({ turn: undefined, next: null })
    const db = new Store(':memory:')
    db.put({
        code: 'DEMO',
        name: '测试',
        aliases: [],
        chat: 'oc_group',
        thread: t.id,
        project: t.cwd,
        readers: [],
        owners: {},
        state: 'active',
        revision: 'one',
    })
    const unexpected = async () => {
        throw Error('unexpected')
    }
    const chat = new PrivateChat(db, {
        owner,
        navigation: nav,
        reply,
        independent: unexpected,
        requirement: unexpected,
    })
    const send = (text: string, user = 'ou_owner') =>
        chat.receive({ user, text, mid: randomUUID(), chat: 'oc_private' })
    await send('切换需求 DEMO', 'ou_other')
    assert.equal(cards.length, 0)
    await send('切换需求 DEMO')
    assert.equal(nav.thread?.id, t.id)
    const code = '修改代码 https://example.org/test\n`List<String>`\n' + '示例'.repeat(500)
    await send(code)
    assert.ok(sent[0]?.endsWith(code))
    const turn = result(sent[0])
    turns.push({
        ...turn,
        status: 'inProgress',
        items: [turn.items[0], { type: 'commandExecution', command: 'hidden' }],
    })
    native.wait = async () => undefined
    await native.tick()
    assert.equal(cards.at(-1)?.activity, '执行命令')
    turns[0].items.push({ type: 'fileChange', text: 'hidden' }, turn.items.at(-1))
    turns[0].status = 'completed'
    await native.tick()
    assert.equal(cards.at(-1)?.activity, '执行命令 · 编辑文件')
    assert.doesNotMatch(JSON.stringify(cards), /hidden|中间过程/)
    assert.equal(sent.length, 1)
})

test('本人选择和浏览不打开桌面，仅在实际投递时后台打开', async () => {
    const { queue, reply, io, sent } = fixture()
    const opened: string[] = []
    let checks = 0
    const native = new NativeQueue(queue, [t.id], reply, {
        ...io,
        openDesktop: async (id) => {
            opened.push(id)
        },
        loaded: async () => {
            checks++
            return opened.length > 0
        },
    })
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    nav.history = async () => ({ turn: undefined, next: null })
    await nav.command('最近会话')
    assert.equal(opened.length, 0)
    const first = await nav.command('选择 1')
    assert.match(first!.subtitle!, /发送时加载/)
    assert.equal(checks, 1)
    assert.doesNotMatch(JSON.stringify(first), /前台打开|后台重试/)
    await nav.command('刷新最新')
    await nav.command('当前会话')
    await nav.openTask(t.id)
    assert.deepEqual(opened, [])
    assert.equal((await nav.task('现在投递', receipt)).state, 'queued')
    assert.deepEqual(opened, [t.id])
    assert.equal(sent.length, 1)
})

test('未授权不打开，打开失败保留历史预览，重试成功不补发旧任务', async () => {
    const { queue, reply, io, sent } = fixture()
    let opens = 0
    const native = new NativeQueue(queue, [t.id], reply, {
        ...io,
        openDesktop: async () => {
            if (++opens === 1) throw Error('unavailable')
        },
        loaded: async () => opens > 1,
    })
    assert.equal((await native.enqueue({ ...t, id: randomUUID() }, '不发送', receipt)).state, 'failed')
    assert.equal(opens, 0)
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    nav.history = async () => ({ turn: result('问题', '历史回答'), next: null })
    await nav.command('最近会话')
    const card = await nav.command('选择 1')
    assert.match(card!.subtitle!, /发送时加载/)
    assert.match(card!.text, /历史回答/)
    assert.equal((await nav.task('未提交', receipt)).state, 'failed')
    assert.equal(opens, 1)
    assert.equal(sent.length, 0)
    assert.equal((await nav.task('新任务', { ...receipt, mid: 'new' })).state, 'queued')
    assert.equal(opens, 2)
    assert.equal(sent.length, 1)
    assert.doesNotMatch(sent[0], /未提交/)
})

test('已加载会话从列表和任务卡打开均不触发桌面跳转', async () => {
    const { queue, reply, io } = fixture()
    const modes: string[] = []
    const native = new NativeQueue(queue, [t.id], reply, {
        ...io,
        openDesktop: async (id) => {
            modes.push(id)
        },
    })
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    nav.history = async () => ({ turn: undefined, next: null })
    await nav.command('最近会话')
    assert.match((await nav.command('选择 1'))!.subtitle!, /可续聊/)
    assert.match((await nav.openTask(t.id)).subtitle!, /可续聊/)
    assert.deepEqual(modes, [])
})

test('旧版前台打开指令不再触发桌面操作或作为任务发送', async () => {
    const { queue, reply, io, sent } = fixture()
    let opens = 0
    const native = new NativeQueue(queue, [t.id], reply, {
        ...io,
        loaded: async () => false,
        openDesktop: async () => {
            opens++
        },
    })
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.native = native
    nav.history = async () => ({ turn: undefined, next: null })
    await nav.openTask(t.id)
    for (const text of ['前台打开会话', '重新打开会话']) assert.ok(await nav.command(text))
    assert.equal(opens, 0)
    assert.equal(sent.length, 0)
})

test('会话文件兼容普通和附加 UUID 两种格式，拒绝误匹配、错误元数据和缺失文件', async (ctx) => {
    const dir = await mkdtemp(join(tmpdir(), 'doraemon-rollout-'))
    ctx.after(() => rm(dir, { recursive: true, force: true }))
    const extra = randomUUID()
    const file = (key: string) => join(dir, 'rollout-2026-12-17T17-54-00-' + key + '.jsonl')
    const header = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id } })
    for (const suffix of ['', '_' + extra]) {
        const path = file(t.id + suffix)
        await writeFile(path, header(t.id) + '\ninvalid later record\n')
        assert.equal(await matchesRollout(path, t.id), true)
        await writeFile(path, header(extra) + '\n' + header(t.id))
        assert.equal(await matchesRollout(path, t.id), false)
    }
    for (const key of [extra + '_' + t.id, t.id + '_bad', t.id + '_' + extra + '_' + extra]) {
        await writeFile(file(key), header(t.id))
        assert.equal(await matchesRollout(file(key), t.id), false)
    }
    for (const invalid of ['', '{', JSON.stringify({ type: 'event_msg', payload: { id: t.id } })]) {
        await writeFile(file(t.id), invalid)
        assert.equal(await matchesRollout(file(t.id), t.id), false)
    }
    assert.equal(await matchesRollout(file(extra), extra), false)
    assert.equal(await matchesRollout('rollout-' + t.id + '.jsonl', t.id), false)
})
