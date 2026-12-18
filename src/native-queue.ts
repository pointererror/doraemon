import { activity, currentPhase, refreshMs } from './activity.ts'
import { privateDisplay, privateInput } from './private-display.ts'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { session } from './codex.ts'
import { catalog, label, type Thread } from './catalog.ts'
import type { CardPort, Feedback } from './cards.ts'
import type { Receipt, RelayQueue } from './relay.ts'

const run = promisify(execFile)

const fail = (text: string): Feedback => ({ state: 'failed', text })
export const digest = (text: string) => createHash('sha256').update(text).digest('hex')
type Job = Required<Receipt> & {
    job: string
    thread: string
    prompt: string
    created: number
    deadline: number
    state: string
    turn: string | null
}
type Item = {
    type: string
    status?: string
    content?: { type: string; text?: string }[]
    phase?: string
    text?: string
}
export type Turn = {
    durationMs?: number
    id: string
    status: string
    completedAt?: number | null
    items: Item[]
}

// 文件名末尾可带附加 UUID，只有主 ID 和首行会话元数据都匹配才允许继续。
export async function matchesRollout(path: unknown, id: string) {
    if (typeof path !== 'string' || !isAbsolute(path) || !z.uuid().safeParse(id).success) return false
    const name = basename(path)
    if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) return false
    const [main, extra, ...rest] = name.slice(0, -6).split('_')
    if (
        !main.endsWith('-' + id) ||
        rest.length ||
        (extra !== undefined && !z.uuid().safeParse(extra).success)
    )
        return false

    // 限制读取范围，损坏或缺失的文件不能成为加载依据。
    const file = createReadStream(path, { end: 4 * 1024 * 1024 - 1 })
    const lines = createInterface({ input: file, crlfDelay: Infinity })
    try {
        for await (const line of lines) {
            const meta = JSON.parse(line)
            return meta?.type === 'session_meta' && meta.payload?.id === id
        }
        return false
    } catch {
        return false
    } finally {
        lines.close()
        file.destroy()
    }
}

// 独立 App Server 的 notLoaded 无法代表桌面状态。保守检查当前用户的桌面进程链和会话文件。
export async function desktopLoaded(t: Thread) {
    const { thread } = await session((rpc) => rpc('thread/read', { threadId: t.id }))
    if (
        thread.id !== t.id ||
        thread.cwd !== t.cwd ||
        thread.projectId !== t.projectId ||
        !(await matchesRollout(thread.path, t.id))
    )
        return false
    const { stdout } = await run(
        '/usr/sbin/lsof',
        ['-nP', '-a', '-u', String(process.getuid!()), '-c', 'codex', '-Fp', thread.path],
        { timeout: 5000 },
    )
    const pids = stdout.match(/^p\d+$/gm)
    if (pids?.length !== 1) return false
    let pid = pids[0].slice(1)
    for (let i = 0; i < 4; i++) {
        const info = await run('/bin/ps', ['-p', pid, '-o', 'ppid=,comm='], { timeout: 3000 })
        const match = info.stdout.trim().match(/^(\d+)\s+(.+)$/)
        if (!match || !match[2].startsWith('/Applications/ChatGPT.app/Contents/')) return false
        if (i === 0 && !match[2].endsWith('/MacOS/codex')) return false
        if (match[2].endsWith('/MacOS/ChatGPT')) return true
        pid = match[1]
    }
    return false
}

// 只有共享连接确认同一个活动轮次时才展示审批状态。
export async function desktopWait(threadId: string, turnId: string) {
    return session(async (rpc) => {
        const { thread } = await rpc('thread/read', { threadId })
        if (thread.id !== threadId || thread.status.type !== 'active') return
        const { data } = await rpc('thread/turns/list', { threadId, limit: 1 })
        if (data[0]?.id !== turnId || data[0]?.status !== 'inProgress') return
        const flags = thread.status.activeFlags
        if (flags.includes('waitingOnApproval')) return '等待审批'
        if (flags.includes('waitingOnUserInput')) return '等待输入'
    }, true)
}
// 仅向本机桌面应用传入已核验的会话 UUID，不携带问题或启动指令。
async function openDesktop(id: string) {
    const args = ['-g', '-a', '/Applications/ChatGPT.app', 'codex://threads/' + z.uuid().parse(id)]
    await run('/usr/bin/open', args, {
        timeout: 5000,
    })
}

