import { activity } from './activity.ts'
import { privateDisplay, privateInput } from './private-display.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { dataDir } from './config.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { session } from './codex.ts'
import type { CardPort, Feedback } from './cards.ts'
import type { Thread } from './catalog.ts'

// 旧库原地复用，不复制或迁移仍可能有任务的队列。
const legacyQueue = fileURLToPath(new URL('../.relay.sqlite', import.meta.url))
export const queueFile = existsSync(legacyQueue) ? legacyQueue : join(dataDir, 'relay.sqlite')
export type Receipt = { mid: string; id: string; card?: string }
type Row = Receipt & {
    thread: string
    job: string
    prompt: string
    created: number
    deadline: number
    state: string
    turn: string | null
    claimed: number | null
}
type Turn = {
    id: string
    status: string
    items: {
        type: string
        name?: string
        namespace?: string
        output?: string
        text?: string
        phase?: string
    }[]
}
const fail = (text: string, phase: Feedback['phase'] = 'loading'): Feedback => ({
    state: 'failed',
    phase,
    text,
})
const desktopTurns = (threadId: string): Promise<Turn[]> =>
    session(async (rpc) => (await rpc('thread/turns/list', { threadId, itemsView: 'full', limit: 10 })).data)

export class RelayQueue {
    db: DatabaseSync
    constructor(path: string, init = false) {
        this.db = new DatabaseSync(path)
        this.db.exec('PRAGMA busy_timeout=5000')
        if (init)
            this.db.exec(`CREATE TABLE IF NOT EXISTS relay (
            job TEXT PRIMARY KEY,thread TEXT NOT NULL,mid TEXT NOT NULL UNIQUE,id TEXT NOT NULL,card TEXT NOT NULL,
            prompt TEXT NOT NULL,created INTEGER NOT NULL,deadline INTEGER NOT NULL,
            state TEXT NOT NULL,claimed INTEGER,turn TEXT UNIQUE)`)
    }
    rows() {
        return this.db
            .prepare(
                "SELECT * FROM relay WHERE state IN ('pending','claimed','sent','busy','uncertain','denied','cancelled') ORDER BY created",
            )
            .all() as unknown as Row[]
    }
    peek(thread: string) {
        return this.db
            .prepare(
                "SELECT job,thread,deadline FROM relay WHERE thread=? AND state='pending' AND deadline>? ORDER BY created LIMIT 1",
            )
            .get(thread, Date.now())
    }
    // 只允许一个调度实例取得正文。领取后即使回执丢失，也不自动重新投递。
    claim(job: string, thread: string) {
        const now = Date.now()
        return this.db
            .prepare(
                `UPDATE relay SET state='claimed',claimed=? WHERE job=? AND thread=? AND state='pending' AND deadline>?
            AND NOT EXISTS(SELECT 1 FROM relay WHERE thread=? AND state IN ('claimed','sent'))
            RETURNING job,thread,prompt,deadline`,
            )
            .get(now, job, thread, now, thread)
    }
    // 桌面返回不明确时先保留任务，只有核实工具明确拒绝后才将其关闭。
    confirmDenial(job: string, thread: string) {
        return (
            this.db
                .prepare(
                    "UPDATE relay SET state='denied' WHERE job=? AND thread=? AND state='uncertain' AND turn IS NULL",
                )
                .run(job, thread).changes === 1
        )
    }
    report(job: string, thread: string, state: 'sent' | 'busy' | 'uncertain' | 'denied', turn?: string) {
        if (state === 'sent' && !turn) throw Error('missing turn')
        return (
            this.db
                .prepare('UPDATE relay SET state=?,turn=? WHERE job=? AND thread=? AND state=?')
                .run(state, turn ?? null, job, thread, state === 'busy' ? 'pending' : 'claimed').changes === 1
        )
    }
}

