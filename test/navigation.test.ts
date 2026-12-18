import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { label } from '../src/catalog.ts'
import { Navigation } from '../src/navigation.ts'
import { Desktop } from '../src/desktop.ts'
import { Owner } from '../src/owner.ts'
import { PrivateChat } from '../src/private-chat.ts'
import { Store } from '../src/store.ts'
import { renderCard, type Feedback } from '../src/cards.ts'

const projects = Array.from({ length: 7 }, (_, i) => ({
    name: 'project' + i,
    id: 'p' + i,
    roots: [{ path: '/private/example' + i }],
}))
const thread = {
    id: 't1',
    name: '示例',
    projectId: 'p0',
    updatedAt: 1700000000,
    cwd: projects[0].roots[0].path,
}
const offline = () =>
    new Desktop(async () => {
        throw Error('no socket')
    })
const ownerPath = () => join(mkdtempSync(join(tmpdir(), 'owner-')), 'identity')
test('账号固定到应用，重启后不可抢占，不保存原始身份', () => {
    const path = ownerPath()
    new Owner(path, 'a').bind('ou_demo')
    const again = new Owner(path, 'a')
    assert.ok(again.matches('ou_demo'))
    assert.ok(!again.matches('ou_other'))
    assert.ok(!new Owner(path, 'b').matches('ou_demo'))
    assert.throws(() => again.bind('ou_other'))
    assert.ok(!readFileSync(path, 'utf8').includes('ou_demo'))
})
test('分页、过期选择、脱敏标题、断开时不发送任务', async () => {
    const nav = new Navigation(async () => ({
        projects,
        threads: [thread, { ...thread, id: 't2', name: '排查 token=example-value 过期' }],
    }))
    nav.desktop = offline()
    const first = await nav.command('项目')
    assert.match(first!.text, /1\/2/)
    const key = first!.buttons![0].key
    assert.equal(nav.action(key), '选择 1')
    assert.match((await nav.command('下一页'))!.text, /project5/)
    assert.equal(nav.action(key), undefined)
    await nav.command('上一页')
    const menu = await nav.command('选择 1')
    assert.match(menu!.text, /排查 token=【已脱敏】 过期/)
    assert.doesNotMatch(renderCard(menu!), /private|example-value/)
    assert.match((await nav.command('选择 1'))!.text, /未连接/)
    assert.match((await nav.task('改代码')).text, /未发送/)
    assert.equal((await nav.command('新建会话'))!.state, 'failed')
})
test('只允许本人在最新私聊卡片操作，离线不调用副本或独立会话', async () => {
    const nav = new Navigation(async () => ({ projects, threads: [thread] }))
    nav.desktop = offline()
    const responses: Feedback[] = []
    let calls = 0
    const model = async () => {
        calls++
        return '独立'
    }
    const owner = new Owner(ownerPath(), 'a')
    owner.bind('ou_demo')
    const c = new PrivateChat(new Store(':memory:'), {
        navigation: nav,
        owner,
        independent: model,
        requirement: model,
        reply: async (_, __, x) => {
            responses.push(x)
            return 'card'
        },
    })
    const send = (text: string, user = 'ou_demo') =>
        c.receive({ mid: crypto.randomUUID(), user, chat: 'chat', text })
    await send('项目', 'ou_other')
    assert.equal(responses.length, 0)
    await send('项目')
    const e = {
        operator: { open_id: 'ou_demo' },
        context: { open_message_id: 'card', open_chat_id: 'chat' },
        action: { value: { navigation: responses.at(-1)!.buttons![0].key } },
    }
    assert.equal(c.click({ ...e, operator: { open_id: 'ou_other' } }), false)
    assert.equal(c.click(e), true)
    await new Promise((r) => setImmediate(r))
    assert.equal(c.click(e), false)
    await send('选择 1')
    await send('继续')
    assert.equal(calls, 0)
    assert.match(responses.at(-1)!.text, /未发送/)
    await send('独立聊天')
    await send('你好')
    assert.equal(calls, 1)
})
test('共享服务只向空闲且匹配的会话提交一次，按轮次取回结果', async () => {
    const calls: string[] = []
    let status = 'active'
    const d = new Desktop(async (fn) =>
        fn(async (method, args: any) => {
            calls.push(method)
            if (method === 'thread/read') return { thread: { ...thread, status: { type: status } } }
            if (method === 'turn/start') {
                assert.equal(args.threadId, thread.id)
                return { turn: { id: 'ours' } }
            }
            return {
                data: [
                    { id: 'other', status: 'completed', items: [] },
                    { id: 'ours', status: 'completed', items: [{ type: 'agentMessage', text: '已完成' }] },
                ],
            }
        }),
    )
    assert.equal((await d.send(thread, '继续')).state, 'failed')
    status = 'idle'
    assert.equal((await d.send(thread, '继续')).text, '已完成')
    assert.equal(calls.filter((x) => x === 'turn/start').length, 1)
})

test('预览只显示单轮用户文本和最终回答，敏感输入、工具和处理过程不可见', async () => {
    const { preview } = await import('../src/history.ts')
    const turn = {
        id: 'test',
        status: 'completed',
        items: [
            { type: 'userMessage', content: [{ type: 'text', text: '例'.repeat(160) + 'password=example' }] },
            { type: 'functionCallOutput', text: '工具输出' },
            { type: 'agentMessage', phase: 'commentary', text: '中间内容' },
            { type: 'agentMessage', phase: 'final_answer', text: '敏感 token=example' },
        ],
    }
    const card = preview(turn)
    assert.doesNotMatch(card.text, /例|工具输出|中间内容|敏感|token/)
    assert.match(preview({ ...turn, status: 'inProgress' }).text, /处理中/)
})

test('本人会话列表和搜索保留完整标题、路径、标点和业务关键词', async () => {
    const name = '[需求] 示例用户联系负责人 #42 · ' + '排序'.repeat(20) + ' /token 刷新'
    const nav = new Navigation(async () => ({ projects, threads: [{ ...thread, name }] }))
    const page = await nav.command('搜索 刷新')
    assert.ok(page?.text.includes(name))
    assert.ok(renderCard(page!).includes(' /token 刷新'))
    assert.equal(label(null), '未命名')
    assert.equal(label('  '), '未命名')
    assert.equal(label('登录 token 过期处理'), '登录 token 过期处理')
    assert.equal(label('检查 password="example value" 配置'), '检查 password=【已脱敏】 配置')
})