const ports = {
    openDesktop,
    loaded: desktopLoaded,
    async send(thread: string, prompt: string) {
        // 不经过 shell，不恢复会话。子进程异常可能包含参数，调用方不得打印。
        const { stdout } = await run(
            process.env.CODEX_BIN || 'codex',
            ['queue', '--thread', thread, '--message', prompt],
            { timeout: 15000 },
        )
        const match = stdout.trim().match(/^Queued message ([\da-f-]+) for thread ([\da-f-]+)\.$/i)
        return !!match && z.uuid().safeParse(match[1]).success && match[2] === thread
    },
    turns: (threadId: string): Promise<Turn[]> =>
        session(
            async (rpc) => (await rpc('thread/turns/list', { threadId, itemsView: 'full', limit: 20 })).data,
        ),
}

type NativePorts = Omit<typeof ports, 'openDesktop'> & { openDesktop?: typeof openDesktop }
export { ports as desktopQueue }

// 私聊和群聊共用加载检查。每次唤起前和轮询时复核授权，后台失败不自动切前台。
export async function ensureDesktop(
    t: Thread,
    io: Pick<NativePorts, 'loaded' | 'openDesktop'>,
    current: () => boolean,
    onOpening?: () => Promise<void>,
) {
    const loaded = async () => (await io.loaded(t).catch(() => false)) && current()
    if (!current()) return 'cancelled'
    if (await loaded()) return 'ready'
    if (!io.openDesktop) return 'unavailable'
    if (!current()) return 'cancelled'
    await onOpening?.()
    if (!current()) return 'cancelled'
    try {
        await io.openDesktop(t.id)
    } catch {
        return current() && (await loaded()) ? 'ready' : 'failed'
    }
    // 系统接受深度链接后，仍需确认桌面进程已持有目标会话。
    for (const delay of [0, 300, 600, 1000, 1500, 2000]) {
        if (delay) await sleep(delay)
        if (!current()) return 'cancelled'
        if (await loaded()) return 'ready'
    }
    return 'unavailable'
}

export class NativeQueue {
    minutes = 30
    #queue: RelayQueue
    #targets = new Set<string>()
    #local?: typeof catalog
    #index = new Map<string, Thread>()
    #reply: CardPort
    #ports: NativePorts
    wait: typeof desktopWait = desktopWait
    #names = new Map<string, string>()
    #updated = new Map<string, number>()
    #progress = new Map<string, string>()
    #reading = false
    #sending = new Set<string>()

