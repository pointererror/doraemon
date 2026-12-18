import type { Phase } from './activity.ts'
import { answerElements } from './markdown.ts'
import type { Client } from '@larksuiteoapi/node-sdk'

const styles = {
    queued: ['yellow', '排队中'],
    thinking: ['blue', '正在思考'],
    done: ['green', '回答完成'],
    notice: ['green', '操作完成'],
    failed: ['red', '处理失败'],
} as const

type Button = {
    newRow?: boolean
    locked?: boolean
    label: string
    key: string
    row?: string
    primary?: boolean
}
export type Feedback = {
    buttons?: Button[]
    title?: string
    preview?: boolean
    plain?: boolean
    dialogue?: { question: string; answer: string }
    tone?: string
    subtitle?: string
    phase?: Phase
    activity?: string
    hint?: string
    state: keyof typeof styles
    text: string
    mode?: string
    elapsed?: number
}
export type CardPort = (
    mid: string,
    id: string,
    feedback: Feedback,
    cardId?: string,
) => Promise<string | undefined>

function button(b: Button) {
    return {
        tag: 'button',
        text: { tag: 'plain_text', content: b.label },
        type: b.primary ? 'primary' : 'default',
        width: 'fill',
        behaviors: [{ type: 'callback', value: { navigation: b.key } }],
    }
}
function columns(elements: object[], row = false) {
    return {
        tag: 'column_set',
        flex_mode: 'none',
        columns: elements.map((element, i) => ({
            tag: 'column',
            width: 'weighted',
            weight: row && i === 0 ? 3 : 1,
            vertical_align: 'center',
            elements: [element],
        })),
    }
}
function controls(buttons: Button[]) {
    const result: object[] = []
    const actions = buttons.filter((b) => !b.row)
    for (const b of buttons)
        if (b.row)
            result.push(
                columns(
                    [
                        { tag: 'div', text: { tag: 'plain_text', content: b.row } },
                        b.locked ? { tag: 'div', text: { tag: 'plain_text', content: '未授权' } } : button(b),
                    ],
                    true,
                ),
            )
    if (result.length && actions.length) result.push({ tag: 'hr' })
    let row: object[] = []
    for (const action of actions) {
        if (row.length === 3 || (action.newRow && row.length)) {
            result.push(columns(row))
            row = []
        }
        row.push(button(action))
    }
    if (row.length) result.push(columns(row))
    return result
}

const stages = {
    received: ['wathet', '📩', '已接收'],
    loading: ['blue', '📂', '正在加载会话'],
    working: ['blue', '💭', '正在处理'],
    search: ['blue', '🔍', '正在搜索资料'],
    tool: ['blue', '🧰', '正在调用工具'],
    execute: ['blue', '⚙️', '正在执行任务'],
    approval: ['orange', '🔔', '等待审批'],
    input: ['orange', '🔔', '等待补充信息'],
} as const

function header(f: Feedback) {
    const [template, title] = styles[f.state]
    if (f.state === 'notice')
        return { color: f.tone ?? (f.title ? 'blue' : template), label: 'Doraemon · ' + (f.title ?? title) }
    const [color, icon, status] =
        f.state === 'thinking'
            ? stages[f.phase ?? 'working']
            : [
                  f.tone ?? template,
                  f.state === 'queued' ? '⏳' : f.state === 'done' ? '✅' : f.tone === 'yellow' ? '⚠️' : '❌',
                  f.title ?? title,
              ]
    return { color, label: icon + ' Doraemon · ' + status }
}

// 进度只占一行，完成后由折叠面板展示各步骤。
function stepBar({ state, phase }: Feedback) {
    const waiting = phase === 'approval' || phase === 'input'
    const current = state === 'queued' || phase === 'loading' ? 1 : phase === 'received' ? 0 : 2
    const labels = [
        '接收',
        state === 'queued' ? '排队中' : '连接',
        phase === 'input'
            ? '等输入'
            : phase === 'approval'
              ? '等审批'
              : current === 2 && state !== 'failed'
                ? '思考中'
                : '回答',
        '完成',
    ]
    const active = state === 'failed' ? ['red', '×'] : waiting ? ['orange', 'Ⅱ'] : ['blue', '●']
    const nodes = labels.map((label, index) => {
        const [color, mark] = index < current ? ['green', '✓'] : index > current ? ['grey', '○'] : active
        return `<font color='${color}'>${mark} ${label}</font>`
    })
    return { tag: 'markdown', text_size: 'notation', content: nodes.join('　') }
}

// 按类型汇总真实工具事件。只渲染固定名称和次数，不把过程原文作为 Markdown 发出。
function toolStats(summary = '') {
    const counts = new Map<string, number>()
    let total = 0
    for (const [, name, times] of summary.matchAll(
        /(执行命令|调用工具|搜索资料|编辑文件|查看图片|协作处理)(?: × (\d+))?/g,
    )) {
        const count = Number(times ?? 1)
        counts.set(name, (counts.get(name) ?? 0) + count)
        total += count
    }
    return { total, rows: Array.from(counts, ([name, count]) => name + ' × ' + count) }
}

