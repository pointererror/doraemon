import { contactRequest, type Contact } from './contact.ts'
import type { Phase } from './activity.ts'
import { groupDisplay } from './private-display.ts'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Owner } from './owner.ts'

export const member = z.string().regex(/^ou_[\w-]+$/)
const label = z.string().trim().min(1).max(80)
export const requirement = z.string().regex(/^[\w.-]{2,80}$/)
export const permissions = { readers: z.array(member), owners: z.record(label, member) }
export const binding = {
    code: requirement,
    name: label,
    aliases: z.array(label),
    chat: z.string().regex(/^oc_[\w-]+$/),
    ...permissions,
}
const schema = z.object(binding)
export type Binding = z.infer<typeof schema> & {
    primary?: boolean
    all?: boolean
    thread: string
    project: string
    state: 'active' | 'paused' | 'archived'
    revision: string
}
export type Message = {
    mid: string
    chat: string
    user: string
    text: string
    parent?: string
    root?: string
    mentions?: Record<string, string>
    quote?: string | null
}
export type Job = {
    id: string
    kind: 'ask' | 'reply' | 'clarify'
    code: string
    revision: string
    origin: string
    user: string
    text: string
    mid?: string
    status: string
    result?: string
    previous?: string
    quote?: string
    notice?: 'hello' | 'missing' | 'contact'
    contact?: Contact
    recipient?: string
    followUp?: { askId: string; acknowledged?: boolean }
    answerFailure?: '等待超时' | '回答失败' | '回答中断'
    undelivered?: boolean
    progressCard?: string
    progressAt?: number
    phase?: Phase | 'queued'
    activity?: string
    promptHash?: string
    deadline?: number
    turn?: string
    output?: string
    created: number
}
export function safe(text: string) {
    return groupDisplay(text) === text
}
export function openStore() {
    process.umask(0o077)
    const dir = join(homedir(), 'Library', 'Application Support', 'feishu-codex')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return new Store(join(dir, 'bridge.sqlite'))
}
// 兼容旧绑定，读取时忽略已移除的模式和主题字段，不重写用户数据。
function readBinding(value: unknown): Binding {
    const { mode, topics, ...binding } = JSON.parse(String(value))
    return binding
}
export class Store {
    db: DatabaseSync
    constructor(path: string) {
        this.db = new DatabaseSync(path)
        this.db.exec(`pragma busy_timeout=5000;pragma journal_mode=WAL;
 create table if not exists bindings(code text primary key,value text);
 create table if not exists jobs(id text primary key,value text);
 create index if not exists job_status on jobs(json_extract(value,'$.status'));
 create table if not exists links(mid text primary key,job text);
 create table if not exists seen(mid text primary key);`)
    }
    atomic<T>(fn: () => T): T {
        this.db.exec('begin immediate')
        try {
            const value = fn()
            this.db.exec('commit')
            return value
        } catch (e) {
            this.db.exec('rollback')
            throw e
        }
    }
    bindings(): Binding[] {
        return this.db
            .prepare('select value from bindings')
            .all()
            .map((r) => readBinding(r.value))
    }
    put(b: Binding, replaceDefault = false) {
        if (!safe(b.name)) throw Error('invalid name')
        const old = this.get(b.code)
        if (
            old &&
            ((old.thread !== b.thread && !(replaceDefault && old.primary && b.primary)) ||
                old.chat !== b.chat)
        )
            throw Error('binding conflict')
        if (old && old.revision !== b.revision) {
            for (const j of this.jobs('waiting', 'queued', 'answered', 'desktop_wait', 'desktop_running')) {
                if (j.revision === old.revision)
                    this.save({ ...j, status: j.result ? 'available' : 'cancelled' })
            }
        }
        this.db.prepare('insert or replace into bindings values(?,?)').run(b.code, JSON.stringify(b))
    }
    get(code: string): Binding | undefined {
        const row = this.db.prepare('select value from bindings where code=?').get(code)
        if (row) return readBinding(row.value)
    }
    save(j: Job) {
        this.db.prepare('insert or replace into jobs values(?,?)').run(j.id, JSON.stringify(j))
    }
    job(id: string): Job | undefined {
        const row = this.db.prepare('select value from jobs where id=?').get(id)
        if (row) return JSON.parse(String(row.value))
    }
    jobs(...states: string[]): Job[] {
        return this.db
            .prepare(
                "select value from jobs where json_extract(value,'$.status') in (" +
                    states.map(() => '?').join(',') +
                    ") order by json_extract(value,'$.created'), rowid",
            )
            .all(...states)
            .map((r) => JSON.parse(String(r.value)))
    }
    ask(code: string, origin: string, role: string, text: string) {
        return this.atomic(() => {
            const b = this.get(code)
            const user = b?.owners[role]
            if (!b || b.state !== 'active' || !user || !member.safeParse(user).success || !safe(text))
                throw Error('denied')
            const existing = this.jobs('queued', 'sending', 'waiting', 'uncertain').find(
                (j) =>
                    j.kind === 'ask' &&
                    j.origin === origin &&
                    j.revision === b.revision &&
                    j.user === user &&
                    j.text === text,
            )
            if (existing) return existing.id
            const id = randomUUID()
            this.save({
                id,
                kind: 'ask',
                code,
                revision: b.revision,
                origin,
                user,
                text,
                status: 'queued',
                created: Date.now(),
            })
            return id
        })
    }
    link(mid: string, id: string) {
        this.db.prepare('insert into links values(?,?)').run(mid, id)
    }
    linked(mid?: string) {
        if (!mid) return
        const r = this.db.prepare('select job from links where mid=?').get(mid)
        if (r) return this.job(String(r.job))
    }
    // 读取外部消息前检查群、提问人和去重记录。读取完成后在入队事务中再次校验。
    quoteBindings(m: Message, owner?: Owner) {
        if (!member.safeParse(m.user).success || this.db.prepare('select 1 from seen where mid=?').get(m.mid))
            return []
        const root = this.linked(m.root)
        return this.bindings()
            .filter(
                (b) =>
                    b.chat === m.chat &&
                    b.state === 'active' &&
                    (!root || (root.kind === 'reply' && root.revision === b.revision)) &&
                    (owner?.matches(m.user) || b.all || b.readers.includes(m.user)),
            )
            .map((b) => b.revision)
    }
    receive(m: Message, owner?: Owner, quoteBindings?: string[]) {
        if (!member.safeParse(m.user).success) return
        return this.atomic(() => {
            if (this.db.prepare('select 1 from seen where mid=?').get(m.mid)) return
            const direct = this.linked(m.parent || m.root)
            const chain = direct ?? this.linked(m.root)
            const group = this.bindings().filter((b) => b.chat === m.chat)
            const all = group.filter((b) => b.state === 'active')
            // 已配对本人只免提问名单校验。群、绑定状态和指定负责人答复仍单独校验。
            const allowed = owner?.matches(m.user)
                ? all
                : all.filter((b) => b.all || b.readers.includes(m.user))
            if (!allowed.length && !chain) return
            this.db.prepare('insert into seen values(?)').run(m.mid)
            const normalized = [m.text, m.quote].join(' ').toLowerCase()
            const codes: string[] = normalized.match(/[a-z0-9_.-]+/g) ?? []
            // 已停用的需求不能回退到同群其他会话。
            const explicit = group.filter((b) => codes.includes(b.code.toLowerCase()))
            if (explicit.some((b) => b.state !== 'active')) return
            const named = (b: Binding) =>
                [b.name, ...b.aliases].some((a) => normalized.includes(a.toLowerCase()))
            const matches = explicit.length ? explicit : all.filter(named)
            if (!chain && !matches.length && group.some(named)) return
            const b = chain
                ? all.find((b) => b.revision === chain.revision)
                : matches.length === 1
                  ? matches[0]
                  : !matches.length
                    ? (all.find((x) => x.primary) ?? (all.length === 1 ? all[0] : undefined))
                    : undefined
            if (chain && !b) return
            if (chain?.kind === 'ask') {
                if (
                    explicit.some((x) => x.code !== chain.code) ||
                    chain.status !== 'waiting' ||
                    chain.mid !== (m.parent || m.root) ||
                    chain.user !== m.user ||
                    !safe(m.text)
                )
                    return
                // 群内代问的答复和续聊任务一起落库。MCP 发起的跨会话问题仍只回到发起会话。
                if (chain.contact) {
                    const id = randomUUID()
                    this.save({ ...chain, result: m.text, status: 'available' })
                    this.save({
                        id,
                        kind: 'reply',
                        code: chain.code,
                        revision: chain.revision,
                        origin: chain.origin,
                        user: m.user,
                        mid: m.mid,
                        text: chain.text,
                        quote: m.text,
                        followUp: { askId: chain.id },
                        status: 'queued',
                        created: Date.now(),
                    })
                    this.link(m.mid, id)
                    return
                }
                this.save({ ...chain, result: m.text, status: 'answered' })
                this.link(m.mid, chain.id)
                return
            }
            if (b && !allowed.includes(b)) return
            if (chain && explicit.some((x) => x.code !== chain.code)) return
            const target = b ?? allowed[0]
            if (!target) return
            if (quoteBindings && !quoteBindings.includes(target.revision)) return
            const quote =
                m.quote ?? (!m.text && direct?.kind === 'reply' ? (direct.quote ?? direct.text) : undefined)
            const notice =
                m.quote === null
                    ? 'missing'
                    : !m.text && !quote
                      ? m.parent || m.root
                          ? 'missing'
                          : 'hello'
                      : undefined
            const request = b && !notice && m.text ? contactRequest(m.text, m.mentions) : undefined
            const invalid = request === 'invalid'
            const id = randomUUID()
            this.save({
                id,
                kind: b && !notice && !invalid ? 'reply' : 'clarify',
                notice: invalid ? 'contact' : notice,
                contact: request && !invalid ? request : undefined,
                quote: b && !notice ? quote : undefined,
                code: target.code,
                revision: target.revision,
                origin: target.thread,
                user: m.user,
                previous: chain?.id,
                text: request
                    ? invalid
                        ? ''
                        : request.question
                    : !m.text && quote
                      ? '请只读回答引用的问题，不执行任何写操作。'
                      : (groupDisplay(m.text, true) ?? ''),
                mid: m.mid,
                status: 'queued',
                created: Date.now(),
            })
            if (b && !notice && !invalid) this.link(m.mid, id)
            return true
        })
    }
}