    constructor(
        queue: RelayQueue,
        targets: string[] | typeof catalog,
        reply: CardPort,
        io: NativePorts = ports,
    ) {
        this.#queue = queue
        if (typeof targets === 'function') this.#local = targets
        else this.#targets = new Set(z.array(z.uuid()).min(1).parse(targets))
        this.#reply = reply
        this.#ports = io
    }
    // 个人模式按当前账号的实时索引授权。索引不可用时禁止沿用旧授权。
    async readCatalog() {
        if (!this.#local) return catalog()
        try {
            const data = await this.#local()
            this.#index = new Map(
                data.threads.filter((t) => z.uuid().safeParse(t.id).success).map((t) => [t.id, t]),
            )
            return data
        } catch (error) {
            this.#index.clear()
            throw error
        }
    }
    #allows(id: string) {
        return this.#local ? this.#index.has(id) : this.#targets.has(id)
    }
    authorized(t: Thread) {
        if (!this.#local) return this.#targets.has(t.id)
        const indexed = this.#index.get(t.id)
        return !!indexed && indexed.cwd === t.cwd && indexed.projectId === t.projectId
    }
    tasks(threads: Thread[], target?: string) {
        const allowed = new Map(threads.filter((t) => this.authorized(t)).map((t) => [t.id, t]))
        const ids = target ? [target] : [...allowed.keys()]
        if (!ids.length) return []
        const rows = this.#queue.db
            .prepare(
                `SELECT job,thread,state,created FROM relay
            WHERE claimed IS NULL AND thread IN (${ids.map(() => '?').join(',')})
            AND (state IN ('native_wait','native_running','native_returning') OR state IN ('done','failed')
            AND (turn IS NOT NULL OR length(prompt)=64)) ORDER BY created DESC LIMIT 5`,
            )
            .all(...ids)
        const status: Record<string, string> = {
            native_wait: '等待桌面接收',
            native_running: '处理中',
            native_returning: '回传待核实',
            done: '已完成',
            failed: '未确认或失败',
        }
        return rows.flatMap((r) => {
            const thread = allowed.get(String(r.thread))
            if (!thread) return []
            const time = new Date(Number(r.created)).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            })
            return [
                {
                    thread,
                    job: String(r.job),
                    status:
                        time +
                        ' · ' +
                        (this.#progress.get(String(r.job)) ?? status[String(r.state)] ?? '待核实'),
                },
            ]
        })
    }
    // 仅允许原卡片查询自身任务，不能将回调参数当作新的提问。
    receipt(job: string, card: string) {
        const row = this.#queue.db
            .prepare(
                "SELECT mid, thread FROM relay WHERE job=? AND card=? AND claimed IS NULL AND state IN ('failed','native_returning','done')",
            )
            .get(job, card)
        if (row && this.#allows(String(row.thread)))
            return { mid: String(row.mid), thread: String(row.thread) }
    }
    async recover(job: string, threads: Thread[]): Promise<Feedback> {
        const row = this.#queue.db
            .prepare('SELECT * FROM relay WHERE job=? AND claimed IS NULL')
            .get(job) as unknown as Job | undefined
        const t = threads.find((t) => t.id === row?.thread)
        if (!row || !t || !this.authorized(t)) return fail('该任务已不可用。')
        const turns = await this.#ports.turns(t.id).catch(() => [])
        // 旧任务的摘要可能已清空，须同时匹配已记录的轮次和飞书任务标记。
        if (!row.prompt && row.turn) {
            const input = turns
                .find((turn) => turn.id === row.turn)
                ?.items.find((i) => i.type === 'userMessage')?.content?.[0]?.text
            if (!input?.startsWith('【飞书本人 ' + job + '】'))
                return fail('未找到原任务对应轮次，请在电脑核对。')
            row.prompt = digest(input)
        }
        const result = this.#match(row, turns)
        const feedback = result ?? {
            state: 'notice' as const,
            text: '尚未读到最终回答。请稍后重新获取或在电脑上查看。',
        }
        return {
            ...feedback,
            elapsed: turns.find((t) => t.id === row.turn)?.durationMs,
            subtitle: label(t.name),
            hint: '仅查看本次任务，未切换当前会话。',
        }
    }
    async available(t: Thread) {
        return this.authorized(t) && (await this.#ports.loaded(t).catch(() => false))
    }
    async enqueue(t: Thread, text: string, r: Receipt): Promise<Feedback> {
        if (!r.card || !privateInput(text)) return fail('缺少回执卡片或内容不安全，未发送。')
        if (!this.authorized(t)) return fail('会话未授权，本条未投递。')
        if (
            this.#queue.db
                .prepare(
                    "SELECT 1 FROM relay WHERE mid=? OR (thread=? AND state IN ('native_wait','native_running','pending','claimed','sent','uncertain')) LIMIT 1",
                )
                .get(r.mid, t.id)
        )
            return fail('消息重复或该会话已有待确认任务，本条未发送。')
        const status = await ensureDesktop(
            t,
            this.#ports,
            () => this.authorized(t),
            async () => {
                await this.#reply(
                    r.mid,
                    r.id,
                    { state: 'thinking', phase: 'loading', text: '正在后台加载原会话…' },
                    r.card,
                ).catch(() => undefined)
            },
        )
        if (status !== 'ready' || !this.authorized(t))
            return { ...fail('未能确认原会话已加载，本条未投递。请稍后重试。'), phase: 'loading' }
        const job = randomUUID()
        const prompt = '【飞书本人 ' + job + '】' + text
        const now = Date.now()
        // 先占位再调用 CLI。独立状态不会被旧自动化领取，数据库只存匹配摘要。
        const inserted = this.#queue.db
            .prepare(
                `INSERT OR IGNORE INTO relay(job,thread,mid,id,card,prompt,created,deadline,state)
            SELECT ?,?,?,?,?,?,?,?,'native_wait'
            WHERE NOT EXISTS(SELECT 1 FROM relay WHERE thread=? AND state IN ('native_wait','native_running','pending','claimed','sent','uncertain'))`,
            )
            .run(job, t.id, r.mid, r.id, r.card, digest(prompt), now, now + this.minutes * 60_000, t.id)
        if (!inserted.changes) return fail('消息重复或该会话已有待确认任务，本条未发送。')
        this.#names.set(t.id, label(t.name))
        this.#sending.add(r.mid)
        const confirmed = await this.#ports.send(t.id, prompt).catch(() => false)
        return {
            state: 'queued',
            subtitle: label(t.name),
            text: confirmed
                ? '已提交到原会话队列，等待桌面处理。会话忙时将排队，需要审批或停止请在电脑操作。'
                : '投递状态未确认，正在核对原会话。请勿重复发送。',
        }
    }
    // 等排队卡片更新结束再读取结果，避免慢请求覆盖最终回答。
    posted(mid: string) {
        this.#sending.delete(mid)
    }
    get needsAttention() {
        return [...this.#progress.values()].some((value) => value === '等待审批' || value === '等待输入')
    }
    async tick() {
        if (this.#reading) return
        this.#reading = true
        try {
            const jobs = this.#queue.db
                .prepare("SELECT * FROM relay WHERE state IN ('native_wait','native_running')")
                .all() as unknown as Job[]
            if (jobs.length && this.#local) await this.readCatalog()
            for (const row of jobs) {
                if (!this.#allows(row.thread) || this.#sending.has(row.mid)) continue
                const turns = await this.#ports.turns(row.thread).catch(() => [])
                let result = this.#match(row, turns)
                const refresh = Date.now() - (this.#updated.get(row.job) ?? row.created) >= refreshMs
                if (!result && !row.turn && refresh)
                    result = { state: 'queued', text: '等待桌面接收，请勿重复提交。' }
                if (
                    row.turn &&
                    (!result || result.state === 'thinking') &&
                    turns.some((t) => t.id === row.turn)
                ) {
                    const wait = await this.wait(row.thread, row.turn).catch(() => undefined)
                    const items = turns.find((t) => t.id === row.turn)!.items
                    const summary = activity(items)
                    const phase = currentPhase(items, wait)
                    const title = wait ?? '处理中'
                    const active =
                        phase === 'search'
                            ? '搜索中'
                            : phase === 'tool'
                              ? '调用中'
                              : phase === 'execute'
                                ? '执行中'
                                : ''
                    const progressKey = wait ?? (active ? active + ' · ' + summary : summary || title)
                    if (
                        !refresh &&
                        (this.#progress.get(row.job) ??
                            (row.state === 'native_running' ? '处理中' : undefined)) === progressKey
                    )
                        continue
                    this.#progress.set(row.job, progressKey)
                    result = {
                        state: 'thinking',
                        title,
                        phase,
                        activity: summary,
                        tone: wait ? 'yellow' : 'blue',
                        text: wait
                            ? '请在电脑上处理，机器人不会代为确认。'
                            : '桌面已接收，完成后会更新这张卡片。',
                    }
                }
                if (!result) continue
                if (result.state === 'failed') {
                    result.phase = row.turn ? 'working' : 'loading'
                    const turn = turns.find((t) => t.id === row.turn)
                    if (turn) result.activity = activity(turn.items)
                }
                const progress = result.state === 'thinking' || result.state === 'queued'
                const state =
                    result.state === 'queued' ? row.state : progress ? 'native_running' : 'native_returning'
                const updated = this.#queue.db
                    .prepare('UPDATE relay SET state=?,turn=?,prompt=? WHERE job=? AND state=?')
                    .run(state, row.turn, result.state === 'done' ? '' : row.prompt, row.job, row.state)
                if (!updated.changes) continue
                if (progress) this.#updated.set(row.job, Date.now())
                if (!progress) {
                    this.#updated.delete(row.job)
                    this.#progress.delete(row.job)
                    result.buttons = [
                        {
                            label: result.state === 'done' ? '查看会话' : '重新获取回答',
                            key: (result.state === 'done' ? 'open:' : 'receipt:') + row.job,
                        },
                        { label: '切换会话', key: 'switch:' + row.job },
                    ]
                }
                result.subtitle =
                    this.#names.get(row.thread) ??
                    (this.#local ? label(this.#index.get(row.thread)?.name ?? null) : undefined)
                try {
                    await this.#reply(
                        row.mid,
                        row.id,
                        { ...result, mode: 'Codex · 原会话', elapsed: Date.now() - row.created },
                        row.card,
                    )
                    if (!progress)
                        this.#queue.db
                            .prepare('UPDATE relay SET state=? WHERE job=?')
                            .run(result.state, row.job)
                } catch {
                    console.warn('native card update unconfirmed')
                    if (!progress)
                        await this.#reply(
                            row.mid,
                            row.id,
                            {
                                state: 'failed',
                                title: '回传未确认',
                                tone: 'yellow',
                                text: '请重新获取回答，勿重复提交任务。',
                                buttons: [{ label: '重新获取回答', key: 'receipt:' + row.job }],
                            },
                            row.card,
                        ).catch(() => undefined)
                }
            }
        } finally {
            this.#reading = false
        }
    }
    #match(row: Job, turns: Turn[]): Feedback | undefined {
        const matches = turns.filter((turn) =>
            turn.items.some(
                (i) =>
                    i.type === 'userMessage' &&
                    i.content?.some((c) => c.type === 'text' && c.text && digest(c.text) === row.prompt),
            ),
        )
        const turn = matches[0]
        if (matches.length > 1 || (turn && row.turn && row.turn !== turn.id))
            return fail('原会话轮次不唯一，请在电脑核对。')
        if (turn) {
            if (turn.items.filter((i) => i.type === 'userMessage').length !== 1)
                return fail('该轮含多条输入，请在电脑查看。')
            row.turn = turn.id
            // 独立进程可能先读到未写完的轮次，不能据此清空匹配摘要、结束回传。
            if ((turn.status === 'interrupted' || turn.status === 'failed') && turn.completedAt != null)
                return fail('原会话已中断或执行失败，请在电脑检查。')
            if (turn.status === 'completed') {
                const text = turn.items.findLast(
                    (i) => i.type === 'agentMessage' && i.phase === 'final_answer',
                )?.text
                if (text?.trim())
                    return {
                        state: 'done',
                        plain: true,
                        activity: activity(turn.items),
                        text: privateDisplay(text) ?? '原会话已完成，完整结果请在电脑上查看。',
                    }
            }
        }
        if (Date.now() >= row.deadline) return fail('等待超时，任务仍可能执行。请在电脑核对，勿重复投递。')
        if (turn && row.state === 'native_wait')
            return { state: 'thinking', text: '原会话已收到，正在处理。需要审批请在电脑确认。' }
    }
}