function processPanel(footer: string, tools: string[], mode?: string) {
    const steps = ['接收飞书消息', '会话已接收', ...tools, '生成回答', '已完成']
    return {
        tag: 'collapsible_panel',
        expanded: false,
        header: {
            title: { tag: 'plain_text', content: [footer, '查看过程'].filter(Boolean).join('  ·  ') },
            icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
            icon_position: 'right',
            icon_expanded_angle: -180,
        },
        elements: [
            ...(mode ? [{ tag: 'div', text: { tag: 'plain_text', content: mode } }] : []),
            {
                tag: 'markdown',
                content: steps
                    .map((step) => "<font color='green'>✓</font>  " + step)
                    .join("\n<font color='grey'>│</font>\n"),
            },
        ],
    }
}

export function renderCard(feedback: Feedback) {
    const { state, text, mode, elapsed } = feedback
    const { color, label } = header(feedback)
    const pending = state === 'thinking' || state === 'queued'
    const completed = state === 'done' && feedback.activity != null
    const failed = state === 'failed' && feedback.phase != null
    const tools = toolStats(feedback.activity)
    const compact =
        pending && state !== 'queued' && feedback.phase !== 'approval' && feedback.phase !== 'input'
    const footer = [
        completed || pending ? '' : mode,
        elapsed != null
            ? (pending ? '已耗时 ' : completed ? '⏱ ' : '耗时 ') + (elapsed / 1000).toFixed(1) + ' 秒'
            : '',
        completed && tools.total ? '工具调用 ' + tools.total + ' 次' : '',
    ]
        .filter(Boolean)
        .join(' · ')
    const progressLine = [tools.rows.length ? tools.rows.join(' · ') : compact ? text : '', footer]
        .filter(Boolean)
        .join(' · ')
    return JSON.stringify({
        schema: '2.0',
        config: { update_multi: true, enable_forward: false },
        header: {
            template: color,
            title: { tag: 'plain_text', content: label },
        },
        body: {
            elements: [
                ...(feedback.subtitle
                    ? [{ tag: 'div', text: { tag: 'plain_text', content: feedback.subtitle } }]
                    : []),
                ...(pending || failed ? [stepBar(feedback)] : []),
                ...(compact
                    ? []
                    : feedback.dialogue
                      ? [
                            { tag: 'hr' },
                            { tag: 'markdown', content: '**你**' },
                            { tag: 'div', text: { tag: 'plain_text', content: feedback.dialogue.question } },
                            { tag: 'markdown', content: '**Codex**' },
                            ...answerElements(feedback.dialogue.answer),
                            { tag: 'hr' },
                        ]
                      : feedback.plain && state === 'done'
                        ? answerElements(text)
                        : feedback.preview || feedback.plain
                          ? [{ tag: 'div', text: { tag: 'plain_text', content: text } }]
                          : feedback.buttons?.some((b) => b.row)
                            ? []
                            : [{ tag: 'markdown', content: text }]),
                ...(pending && progressLine
                    ? [{ tag: 'div', text: { tag: 'plain_text', content: progressLine } }]
                    : []),
                ...(failed && tools.total
                    ? [{ tag: 'markdown', text_size: 'notation', content: tools.rows.join(' · ') }]
                    : []),
                ...(completed ? [processPanel(footer, tools.rows, mode)] : []),
                ...controls(feedback.buttons ?? []),
                ...(feedback.hint
                    ? [{ tag: 'div', text: { tag: 'plain_text', content: feedback.hint } }]
                    : []),
                ...(!completed &&
                !pending &&
                footer &&
                !feedback.preview &&
                !feedback.buttons?.some((b) => b.row)
                    ? [{ tag: 'hr' }, { tag: 'div', text: { tag: 'plain_text', content: footer } }]
                    : []),
            ],
        },
    })
}

// 按序列化后的字节分卡，预留标题、按钮及飞书请求包装空间。先分块，超长单块才按行拆分。
const pageBudget = 15_000
function splitText(text: string) {
    const parts: string[] = []
    let part = ''
    let size = 0
    for (const ch of text) {
        const n = Buffer.byteLength(JSON.stringify(ch)) - 2
        if (size + n > pageBudget) {
            const end = part.lastIndexOf('\n') + 1
            const cut = end > part.length / 2 ? end : part.length
            parts.push(part.slice(0, cut))
            part = part.slice(cut)
            size = Buffer.byteLength(JSON.stringify(part)) - 2
        }
        size += n
        part += ch
    }
    if (part) parts.push(part)
    return parts
}

type Element = {
    tag: string
    content?: string
    text?: { tag: string; content: string }
    columns?: { name: string; display_name: string }[]
    rows?: Record<string, string>[]
}

