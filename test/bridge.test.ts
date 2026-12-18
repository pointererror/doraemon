import test from 'node:test'
import assert from 'node:assert/strict'
import { Store, safe, type Binding, type Job } from '../src/store.ts'
import { Owner } from '../src/owner.ts'
import { Worker, type Ports } from '../src/worker.ts'
import { parseEvent, receiveGroup, sender } from '../src/feishu.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const b: Binding = {
    code: 'A01',
    chat: 'oc_test',
    name: '列表',
    aliases: ['排序'],
    thread: 'threadA',
    project: '/tmp',
    revision: 'a',
    owners: { product: 'ou_pm' },
    readers: ['ou_dev'],
    state: 'active',
}
const m = { mid: 'one', user: 'ou_dev', chat: b.chat, text: '排序规则' }
function setup(
    ports: Partial<Ports> & {
        answer?: (thread: string, question: string, report?: (value: string) => void) => Promise<string>
    } = {},
    path = ':memory:',
) {
    const s = new Store(path)
    s.put(b)
    const sent: string[] = []
    const worker = new Worker(s, {
        deliver: async () => false,
        send: async (_, j, text) => {
            sent.push(text)
            return 'reply' + j.mid
        },
        ...ports,
    })
    worker.advance = async (_, _binding, job, question, _desktop, _minutes, _enabled, update) => {
        if (!ports.answer) return job.origin
        const summaries: string[] = []
        const result = await ports.answer(job.origin, question, (value) => summaries.push(value))
        if (summaries.length) await update('处理中', summaries[0])
        job.activity = summaries.at(-1)
        return result
    }
    return { s, worker, sent }
}
test('只接收群成员明确提及机器人的文本', () => {
    const e = {
        sender: { sender_id: { open_id: m.user }, sender_type: 'user' },
        message: {
            chat_id: m.chat,
            message_id: m.mid,
            message_type: 'text',
            chat_type: 'group',
            mentions: [{ id: { open_id: 'bot' }, key: '@_user_1' }],
            content: JSON.stringify({ text: '@_user_1 排序规则' }),
        },
    }
    assert.equal(parseEvent(e, 'bot')?.text, m.text)
    assert.equal(parseEvent(e, 'other'), undefined)
    e.message.chat_type = 'p2p'
    assert.equal(parseEvent(e, 'bot'), undefined)
})
test('同群多需求、回复链、事件去重和访问控制', async () => {
    const { s, worker, sent } = setup()
    s.put({ ...b, thread: 'threadB', revision: 'b', code: 'B02', name: '报表', aliases: [] })
    s.receive({ ...m, user: 'ou_other' })
    s.receive(m)
    s.receive(m)
    await Promise.all([worker.tick(), worker.tick()])
    assert.deepEqual(sent, ['threadA'])
    s.receive({ ...m, mid: 'two', text: '进度', parent: 'replyone' })
    s.receive({ ...m, mid: 'three', text: '进度' })
    s.receive({ ...m, mid: 'four', text: 'B02' })
    await worker.tick()
    assert.equal(sent[1], 'threadA')
    assert.match(sent[2], /需求编号/)
    assert.equal(sent[3], 'threadB')
})
test('跨会话询问仅接受指定负责人引用回复，忙时重试', async () => {
    let busy = true
    const { s, worker } = setup({
        deliver: async (thread, id, result) => {
            assert.equal(thread, 'origin')
            assert.equal(result, '是')
            return !busy
        },
    })
    assert.throws(() => s.ask(b.code, 'origin', 'other', '是否展示'))
    const id = s.ask(b.code, 'origin', 'product', '是否展示')
    assert.equal(s.ask(b.code, 'origin', 'product', '是否展示'), id)
    await worker.tick()
    const reply = { ...m, text: '是', parent: s.job(id)!.mid }
    s.receive(reply)
    assert.equal(s.job(id)?.status, 'waiting')
    s.receive({ ...reply, user: 'ou_pm', mid: 'two' })
    await worker.tick()
    assert.equal(s.job(id)?.status, 'answered')
    busy = false
    worker.nextAttempt.clear()
    await worker.tick()
    assert.equal(s.job(id)?.status, 'delivered')
})
test('暂停时取消待发送内容', async () => {
    const { s, worker, sent } = setup({
        answer: async () => {
            s.put({ ...b, state: 'paused', revision: 'new' })
            return 'ok'
        },
    })
    s.receive(m)
    await worker.tick()
    await worker.tick()
    assert.equal(sent.length, 0)
})
test('敏感输入输出与模型失败降级', async () => {
    for (const value of [
        'password: example',
        '13800000000',
        'a@example.org',
        '<at>',
        'DEBUG example',
        '私下讨论',
    ])
        assert.equal(safe(value), false)
    const { s, worker, sent } = setup({ answer: async () => 'token = example' })
    s.receive(m)
    await worker.tick()
    assert.match(sent[0], /待确认/)
})
test('重启恢复待办，发送状态不明不自动重发', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'bridge-')), 'test.sqlite')
    const { s } = setup({}, path)
    s.receive(m)
    const id = s.ask(b.code, 'origin', 'product', '是否展示')
    s.save({ ...s.job(id)!, status: 'sending' })
    s.db.close()
    const { s: db, worker, sent } = setup({}, path)
    db.receive(m)
    await worker.tick()
    assert.deepEqual(sent, ['threadA'])
    assert.equal(db.job(id)?.status, 'uncertain')
    db.db.close()
})
test('群提问入队只回执一次，表情失败仍引用原消息发卡片', async () => {
    const reactions: any[] = []
    const replies: any[] = []
    const client = {
        im: {
            messageReaction: {
                create: async (request: any) => {
                    reactions.push(request)
                    throw Error('mock')
                },
            },
            message: {
                reply: async (request: any) => {
                    replies.push(request)
                    return { code: 0, data: { message_id: 'card' } }
                },
            },
        },
    } as any
    const { s, worker } = setup({ send: sender(client) })
    await receiveGroup(client, s, { ...m, mid: 'blocked', user: 'ou_other' })
    await receiveGroup(client, s, m)
    await receiveGroup(client, s, m)
    assert.deepEqual(reactions, [
        { path: { message_id: m.mid }, data: { reaction_type: { emoji_type: 'GoGoGo' } } },
    ])
    await worker.tick()
    assert.equal(replies.length, 1)
    const { path, data } = replies[0]
    assert.equal(path.message_id, m.mid)
    assert.equal(data.msg_type, 'interactive')
    assert.equal(s.job(data.uuid)?.status, 'done')
    const card = JSON.parse(data.content)
    assert.equal(card.body.elements[0].text.content, b.thread)
    assert.equal(card.config.enable_forward, false)
    s.db.close()
})
test('飞书外发使用真实提及语法和幂等标识', async () => {
    const send = sender({
        im: {
            message: {
                create: async ({ data }: any) => {
                    assert.equal(data.uuid, 'key')
                    assert.match(JSON.parse(data.content).text, /user_id="ou_pm"/)
                    return { code: 0, data: { message_id: 'mid' } }
                },
            },
        },
    } as any)
    assert.equal(await send(b.chat, { id: 'key', kind: 'ask', user: 'ou_pm' } as Job, '问题'), 'mid')
})
test('MCP stdio 绑定、询问和隔离查询', async () => {
    const client = new Client({ name: 'test', version: '1' })
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['src/mcp.ts'],
        env: { HOME: mkdtempSync(join(tmpdir(), 'mcp-')) },
    })
    await client.connect(transport)
    try {
        assert.equal((await client.listTools()).tools.length, 8)
        const thread = crypto.randomUUID()
        const call = (name: string, args: object) => client.callTool({ name, arguments: { thread, ...args } })
        assert.ok(!(await call('bind_requirement', { ...b, thread })).isError)
        assert.ok(
            !(await call('ask_member', { code: b.code, question: '是否展示', role: 'product' })).isError,
        )
        const result = await call('list_pending_questions', { thread: crypto.randomUUID() })
        assert.deepEqual(result.content, [{ type: 'text', text: '[]' }])
    } finally {
        await client.close()
    }
})
test('撤销负责人后旧回复不能进入会话', async () => {
    const { s, worker } = setup()
    const id = s.ask(b.code, 'origin', 'product', '是否继续')
    await worker.tick()
    s.put({ ...b, owners: {}, revision: 'next' })
    s.receive({ ...m, user: 'ou_pm', parent: s.job(id)?.mid })
    assert.equal(s.job(id)?.status, 'cancelled')
    assert.equal(s.job(id)?.result, undefined)
})
test('需求编号优先于同名别名且不误匹配编号前缀', async () => {
    const { s, worker, sent } = setup()
    s.put({ ...b, thread: 'threadB', revision: 'b', code: 'A011' })
    s.receive({ ...m, text: 'A011 排序规则' })
    await worker.tick()
    assert.deepEqual(sent, ['threadB'])
})
test('外发异常记录为未确认，避免重复发送', async () => {
    let n = 0
    const { s, worker } = setup({
        send: async () => {
            n++
            throw Error()
        },
    })
    const id = s.ask(b.code, 'origin', 'product', '是否继续')
    await worker.tick()
    await worker.tick()
    assert.equal(n, 1)
    assert.equal(s.job(id)?.status, 'uncertain')
})
test('引用追问保留上一条公开问答上下文', async () => {
    const inputs: string[] = []
    const { s, worker } = setup({
        answer: async (_, q) => {
            inputs.push(q)
            return '待产品确认'
        },
    })
    s.receive(m)
    await worker.tick()
    s.receive({ ...m, mid: 'follow', parent: 'replyone', text: '什么时候？' })
    await worker.tick()
    assert.equal(JSON.parse(inputs[1]).上次公开回答, '待产品确认')
})
test('本人仅在同应用已启用的群免名单，仍按需求、回复链和负责人路由', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'group-owner-')), 'owner')
    const me = { ...m, user: 'ou_self' }
    new Owner(file, 'demo').bind(me.user)
    const owner = new Owner(file, 'demo')
    const { s, worker, sent } = setup()
    s.receive({ ...me, mid: 'other-app' }, new Owner(file, 'another'))
    s.receive({ ...me, mid: 'unbound', chat: 'oc_unbound' }, owner)
    s.receive({ ...me, mid: 'other-user', user: 'ou_visitor' }, owner)
    s.receive({ ...me, mid: 'invalid', user: 'invalid' }, owner)
    assert.equal(s.jobs('queued').length, 0)
    s.put({ ...b, code: 'B02', thread: 'threadB', name: '报表', aliases: [], readers: [], revision: 'b' })
    s.receive({ ...me, text: 'B02 进度' }, owner)
    await worker.tick()
    s.receive({ ...me, mid: 'follow', parent: 'replyone', text: '何时完成' }, owner)
    await worker.tick()
    assert.deepEqual(sent, ['threadB', 'threadB'])
    const id = s.ask(b.code, 'origin', 'product', '是否展示')
    await worker.tick()
    s.receive({ ...me, mid: 'not-target', parent: s.job(id)?.mid, text: '是' }, owner)
    assert.equal(s.job(id)?.status, 'waiting')
    s.put({ ...b, state: 'paused', revision: 'paused' })
    s.receive({ ...me, mid: 'paused', text: 'A01' }, owner)
    assert.equal(s.linked('paused'), undefined)
    s.receive({ ...me, mid: 'paused-name', text: '排序规则' }, owner)
    assert.equal(s.jobs('queued').length, 0)
})
test('本人不能在仅有暂停或归档绑定的群提问', () => {
    const owner = new Owner(join(mkdtempSync(join(tmpdir(), 'group-only-')), 'owner'), 'demo')
    owner.bind('ou_self')
    const { s } = setup()
    for (const state of ['paused', 'archived'] as const) {
        s.put({ ...b, state, revision: state })
        s.receive({ ...m, user: 'ou_self', mid: state }, owner)
    }
    assert.equal(s.jobs('queued').length, 0)
})

