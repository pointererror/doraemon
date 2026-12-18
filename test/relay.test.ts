import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Relay, RelayQueue } from '../src/relay.ts'
import { Store } from '../src/store.ts'
import { PrivateChat } from '../src/private-chat.ts'
import { Navigation } from '../src/navigation.ts'
import type { Feedback } from '../src/cards.ts'

const t = { id: crypto.randomUUID(), name: '联调', projectId: null, updatedAt: 1, cwd: '/tmp' }
const receipt = { mid: 'original', card: 'card', id: 'test' }
function setup() {
    const path = join(mkdtempSync(join(tmpdir(), 'relay-')), 'queue.sqlite')
    const q = new RelayQueue(path, true)
    const replies: Feedback[] = []
    const reply = async (mid: string, id: string, f: Feedback, card?: string) => {
        replies.push(f)
        return card ?? 'card'
    }
    let turns: any[] = []
    const relay = new Relay(q, t.id, Date.now() + 300000, reply, async () => turns)
    return { q, relay, path, replies, reply, turns }
}
function result(id: string, prompt: string, answer: string) {
    return {
        id,
        status: 'completed',
        items: [
            {
                type: 'functionCallOutput',
                namespace: 'codex_app',
                name: 'send_message_to_thread',
                output: JSON.stringify({ text: prompt }),
            },
            { type: 'agentMessage', phase: 'final_answer', text: answer },
        ],
    }
}
test('配对私聊选择原会话，单次领取，重启后按轮次和原文回传，避免串答', async () => {
    const { q, relay, path, replies, reply, turns } = setup()
    const nav = new Navigation(async () => ({ projects: [], threads: [t] }))
    nav.relay = relay
    const no = async () => {
        throw Error('禁止替代回答')
    }
    const chat = new PrivateChat(new Store(':memory:'), {
        navigation: nav,
        reply,
        independent: no,
        requirement: no,
    })
    const send = (text: string, user = 'ou_owner', mid: string = crypto.randomUUID()) =>
        chat.receive({ mid, user, chat: 'oc_test', text })
    await send('配对 ' + chat.pairingCode)
    await send('最近会话')
    await send('选择 1')
    await send('问题', 'ou_wrong')
    assert.equal(q.peek(t.id), undefined)
    await send('问题', 'ou_owner', 'original')
    await send('问题', 'ou_owner', 'original')
    assert.equal(replies.at(-1)?.state, 'queued')
    const job = q.rows()[0].job
    assert.equal(q.claim(job, 'wrong'), undefined)
    const entry = q.claim(job, t.id)!
    const second = new RelayQueue(path)
    assert.equal(second.claim(job, t.id), undefined)
    assert.ok(second.report(job, t.id, 'sent', 'right'))
    turns.push(result('other', String(entry.prompt), '别人的答案'), result('right', '别的问题', '错配'))
    await relay.tick()
    assert.equal(replies.at(-1)?.state, 'queued')
    turns[1] = result('right', String(entry.prompt), '原会话的回答')
    await Promise.all([relay.tick(), relay.tick()])
    assert.equal(replies.at(-1)?.text, '原会话的回答')
    assert.equal(replies.filter((x) => x.state === 'done').length, 1)
    assert.equal(q.rows().length, 0)
})
test('取消、过期、非指定会话与敏感消息均不能被领取', async () => {
    const { q, relay } = setup()
    assert.equal(relay.enqueue({ ...t, id: 'other' }, '测试', receipt).state, 'failed')
    assert.equal(relay.enqueue(t, 'password', receipt).state, 'failed')
    assert.equal(relay.enqueue(t, '测试', receipt).state, 'queued')
    const job = q.rows()[0].job
    assert.ok(relay.cancel())
    assert.equal(q.claim(job, t.id), undefined)
    await relay.tick()
    relay.deadline = Date.now() - 1
    assert.equal(relay.enqueue(t, '过期', receipt).state, 'failed')
})
test('回执丢失时仅接受包含唯一编号的结果，敏感输出不回传', async () => {
    const { q, relay, replies, turns } = setup()
    relay.enqueue(t, '测试', receipt)
    const row = q.rows()[0]
    q.claim(row.job, t.id)
    turns.push(result('old', '测试', '不应被取出'))
    await relay.tick()
    assert.equal(replies.length, 0)
    turns.unshift(result('new', row.prompt, 'password example'))
    await relay.tick()
    assert.match(replies[0].text, /电脑上查看/)
    assert.equal(q.peek(t.id), undefined)
})
test('审批明确拒绝时及时提示且不重发', () => {
    const { relay, q, replies } = setup()
    relay.enqueue(t, '测试', receipt)
    const row = q.rows()[0]
    q.claim(row.job, t.id)
    assert.ok(q.report(row.job, t.id, 'denied'))
    assert.equal(q.claim(row.job, t.id), undefined)
    return relay.tick().then(() => assert.match(replies[0].text, /审批拒绝/))
})