export class Relay {
    queue: RelayQueue
    thread: string
    deadline: number
    reply: CardPort
    #reading = false
    #turns: typeof desktopTurns
    constructor(queue: RelayQueue, thread: string, deadline: number, reply: CardPort, turns = desktopTurns) {
        this.queue = queue
        this.thread = thread
        this.deadline = deadline
        this.reply = reply
        this.#turns = turns
    }
    enabled(t: Thread) {
        return this.thread === t.id && Date.now() < this.deadline
    }
    enqueue(t: Thread, text: string, r: Receipt): Feedback {
        if (!this.enabled(t)) return fail('不在本次中转范围内，消息未发送。')
        if (!r.card) return fail('未能创建回执卡片，本次未投递，请重试。')
        if (!privateInput(text)) return fail('消息为空或包含凭据，未发送。')
        if (this.queue.rows().some((row) => row.thread === t.id))
            return fail('上一条任务还未结束，本条未发送。')
        const job = randomUUID()
        const prompt = '【飞书本人 ' + job + '】' + text
        this.queue.db
            .prepare(
                `INSERT INTO relay(job,thread,mid,id,card,prompt,created,deadline,state) VALUES(?,?,?,?,?,?,?,?,'pending')`,
            )
            .run(job, t.id, r.mid, r.id, r.card, prompt, Date.now(), this.deadline)
        return {
            state: 'queued',
            text: '已收到，等待桌面自动化投递到原会话。每 5 分钟检查一次，实际时间可能延后。发送「停止」可取消待投递任务。',
        }
    }
    cancel(): Feedback | undefined {
        if (
            this.queue.db
                .prepare("UPDATE relay SET state='cancelled' WHERE thread=? AND state='pending'")
                .run(this.thread).changes
        )
            return { state: 'notice', text: '已取消待投递消息。' }
        if (this.queue.rows().some((r) => r.thread === this.thread))
            return fail('任务已被领取或正在回传，请在桌面检查并停止。')
    }
    async tick() {
        if (this.#reading) return
        this.#reading = true
        try {
            for (const row of this.queue.rows()) {
                if (row.thread !== this.thread) continue
                const feedback = await this.#result(row)
                if (!feedback) continue
                // 卡片只交付一次。网络异常时保留状态，不重复发送文本。
                const updated = this.queue.db
                    .prepare("UPDATE relay SET state='returning',prompt='' WHERE job=? AND state=?")
                    .run(row.job, row.state)
                if (!updated.changes) continue
                try {
                    await this.reply(
                        row.mid,
                        row.id,
                        { ...feedback, mode: 'Codex · 原会话', elapsed: Date.now() - row.created },
                        row.card,
                    )
                    this.queue.db.prepare('UPDATE relay SET state=? WHERE job=?').run(feedback.state, row.job)
                } catch {
                    console.warn('relay delivery unconfirmed')
                }
            }
        } finally {
            this.#reading = false
        }
    }
    async #result(row: Row): Promise<Feedback | undefined> {
        if (row.state === 'cancelled') return fail('已取消，没有投递。')
        if (row.state === 'denied')
            return fail('桌面审批拒绝了发送，未写入原会话。请在电脑上核对授权，不会自动重发。')
        if (row.state === 'busy') return fail('原会话忙或不可用，未发送。请稍后重新提问。')
        if (row.state === 'pending')
            return Date.now() >= row.deadline ? fail('验证窗口已结束，本条未发送。') : undefined
        const turns = await this.#turns(row.thread).catch(() => [])
        // 用实际落盘的工具输入复核消息，绝不采用其他轮次或中转模型转述的答案。
        const turn = turns.find(
            (t) =>
                (!row.turn || t.id === row.turn) &&
                t.items.some(
                    (i) =>
                        i.type === 'functionCallOutput' &&
                        i.namespace === 'codex_app' &&
                        i.name === 'send_message_to_thread' &&
                        typeof i.output === 'string' &&
                        (i.output.includes(row.prompt) ||
                            i.output.includes(JSON.stringify(row.prompt).slice(1, -1))),
                ),
        )
        if (
            !turn ||
            turn.status === 'inProgress' ||
            (turn.status === 'interrupted' && !turn.items.some((i) => i.phase === 'final_answer'))
        ) {
            const timeout = turn || row.turn ? 30 * 60_000 : 3 * 60_000
            if (Date.now() - (row.claimed ?? row.created) > timeout)
                return fail(
                    '未确认原会话最终结果，请在电脑上核对，勿重复投递。',
                    turn || row.turn ? 'working' : 'loading',
                )
            return
        }
        if (turn.status !== 'completed') return fail('原会话未正常完成，请到电脑上检查。', 'working')
        const text = turn.items.findLast((i) => i.type === 'agentMessage' && i.phase === 'final_answer')?.text
        return {
            state: 'done',
            activity: activity(turn.items),
            plain: true,
            text: privateDisplay(text) ?? '原会话已完成，完整结果请在电脑上查看。',
        }
    }
}
