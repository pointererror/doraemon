import { session } from './codex.ts'
import type { Turn } from './native-queue.ts'
import { privateDisplay } from './private-display.ts'

export async function historyPage(threadId: string, cursor: string | null) {
    return session(async (rpc) => {
        const page = await rpc('thread/turns/list', { threadId, cursor, itemsView: 'full', limit: 1 })
        return { turn: page.data[0] as Turn | undefined, next: page.nextCursor as string | null }
    })
}

// 只提取明确的单轮文本问答。整轮脱敏后展示全文。
export function preview(turn: Turn) {
    const users = turn.items.filter((i) => i.type === 'userMessage')
    const content = users[0]?.content
    const question =
        users.length === 1 && content?.length === 1 && content[0].type === 'text'
            ? content[0].text?.replace(/^【飞书本人 [a-f0-9-]{36}】/, '')
            : undefined
    const answer =
        question && turn.items.findLast((i) => i.type === 'agentMessage' && i.phase === 'final_answer')?.text
    function display(raw?: string) {
        const value = privateDisplay(raw)
        if (!value) return '内容已隐藏，请在电脑查看。'
        return value
    }
    const q = display(question)
    const a =
        turn.status === 'completed'
            ? display(answer)
            : turn.completedAt != null && ['interrupted', 'failed'].includes(turn.status)
              ? '该轮未正常完成。'
              : '处理中，稍后刷新查看。'
    return { text: '你\n' + q + '\n\nCodex\n' + a, dialogue: { question: q, answer: a } }
}
