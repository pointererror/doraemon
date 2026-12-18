import test from 'node:test'
import assert from 'node:assert/strict'
import { cardSender, renderCard, renderPages, type Feedback } from '../src/cards.ts'
import { PrivateChat } from '../src/private-chat.ts'
import { Store } from '../src/store.ts'

test('卡片共享更新，显示 Markdown、模式和耗时', () => {
    const card = JSON.parse(renderCard({ state: 'done', text: '**回答**', mode: '独立聊天', elapsed: 8300 }))
    assert.equal(card.config.update_multi, true)
    assert.equal(card.header.template, 'green')
    assert.equal(card.body.elements[0].content, '**回答**')
    assert.match(JSON.stringify(card), /独立聊天 · 耗时 8.3 秒/)
})
test('消息到达立即反馈，第二条排队，按序更新原卡片并处理失败', async () => {
    const first = Promise.withResolvers<string>()
    const events: { mid: string; feedback: Feedback; card?: string }[] = []
    let calls = 0
    const chat = new PrivateChat(new Store(':memory:'), {
        independent: async () => {
            if (++calls === 1) return first.promise
            throw Error('model')
        },
        requirement: async () => {
            throw Error()
        },
        reply: async (mid, _, feedback, card) => {
            events.push({ mid, feedback, card })
            return 'card-' + mid
        },
    })
    const send = (mid: string, text: string) => chat.receive({ user: 'ou_test', chat: 'oc_test', mid, text })
    await send('pair', '配对 ' + chat.pairingCode)
    const a = send('a', '问题一')
    const b = send('b', '问题二')
    send('b', '问题二')
    assert.deepEqual(
        events.map((e) => e.feedback.state),
        ['notice', 'thinking', 'queued'],
    )
    first.resolve('示例\n```js\n1+1\n```')
    await Promise.all([a, b])
    assert.deepEqual(
        events.slice(3).map((e) => [e.card, e.feedback.state]),
        [
            ['card-a', 'done'],
            ['card-b', 'thinking'],
            ['card-b', 'failed'],
        ],
    )
    assert.match(events.at(-1)!.feedback.text, /重试/)
})
test('只更新机器人卡片，最终更新失败才回退到原消息文本回复', async () => {
    const requests: any[] = []
    const send = cardSender({
        im: {
            message: {
                reply: async (p: any) => {
                    requests.push(p)
                    return { code: 0, data: { message_id: 'card' } }
                },
                patch: async (p: any) => {
                    requests.push(p)
                    return { code: 1 }
                },
            },
        },
    } as any)
    const card = await send('original', 'unique', { state: 'queued', text: '排队' })
    await send('original', 'unique', { state: 'thinking', text: '生成中' }, card)
    await send('original', 'unique', { state: 'done', text: '答案' }, card)
    assert.deepEqual(
        requests.map((p) => p.path.message_id),
        ['original', 'card', 'card', 'original'],
    )
    assert.equal(requests[0].data.msg_type, 'interactive')
    assert.equal(requests[3].data.msg_type, 'text')
    assert.notEqual(requests[0].data.uuid, requests[3].data.uuid)
    assert.equal(JSON.parse(requests[3].data.content).text, '答案')
})

test('标题与操作按行配对，分页按钮并排，预览按纯文本展示', () => {
    const card = JSON.parse(
        renderCard({
            state: 'notice',
            title: '会话',
            text: '列表',
            buttons: [
                { row: '1. 示例', key: 'first', label: '打开', primary: true },
                { key: 'prev', label: '上一页' },
                { key: 'next', label: '下一页' },
            ],
        }),
    )
    const [row, divider, actions] = card.body.elements
    assert.equal(row.columns[0].elements[0].text.content, '1. 示例')
    assert.equal(row.columns[1].elements[0].behaviors[0].value.navigation, 'first')
    assert.equal(divider.tag, 'hr')
    assert.equal(actions.columns.length, 2)
    const preview = JSON.parse(renderCard({ state: 'notice', text: '预览', preview: true }))
    assert.equal(preview.body.elements[0].text.tag, 'plain_text')
})

