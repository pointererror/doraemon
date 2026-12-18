import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store.ts'
import { PrivateChat, privateText } from '../src/private-chat.ts'
const user = 'ou_self'
function setup() {
    const db = new Store(':memory:')
    const replies: string[] = []
    const inputs: string[] = []
    const b = {
        code: 'DEMO',
        name: '样例',
        aliases: [],
        chat: 'oc_group',
        thread: 'test',
        project: '/tmp',
        state: 'active' as const,
        revision: 'one',
        owners: {},
        readers: [user],
    }
    const chat = new PrivateChat(db, {
        independent: async (q) => {
            inputs.push(q)
            return '独立回答'
        },
        requirement: async (t, q) => {
            assert.equal(t, b.thread)
            inputs.push(q)
            return '需求回答'
        },
        reply: async (_, __, feedback) => {
            if (!['queued', 'thinking'].includes(feedback.state)) replies.push(feedback.text)
            return 'card'
        },
    })
    const send = (text: string, who = user, mid: string = crypto.randomUUID()) =>
        chat.receive({ mid, user: who, chat: 'oc_private', text })
    const pair = '配对 ' + chat.pairingCode
    return { db, b, send, pair, replies, inputs }
}
test('仅接收连接之后的个人文本', () => {
    const event = {
        sender: { sender_type: 'user', sender_id: { open_id: user } },
        message: {
            chat_type: 'p2p',
            create_time: '100',
            message_id: 'one',
            chat_id: 'oc_private',
            message_type: 'text',
            content: '{"text":"你好"}',
        },
    }
    assert.equal(privateText(event, 100)?.text, '你好')
    assert.equal(privateText(event, 101), undefined)
    event.message.chat_type = 'group'
    assert.equal(privateText(event, 100), undefined)
})
test('错误配对、配对码重用和他人信息无响应，连续提问按顺序处理并去重', async () => {
    const { send, pair, replies, inputs } = setup()
    await send('配对 wrong')
    await send('hello')
    assert.equal(replies.length, 0)
    await send(pair)
    await send(pair, 'ou_other')
    await send('hello', 'ou_other')
    await Promise.all([send('第一问', user, 'unique'), send('第一问', user, 'unique'), send('继续')])
    assert.equal(replies.length, 3)
    assert.equal(inputs.length, 2)
    assert.match(inputs[1], /第一问/)
    assert.ok(!inputs[1].includes(pair))
})
test('切换需求验证权限，跨模式不传递对话，权限变化立即停止回答', async () => {
    const { db, b, send, pair, replies, inputs } = setup()
    await send(pair)
    db.put({ ...b, readers: [] })
    await send('切换需求 DEMO')
    assert.match(replies.at(-1)!, /未授权/)
    await send('独立问题')
    db.put({ ...b, revision: 'two' })
    await send('切换需求 DEMO')
    await send('进度')
    assert.equal(replies.at(-1), '需求回答')
    assert.ok(!inputs.at(-1)!.includes('独立问题'))
    db.put({ ...b, revision: 'three', readers: [] })
    await send('继续')
    assert.match(replies.at(-1)!, /授权已变化/)
    await send('独立聊天')
    await send('你好')
    assert.equal(replies.at(-1), '独立回答')
    assert.ok(!inputs.at(-1)!.includes('进度'))
})