test('群聊在同一张卡片更新进度、保留最终摘要和引用，重投不重复处理', async () => {
    const { cardSender } = await import('../src/cards.ts')
    const updates: string[] = []
    const client = {
        im: {
            message: {
                reply: async ({ data }: any) => {
                    updates.push(data.content)
                    return { code: 0, data: { message_id: 'progress' } }
                },
                patch: async ({ path, data }: any) => {
                    assert.equal(path.message_id, 'progress')
                    await new Promise((resolve) => setTimeout(resolve, 5))
                    updates.push(data.content)
                    return { code: 0 }
                },
            },
        },
    } as any
    const { s, worker } = setup({
        progress: cardSender(client),
        send: sender(client),
        answer: async (_, __, report) => {
            report?.('搜索资料')
            report?.('搜索资料 · 调用工具')
            return '核实完成'
        },
    })
    s.receive(m)
    await worker.tick()
    s.receive(m)
    await worker.tick()
    assert.equal(updates.length, 3)
    assert.match(updates[0], /已接收/)
    assert.match(updates[1], /搜索资料/)
    const panel = JSON.parse(updates[2]).body.elements.find((e: any) => e.tag === 'collapsible_panel')
    assert.equal(panel.expanded, false)
    assert.match(panel.header.title.content, /工具调用 2 次/)
    assert.match(panel.elements[0].content, /搜索资料 × 1.*调用工具 × 1.*已完成/s)
    assert.match(updates[2], /核实完成/)
    assert.equal(s.linked('progress')?.status, 'done')
})
test('群聊首张进度卡片失败时仍发送答案，撤权时停止投递', async () => {
    for (const revoke of [true, false]) {
        const { s, worker, sent } = setup({
            progress: async () => {
                if (revoke) s.put({ ...b, revision: 'revoked', state: 'paused' })
                throw Error('unavailable')
            },
        })
        s.receive(m)
        await worker.tick()
        assert.equal(sent.length, revoke ? 0 : 1)
    }
})