test('未授权会话不渲染入口，历史正文只作为纯文本', () => {
    const locked = renderCard({
        state: 'notice',
        text: '列表',
        buttons: [{ row: '示例', key: 'denied', locked: true, label: '权限' }],
    })
    assert.match(locked, /未授权/)
    assert.doesNotMatch(locked, /denied/)
    const card = JSON.parse(
        renderCard({
            state: 'notice',
            tone: 'green',
            text: '原文',
            dialogue: { question: '**内容**', answer: '内容' },
        }),
    )
    assert.equal(card.header.template, 'green')
    assert.equal(card.body.elements.find((el: any) => el.text?.content === '**内容**').text.tag, 'plain_text')
})

test('未调用工具的群聊回答也展示实际处理阶段', () => {
    const result = renderCard({ state: 'done', text: '2', activity: '读取会话 → 生成回答' })
    const elements = JSON.parse(result).body.elements
    assert.deepEqual(
        elements.map((el: any) => el.tag),
        ['markdown', 'collapsible_panel'],
    )
    const panel = elements.find((el: any) => el.tag === 'collapsible_panel')
    assert.equal(panel.expanded, false)
    assert.match(panel.header.title.content, /查看过程/)
    assert.match(panel.elements[0].content, /接收飞书消息.*会话已接收.*生成回答.*已完成/s)
    assert.doesNotMatch(result, /处理过程  ·|→/)
    assert.doesNotMatch(result, /调用工具/)
})

