import test from 'node:test'
import assert from 'node:assert/strict'
import { contactRequest, draftQuestion, resolveContact } from '../src/contact.ts'
import { parseEvent, sender } from '../src/feishu.ts'
import { Store, type Binding } from '../src/store.ts'
import { Worker } from '../src/worker.ts'
import { randomUUID } from 'node:crypto'

const b: Binding = {
    code: 'DEMO',
    chat: 'oc_test',
    thread: randomUUID(),
    name: '联调',
    project: '/tmp',
    aliases: [],
    readers: ['ou_reader'],
    owners: { 前端: 'ou_target' },
    state: 'active',
    revision: randomUUID(),
}
const people = [
    { name: '甲', id: 'ou_other' },
    { name: '甲', id: 'ou_target' },
]
const m = { user: 'ou_reader', mid: 'm', chat: b.chat, text: '帮我问一下前端，接口完成了吗？' }
test('代问只解析明确的本轮请求，重名不猜，角色限本群', () => {
    for (const text of ['问一下数据库怎么查', '@甲 昨天说了什么', '解释一下主动@甲 问问他吃了吗'])
        assert.equal(contactRequest(text), undefined)
    for (const text of ['主动@所有人 吃饭了吗', '帮我问一下前端，私聊发给我', '主动@甲 @乙 吃饭了吗'])
        assert.equal(contactRequest(text), 'invalid')
    const q = contactRequest(m.text)
    assert.ok(q && q !== 'invalid')
    assert.equal(resolveContact(q, b, people).recipient, 'ou_target')
    assert.ok(resolveContact(q, b, []).error)
    assert.match(resolveContact({ ...q, target: '甲' }, b, people).error!, /同名/)
    assert.ok(resolveContact({ ...q, target: '产品' }, b, people).error)
    for (const value of [
        '已发送',
        '{}',
        '{"question":"@所有人 在吗？"}',
        '{"question":"在吗？","target":"甲"}',
        '{"question":"在吗？忙吗？"}',
    ])
        assert.equal(draftQuestion(value), undefined)
})
test('真实提及可消除重名，发送真实 at，进度卡单独更新', async () => {
    const event = parseEvent(
        {
            sender: { sender_type: 'user', sender_id: { open_id: m.user } },
            message: {
                chat_id: b.chat,
                message_id: m.mid,
                chat_type: 'group',
                message_type: 'text',
                content: JSON.stringify({ text: '@_user_1 主动@_user_2 一下 问问他在吗' }),
                mentions: [
                    { key: '@_user_1', id: { open_id: 'ou_bot' } },
                    { key: '@_user_2', id: { open_id: 'ou_target' } },
                ],
            },
        },
        'ou_bot',
    )!
    const store = new Store(':memory:')
    store.put(b)
    store.receive(event)
    assert.equal(store.jobs('queued')[0].contact?.question, '在吗')
    const calls: any[] = [],
        titles: string[] = []
    const send = sender({
        im: {
            message: {
                create: async ({ data }: any) => {
                    calls.push(data)
                    return { code: 0, data: { message_id: 'out' } }
                },
            },
        },
    } as any)
    const w = new Worker(store, {
        members: async () => people,
        send,
        progress: async (_, __, card) => {
            titles.push(card.title ?? '')
            return 'progress'
        },
        deliver: async () => false,
    })
    w.advance = async () => '{"question":"在吗？"}'
    await w.tick()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].receive_id, b.chat)
    assert.match(JSON.parse(calls[0].content).text, /^<at user_id="ou_target">群成员<\/at> 在吗？/)
    assert.equal(titles.at(-1), '已发起提问')
    assert.equal(store.jobs('waiting')[0].mid, 'out')
})
test('无权限、引用及成员变动不会向成员发送提问', async () => {
    const store = new Store(':memory:')
    store.put(b)
    store.receive({ ...m, user: 'ou_other', mid: 'other' })
    assert.equal(store.jobs('queued').length, 0)
    store.receive({ ...m, text: '', quote: m.text, mid: 'quote' })
    assert.equal(store.jobs('queued')[0].contact, undefined)
    let checks = 0
    const kinds: string[] = []
    const w = new Worker(store, {
        members: async () => (checks++ ? [] : people),
        send: async (_, j) => {
            kinds.push(j.kind)
            return 'out' + j.mid
        },
        deliver: async () => false,
    })
    w.advance = async () => '{"question":"在吗？"}'
    await w.tick()
    store.receive(m)
    await w.tick()
    assert.equal(checks, 2)
    assert.deepEqual(kinds, ['reply', 'reply'])
})

test('代问发送结果未知，重启和相同请求均不重复提醒', async () => {
    const store = new Store(':memory:')
    store.put(b)
    let calls = 0
    function build() {
        const w = new Worker(store, {
            members: async () => people,
            deliver: async () => false,
            send: async (_, job) => {
                if (job.kind !== 'ask') return 'notice'
                calls++
                throw Error('unknown')
            },
        })
        w.advance = async () => '{"question":"接口完成了吗？"}'
        return w
    }
    store.receive(m)
    await build().tick()
    assert.equal(store.jobs('uncertain').length, 1)
    store.receive({ ...m, mid: 'retry' })
    await build().tick()
    assert.equal(calls, 1)
    assert.match(store.jobs('done')[0].output!, /未重复发送/)
})

test('代问答复不授权操作，桌面离线或绑定暂停仍保留结果', async () => {
    for (const pause of [true, false]) {
        const store = new Store(':memory:')
        store.put(b)
        const id = randomUUID()
        store.save({
            id,
            code: b.code,
            revision: b.revision,
            origin: b.thread,
            kind: 'ask',
            status: 'waiting',
            user: 'ou_target',
            mid: 'question',
            contact: { target: '前端', question: '接口好吗' },
            text: '接口好吗？',
            created: Date.now(),
        })
        store.link('question', id)
        const text = '帮我问一下前端，接口好吗？'
        store.receive({ ...m, user: 'ou_target', parent: 'question', text })
        const follow = store.linked(m.mid)!
        assert.equal(follow.kind, 'reply')
        assert.equal(follow.contact, undefined)
        assert.equal(follow.followUp?.askId, id)
        if (pause) store.put({ ...b, revision: randomUUID(), state: 'paused' })
        const sent: string[] = []
        const w = new Worker(store, {
            deliver: async () => true,
            send: async (_, j) => {
                sent.push(j.kind)
                return 'out'
            },
        })
        w.desktop = { ...w.desktop, catalog: async () => ({ projects: [], threads: [] }) }
        await w.tick()
        assert.equal(store.job(id)?.result, text)
        assert.equal(store.job(id)?.status, 'available')
        assert.deepEqual(sent, pause ? [] : ['reply'])
        if (pause) assert.equal(store.job(follow.id)?.status, 'cancelled')
        else assert.equal(store.job(follow.id)?.undelivered, true)
    }
})
