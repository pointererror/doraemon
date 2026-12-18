import { activity, type Report } from './activity.ts'
import { privateDisplay, privateInput } from './private-display.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { session } from './codex.ts'
import type { Project, Thread } from './catalog.ts'
import type { Feedback } from './cards.ts'

const failure = (text: string, phase?: Feedback['phase']): Feedback => ({ state: 'failed', text, phase })
type Rpc = (method: string, params: object) => Promise<any>
const shared = <T>(fn: (rpc: Rpc) => Promise<T>) => session(fn, true)
function same(t: Thread, live: any) {
    return live.id === t.id && live.cwd === t.cwd && live.projectId === t.projectId
}

// 仅使用共享服务已加载的原会话，不借独立进程恢复和写入桌面历史。
export class Desktop {
    #active?: { threadId: string; turnId: string }
    #run: typeof shared
    constructor(run = shared) {
        this.#run = run
    }
    async status(t: Thread) {
        try {
            return await this.#run(async (rpc) => {
                const { thread } = await rpc('thread/read', { threadId: t.id })
                if (!same(t, thread)) return '会话已变化，请重新选择'
                return thread.status.type === 'idle'
                    ? '原会话已连接'
                    : thread.status.type === 'active'
                      ? '桌面会话忙，暂不接收任务'
                      : '未加载，请先在桌面打开此会话'
            })
        } catch {
            return '桌面未连接，仅可浏览，不发送任务'
        }
    }
    async create(p: Project): Promise<Thread> {
        if (p.roots.length !== 1) throw Error('ambiguous root')
        return this.#run(async (rpc) => {
            const { thread } = await rpc('thread/start', {
                projectId: p.id,
                cwd: p.roots[0].path,
                sandbox: 'workspace-write',
                approvalPolicy: 'on-request',
            })
            if (thread.projectId !== p.id || thread.cwd !== p.roots[0].path || thread.ephemeral)
                throw Error('project mismatch')
            return thread
        })
    }
    async stop(): Promise<Feedback> {
        const active = this.#active
        if (!active) return failure('没有由本次私聊发起的运行中任务。')
        try {
            await this.#run((rpc) => rpc('turn/interrupt', active))
            return { state: 'notice', text: '已向原会话发送停止请求。' }
        } catch {
            return failure('未能确认停止，请在电脑上检查。')
        }
    }
    async send(t: Thread, text: string, report?: Report): Promise<Feedback> {
        if (!privateInput(text)) return failure('消息为空或包含凭据，未发送。')
        let attempted = false
        try {
            const id = await this.#run(async (rpc) => {
                const { thread } = await rpc('thread/read', { threadId: t.id })
                if (!same(t, thread) || thread.status.type !== 'idle') return
                attempted = true
                const { turn } = await rpc('turn/start', {
                    threadId: t.id,
                    input: [{ type: 'text', text, text_elements: [] }],
                })
                return turn.id
            })
            if (!id) return failure('原会话忙、未加载或已变化，未发送任务。请在桌面核对。', 'loading')
            this.#active = { threadId: t.id, turnId: id }
            for (let i = 0; i < 300; i++) {
                await sleep(2000)
                const page = await this.#run((rpc) =>
                    rpc('thread/turns/list', { threadId: t.id, limit: 3, itemsView: 'full' }),
                )
                const turn = page.data.find((v: any) => v.id === id)
                if (!turn) continue
                const summary = activity(turn.items ?? [])
                report?.(summary)
                if (turn.status === 'inProgress') continue
                if (turn.status !== 'completed')
                    return failure(
                        turn.status === 'interrupted'
                            ? '原会话任务已中断。'
                            : '原会话处理失败，请在电脑上查看。',
                        'working',
                    )
                const result = turn.items.findLast(
                    (v: any) => v.type === 'agentMessage' && v.phase !== 'commentary',
                )?.text
                return {
                    state: 'done',
                    plain: true,
                    activity: summary,
                    text: privateDisplay(result) ?? '原会话已完成，请在电脑上查看完整结果。',
                }
            }
            return failure('等待超时，请到电脑上查看任务状态，请勿重复发送。', 'working')
        } catch {
            return failure(
                attempted
                    ? '未能确认执行结果，请到电脑上检查，勿重复发送。'
                    : '桌面未连接，仅可浏览。消息未发送，也不会自动补发。',
                this.#active?.threadId === t.id ? 'working' : 'loading',
            )
        } finally {
            this.#active = undefined
        }
    }
}