test('本人私聊、历史和群聊均使用原生表格，不在 150 字处截断单元格', async () => {
    const { preview } = await import('../src/history.ts')
    const { sender } = await import('../src/feishu.ts')
    const answer = [
        '**示例数据对比**',
        '',
        '| 对比项 | 方案 A | 方案 B |',
        '|---|---|---|',
        '| 回调标识 | `loginId` | `identification` |',
        '| 进入页面 | `updateEnterTime()` | `updateEnterTime()` |',
        '| 最后一行 | A | B |',
        '',
        '后续说明',
    ].join('\n')
    const page = preview({
        id: 'test',
        status: 'completed',
        items: [
            { type: 'userMessage', content: [{ type: 'text', text: '查看对比' }] },
            { type: 'agentMessage', phase: 'final_answer', text: answer },
        ],
    })
    assert.match(page.dialogue.answer, /最后一行/)
    assert.match(page.dialogue.answer, /后续说明/)
    let group = ''
    const send = sender({
        im: {
            message: {
                reply: async ({ data }: any) => {
                    group = data.content
                    return { code: 0, data: { message_id: 'reply' } }
                },
            },
        },
    } as any)
    await send('test', { id: 'one', kind: 'reply', mid: 'source', created: Date.now() } as any, answer)
    for (const raw of [
        group,
        renderCard({ state: 'done', plain: true, text: answer }),
        renderCard({ state: 'notice', text: page.text, dialogue: page.dialogue }),
    ]) {
        const elements = JSON.parse(raw).body.elements
        const table = elements.find((e: any) => e.tag === 'table')
        assert.deepEqual(
            table.columns.map((c: any) => c.display_name),
            ['对比项', '方案 A', '方案 B'],
        )
        assert.equal(table.rows[0].c1, 'loginId')
        assert.equal(table.rows[2].c2, 'B')
        assert.ok(elements.some((e: any) => e.tag === 'markdown' && e.content.includes('**示例数据对比**')))
    }
})
test('代码围栏内不解析表格，飞书标签及外部图片不作为交互指令', () => {
    const text = [
        '# 示例',
        '',
        '- 内容',
        '',
        '```text',
        '| A | B |',
        '|---|---|',
        '| 1 | 2 |',
        '```',
        '',
        '<at id=all></at> ![img](https://example.org)',
    ].join('\n')
    const elements = JSON.parse(renderCard({ state: 'done', plain: true, text })).body.elements
    assert.equal(elements[0].tag, 'markdown')
    assert.match(elements[0].content, /\*\*示例\*\*/)
    assert.match(elements[0].content, /```text/)
    assert.equal(elements[1].text.tag, 'plain_text')
    assert.equal(
        elements.some((e: any) => e.tag === 'table'),
        false,
    )
})

test('超长历史分卡按序完整回传，末卡保留操作，首卡仅更新一次', async () => {
    const sent: any[] = []
    const record = async (r: any) => {
        sent.push(r)
        return { code: 0, data: { message_id: 'c' + sent.length } }
    }
    const send = cardSender({ im: { message: { patch: record, reply: record } } } as any)
    const question = '问题'.repeat(4700)
    const answer = '回答😀'.repeat(6100) + '全文结束'
    const mid = await send(
        'original',
        'task',
        {
            state: 'notice',
            preview: true,
            text: '',
            dialogue: { question, answer },
            buttons: [{ key: 'next', label: '更早一轮' }],
        },
        'progress',
    )
    assert.ok(sent.length > 2)
    assert.equal(sent[0].path.message_id, 'progress')
    assert.ok(sent.slice(1).every((r) => r.path.message_id === 'original'))
    assert.equal(mid, 'c' + sent.length)
    assert.equal(new Set(sent.map((r) => r.data.uuid)).size, sent.length)
    assert.ok(sent.every((r) => Buffer.byteLength(r.data.content) < 30000))
    const parts = sent.flatMap((r) => JSON.parse(r.data.content).body.elements).filter((e) => e.tag === 'div')
    assert.equal(parts.map((e) => e.text.content).join(''), question + answer)
    assert.match(sent.at(-1).data.content, /更早一轮/)
})

test('大表格分卡后保留表头和每一行，单页明确失败只补该页', async () => {
    const rows = Array.from({ length: 80 }, (_, i) => '|第' + i + '条|' + '说明'.repeat(90) + '|')
    const text = ['|编号|内容|', '|---|---|', ...rows].join('\n')
    const ids: string[] = []
    const fallback: string[] = []
    let pages = 0
    const send = cardSender({
        im: {
            message: {
                reply: async ({ data }: any) => {
                    if (data.msg_type === 'text') fallback.push(JSON.parse(data.content).text)
                    else {
                        pages++
                        const card = JSON.parse(data.content)
                        assert.ok(Buffer.byteLength(data.content) < 30000)
                        for (const table of card.body.elements) {
                            assert.equal(table.columns[0].display_name, '编号')
                            ids.push(...table.rows.map((r: any) => r.c0))
                        }
                        if (pages === 2) return { code: 100 }
                    }
                    return { code: 0, data: { message_id: 'card' + pages } }
                },
            },
        },
    } as any)
    await send('original', 'table', { state: 'done', plain: true, text })
    assert.ok(pages > 1)
    assert.deepEqual(
        ids,
        rows.map((r) => r.split('|')[1]),
    )
    assert.match(fallback.join(''), /编号/)
    assert.doesNotMatch(fallback.join(''), /第0条/)
})

test('状态卡片按真实阶段切换颜色和标题，导航标题不受影响', () => {
    for (const [phase, color, title] of [
        ['received', 'wathet', '已接收'],
        ['working', 'blue', '正在处理'],
        ['tool', 'blue', '调用工具'],
        ['execute', 'blue', '执行任务'],
        ['search', 'blue', '搜索资料'],
        ['approval', 'orange', '等待审批'],
        ['input', 'orange', '补充信息'],
    ] as const) {
        const card = JSON.parse(
            renderCard({ state: 'thinking', phase, title: '群聊问答', text: '说明', elapsed: 15300 }),
        )
        assert.equal(card.header.template, color)
        assert.ok(card.header.title.content.includes(title))
        assert.match(JSON.stringify(card.body), /已耗时 15.3 秒/)
        assert.doesNotMatch(JSON.stringify(card.body), /已完成/)
    }
    const done = JSON.parse(
        renderCard({
            state: 'done',
            title: '答复完成',
            text: '答复',
            activity: '执行命令 × 2 · 调用工具',
        }),
    )
    assert.equal(done.header.template, 'green')
    assert.match(JSON.stringify(done), /工具调用 3 次/)
    assert.equal(
        JSON.parse(renderCard({ state: 'failed', title: '回答中断', text: '中断' })).header.template,
        'red',
    )
    assert.equal(
        JSON.parse(renderCard({ state: 'notice', title: '最近会话', text: '列表' })).header.title.content,
        'Doraemon · 最近会话',
    )
})
test('私聊长任务定期刷新，慢更新完成后才结束计时', async (t) => {
    const { tracker, refreshMs } = await import('../src/activity.ts')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 })
    const gate = Promise.withResolvers<void>()
    const events: string[] = []
    const track = tracker(async (_, phase) => {
        events.push(phase)
        await gate.promise
    })
    t.mock.timers.tick(2000)
    await Promise.resolve()
    t.mock.timers.tick(refreshMs)
    const finish = track.finish().then(() => events.push('done'))
    assert.deepEqual(events, ['loading'])
    gate.resolve()
    await finish
    t.mock.timers.tick(refreshMs * 2)
    await Promise.resolve()
    assert.deepEqual(events, ['loading', 'loading', 'done'])
})

test('接收、排队、审批和失败只标亮相应节点，不虚报完成', () => {
    const cases: [Feedback['state'], Feedback['phase'], string[]][] = [
        ['thinking', 'received', ['blue', 'grey', 'grey', 'grey']],
        ['queued', undefined, ['green', 'blue', 'grey', 'grey']],
        ['thinking', 'loading', ['green', 'blue', 'grey', 'grey']],
        ['thinking', 'execute', ['green', 'green', 'blue', 'grey']],
        ['thinking', 'approval', ['green', 'green', 'orange', 'grey']],
        ['thinking', 'input', ['green', 'green', 'orange', 'grey']],
        ['failed', 'loading', ['green', 'red', 'grey', 'grey']],
        ['failed', 'working', ['green', 'green', 'red', 'grey']],
    ]
    for (const [state, phase, colors] of cases) {
        const raw = renderCard({ state, phase, text: '提示', activity: '执行命令 × 2 · 不可展示的原文' })
        const bar = JSON.parse(raw).body.elements[0]
        assert.equal(bar.tag, 'markdown')
        assert.doesNotMatch(bar.content, /\n|━/)
        assert.deepEqual(
            Array.from(String(bar.content).matchAll(/color='(\w+)'/g), (m) => m[1]),
            colors,
        )
        assert.match(raw, /执行命令 × 2/)
        assert.doesNotMatch(raw, /不可展示的原文|collapsible_panel|已完成/)
    }
})

test('私聊长回答的折叠过程只出现一次，保留导航操作和模式', () => {
    const pages = renderPages({
        state: 'done',
        mode: 'Codex · 原会话',
        plain: true,
        elapsed: 12345,
        text: '第一段。'.repeat(3000),
        activity: '搜索资料 × 2 · 执行命令 × 3',
        buttons: [{ label: '查看会话', key: 'open:test' }],
    })
    assert.ok(pages.length > 1)
    assert.ok(pages.every((page) => Buffer.byteLength(page) <= 24000))
    assert.equal(pages.filter((page) => page.includes('collapsible_panel')).length, 1)
    const elements = JSON.parse(pages.at(-1)!).body.elements
    const index = elements.findIndex((e: any) => e.tag === 'collapsible_panel')
    assert.equal(elements[index].expanded, false)
    assert.match(JSON.stringify(elements[index].elements), /Codex · 原会话/)
    assert.doesNotMatch(pages.join(''), /━|<font color='green'>✓ 接收/)
    assert.match(elements[index].header.title.content, /12.3 秒.*工具调用 5 次.*查看过程/)
    assert.match(pages.at(-1)!, /查看会话/)
    assert.doesNotMatch(
        renderCard({ state: 'done', title: '已收到答复', text: '收到' }),
        /collapsible_panel|column_set/,
    )
})

test('私聊和群聊短回答只展示正文和折叠摘要，处理中保留两行', () => {
    for (const mode of [undefined, '独立聊天', 'Codex · 原会话']) {
        const elements = (feedback: Feedback) =>
            JSON.parse(renderCard({ ...feedback, mode, elapsed: 17700 })).body.elements
        const done = elements({ state: 'done', plain: true, text: '你好啊！👋', activity: '' })
        assert.equal(done.length, 2)
        assert.equal(done[1].tag, 'collapsible_panel')
        assert.equal(done[1].expanded, false)
        assert.match(done[1].header.title.content, /17.7 秒.*查看过程/)
        assert.doesNotMatch(done[1].header.title.content, /工具调用/)
        const pending = elements({
            state: 'thinking',
            phase: 'search',
            text: '处理中',
            activity: '搜索资料 × 2',
        })
        assert.equal(pending.length, 2)
        assert.match(pending[0].content, /✓ 接收.*✓ 连接.*● 思考中.*○ 完成/)
        assert.match(pending[1].text.content, /搜索资料 × 2.*17.7 秒/)
        const approval = elements({
            state: 'thinking',
            phase: 'approval',
            text: '请在电脑上处理',
            activity: '执行命令',
        })
        assert.match(JSON.stringify(approval), /请在电脑上处理/)
    }
})