test('群聊允许技术片段，凭据仍不能通过', async () => {
    for (const value of [
        '`loginId`',
        '`password=example`',
        'a`INFO`b',
        'pass`word`',
        '```sql\nselect 1\n```',
    ]) {
        const answer = '| 字段 | 描述 |\n|---|---|\n| ' + value + ' | 标识 |'
        const { s, worker, sent } = setup({ answer: async () => answer })
        s.receive(m)
        await worker.tick()
        if (!value.includes('pass')) assert.equal(sent[0], answer)
        else {
            assert.doesNotMatch(sent[0], /example|pass|INFO|select/)
            assert.match(sent[0], /待确认|已脱敏/)
        }
    }
})

test('群聊长回答先脱敏再分卡，引用任意一张均关联同一任务', async () => {
    const sent: any[] = []
    const record = async (r: any) => {
        sent.push(r)
        return { code: 0, data: { message_id: 'reply' + sent.length } }
    }
    const answer =
        '需求 1000000001 Token 刷新 https://example.org/doc\n' +
        '业务'.repeat(8200) +
        '\npassword=hidden\n结论保留'
    const { s, worker } = setup({
        answer: async () => answer,
        send: sender({ im: { message: { reply: record, patch: record } } } as any),
        progress: async () => 'start',
    })
    s.receive({ ...m, text: '需求 1000000001 Token 刷新' + '问题'.repeat(300) })
    await worker.tick()
    assert.ok(sent.length >= 2)
    const job = s.linked(m.mid)!
    assert.equal(job.status, 'done')
    assert.equal(job.output, answer.replace('password=hidden', '【已脱敏】'))
    assert.equal(s.linked('start')?.id, job.id)
    for (let i = 1; i < sent.length; i++) assert.equal(s.linked('reply' + (i + 1))?.id, job.id)
    assert.doesNotMatch(JSON.stringify(sent), /hidden/)
    assert.match(sent.at(-1).data.content, /结论保留/)
})