function* pieces(element: Element): Generator<Element> {
    if (Buffer.byteLength(JSON.stringify(element)) <= pageBudget) {
        yield element
        return
    }
    if (element.tag === 'table' && element.rows && element.columns) {
        if (element.rows.length > 1) {
            const middle = Math.floor(element.rows.length / 2)
            yield* pieces({ ...element, rows: element.rows.slice(0, middle) })
            yield* pieces({ ...element, rows: element.rows.slice(middle) })
            return
        }
        const row = element.rows[0]
        const content = element.columns.map((c) => c.display_name + '  ' + row[c.name]).join('\n')
        yield* pieces({ tag: 'div', text: { tag: 'plain_text', content } })
        return
    }
    const content = element.content ?? element.text?.content
    if (!content) throw Error('oversized card control')
    // 超长代码和富文本使用纯文本，避免跨卡解释不完整的标记。
    for (const part of splitText(content)) yield { tag: 'div', text: { tag: 'plain_text', content: part } }
}

export function renderPages(feedback: Feedback): string[] {
    const raw = renderCard(feedback)
    if (Buffer.byteLength(raw) <= 24000) return [raw]
    const card = JSON.parse(raw)
    const pages: Element[][] = []
    let elements: Element[] = []
    let size = 0
    let tables = 0
    const body: Element[] = card.body.elements
    for (const [index, element] of body.entries()) {
        // 长回答末尾的折叠摘要与会话操作一起分页。
        if (
            element.tag === 'collapsible_panel' &&
            size &&
            size + Buffer.byteLength(JSON.stringify(body.slice(index))) > 22000
        ) {
            pages.push(elements)
            elements = []
            size = 0
            tables = 0
        }
        for (const part of pieces(element)) {
            const bytes = Buffer.byteLength(JSON.stringify(part)) + 1
            if (size && (size + bytes > 22000 || (part.tag === 'table' && tables === 3))) {
                pages.push(elements)
                elements = []
                size = 0
                tables = 0
            }
            if (part.tag === 'table') tables++
            elements.push(part)
            size += bytes
        }
    }
    pages.push(elements)
    const title = card.header.title.content
    return pages.map((elements, i) => {
        card.header.title.content = title + ' · ' + (i + 1) + '/' + pages.length
        card.body.elements = elements
        return JSON.stringify(card)
    })
}

function pageText(content: string) {
    const elements: Element[] = JSON.parse(content).body.elements
    return (
        elements
            .map((e) => {
                if (e.rows && e.columns) {
                    const header = e.columns.map((c) => c.display_name).join(' | ')
                    return [header, ...e.rows.map((row) => Object.values(row).join(' | '))].join('\n')
                }
                return e.content ?? e.text?.content
            })
            .filter(Boolean)
            .join('\n') || '请发送「当前会话」刷新。'
    )
}

// 每条消息按原消息 ID 回复。更新使用飞书返回的卡片消息 ID，文本兜底使用独立的幂等标识。
export function cardSender(client: Client): CardPort {
    return async (mid, id, feedback, cardId) => {
        const api = client.im.message
        const pages = renderPages(feedback)
        let last: string | undefined
        for (const [index, content] of pages.entries()) {
            const key = index ? id + '-p' + index : id
            last = await sendPage(content, key, index ? undefined : cardId)
        }
        return last

        async function sendPage(content: string, id: string, cardId?: string) {
            const progress = feedback.state === 'thinking' || feedback.state === 'queued'
            try {
                if (cardId) {
                    const result = await api.patch({ path: { message_id: cardId }, data: { content } })
                    if (result.code !== 0) throw Object.assign(Error('patch'), { code: result.code })
                    console.log('card updated', feedback.state)
                    return cardId
                }
                const result = await api.reply({
                    path: { message_id: mid },
                    data: { uuid: progress ? id : id + '-end', msg_type: 'interactive', content },
                })
                if (result.code !== 0 || !result.data?.message_id)
                    throw Object.assign(Error('reply'), { code: result.code })
                console.log('card sent', feedback.state)
                return result.data.message_id
            } catch (error) {
                const failure = error as { response?: { data?: { code?: number } }; code?: number }
                const code = failure?.response?.data?.code ?? failure?.code
                console.warn('card unavailable', feedback.state, Number.isInteger(code) ? code : 'unknown')
                if (progress) return cardId
                // 仅降级当前页，回执不确定时避免重复发送。
                if (pages.length > 1 && !Number.isInteger(code)) throw Error('unconfirmed card page')
                const fallback =
                    pages.length > 1
                        ? pageText(content)
                        : feedback.preview
                          ? '会话预览卡片更新失败，请发送「当前会话」重试。'
                          : feedback.text
                for (const [index, text] of splitText(fallback).entries()) {
                    const result = await api.reply({
                        path: { message_id: mid },
                        data: {
                            uuid: id + '-txt' + (index || ''),
                            msg_type: 'text',
                            content: JSON.stringify({ text }),
                        },
                    })
                    if (result.code !== 0 || !result.data?.message_id) throw Error('fallback')
                }
                console.log('text fallback accepted')
            }
        }
    }
}