function quotedEvent(text = '', parent?: string) {
    return parseEvent(
        {
            sender: { sender_type: 'user', sender_id: { open_id: m.user } },
            message: {
                message_id: m.mid,
                chat_id: m.chat,
                chat_type: 'group',
                message_type: 'text',
                parent_id: parent,
                mentions: [{ key: '@_user_1', id: { open_id: 'bot' } }],
                content: JSON.stringify({ text: '@_user_1 ' + text }),
            },
        },
        'bot',
    )!
}

function quoteClient(get: (request: any) => Promise<any>) {
    return { im: { message: { get }, messageReaction: { create: async () => ({ code: 0 }) } } } as any
}

test('单独提及直接问候，不读取消息或投递桌面', async () => {
    const { s, worker, sent } = setup()
    await receiveGroup(
        quoteClient(async () => assert.fail()),
        s,
        quotedEvent(),
    )
    await worker.tick()
    assert.deepEqual(sent, ['我在，有什么需要帮忙的？'])
})
test('引用本人或他人普通文本，只查直接父消息，脱敏并按引用编号匹配，保留补充说明', async () => {
    for (const text of ['', '帮我解释']) {
        const { s } = setup()
        s.put({ ...b, code: 'B02', thread: 'threadB', revision: 'b', name: '报表', aliases: [] })
        const calls: string[] = []
        const client = quoteClient(async ({ path }) => {
            calls.push(path.message_id)
            return {
                code: 0,
                data: {
                    items: [
                        {
                            chat_id: m.chat,
                            message_id: 'parent',
                            msg_type: 'text',
                            sender: { sender_type: 'user', id: text ? 'ou_other' : m.user },
                            body: { content: JSON.stringify({ text: 'B02 现在几点\npassword=hidden' }) },
                        },
                    ],
                },
            }
        })
        const message = { ...quotedEvent(text, 'parent'), root: 'root' }
        await receiveGroup(client, s, { ...message, user: 'ou_other' })
        await receiveGroup(client, s, message)
        await receiveGroup(client, s, message)
        assert.deepEqual(calls, ['parent'])
        const job = s.linked(m.mid)!
        assert.equal(job.origin, 'threadB')
        assert.equal(job.quote, 'B02 现在几点\n【已脱敏】')
        assert.equal(job.text, text || '请只读回答引用的问题，不执行任何写操作。')
    }
})
test('权限不足、跨群、撤回和非文本只提示粘贴，不把补充说明单独执行', async () => {
    for (const item of [
        null,
        { chat_id: 'oc_other' },
        { deleted: true },
        { msg_type: 'image' },
        { sender: { sender_type: 'app' } },
    ]) {
        const { s, worker, sent } = setup()
        const client = quoteClient(async () =>
            item
                ? {
                      code: 0,
                      data: {
                          items: [
                              {
                                  message_id: 'p',
                                  chat_id: m.chat,
                                  msg_type: 'text',
                                  sender: { sender_type: 'user' },
                                  body: { content: '{"text":"不应读取"}' },
                                  ...item,
                              },
                          ],
                      },
                  }
                : { code: 230027 },
        )
        await receiveGroup(client, s, quotedEvent('执行', 'p'))
        await worker.tick()
        assert.equal(sent.length, 1)
        assert.match(sent[0], /粘贴/)
    }
})
test('读取期间重新绑定不会把引用投递到新会话', async () => {
    const { s } = setup()
    await receiveGroup(
        quoteClient(async () => {
            s.put({ ...b, revision: 'changed' })
            return {
                code: 0,
                data: {
                    items: [
                        {
                            chat_id: m.chat,
                            message_id: 'p',
                            msg_type: 'text',
                            sender: { sender_type: 'user' },
                            body: { content: '{"text":"问题"}' },
                        },
                    ],
                },
            }
        }),
        s,
        quotedEvent('', 'p'),
    )
    assert.equal(s.jobs('queued').length, 0)
})
test('引用机器人已有回答沿用原链，不请求群历史', async () => {
    const { s, worker } = setup()
    s.receive(m)
    await worker.tick()
    let reads = 0
    const client = quoteClient(async () => {
        reads++
        return { code: 230027 }
    })
    await receiveGroup(client, s, { ...quotedEvent('再解释一下', 'replyone'), mid: 'follow' })
    assert.equal(reads, 0)
    assert.equal(s.linked('follow')!.previous, s.linked(m.mid)!.id)
})
