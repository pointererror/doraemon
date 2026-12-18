import { directory } from './feishu.ts'
import { loginAgent } from './login-agent.ts'
import { createInterface } from 'node:readline'
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { Client } from '@larksuiteoapi/node-sdk'
import { type catalog, label, projectOf } from './catalog.ts'
import { historyPage, preview } from './history.ts'
import { desktopLoaded, type NativeQueue } from './native-queue.ts'
import { member, binding, type Store } from './store.ts'
import type { RelayQueue } from './relay.ts'

const prefs = z.object({
    private: z.boolean(),
    groups: z.boolean(),
    minutes: z.number().int().min(1).max(120),
    memory: z.number().int().min(0).max(5),
})
const edit = z.object({
    chat: binding.chat,
    thread: z.uuid(),
    revision: z.uuid().nullable(),
    all: z.boolean(),
    readers: z.array(member),
    owners: z.partialRecord(z.enum(['产品', '前端', '后端', '测试']), member),
    active: z.boolean(),
})
export type Settings = z.infer<typeof prefs>
type Ports = {
    store: Store
    relay: RelayQueue
    queue: NativeQueue
    client: Client
    dir: string
    read: typeof catalog
}
export class Admin {
    settings: Settings = { private: true, groups: true, minutes: 30, memory: 1 }
    online = false
    started = Date.now()
    ports: Ports
    #file: string
    constructor(ports: Ports) {
        this.ports = ports
        this.#file = join(ports.dir, 'admin-settings.json')
        try {
            this.settings = prefs.parse(JSON.parse(readFileSync(this.#file, 'utf8')))
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('invalid settings')
        }
        ports.queue.minutes = this.settings.minutes
    }
    async directory(chat?: string) {
        return directory(this.ports.client, chat)
    }
    async bind(raw: unknown) {
        const b = edit.parse(raw)
        const [groups, people, index] = await Promise.all([
            this.directory(),
            this.directory(b.chat),
            this.ports.read(),
        ])
        const t = index.threads.find((t) => t.id === b.thread)
        if (!t || !groups.some((g) => g.id === b.chat)) throw Error('scope')
        const ids = new Set(people.map((p) => p.id))
        for (const id of [...b.readers, ...Object.values(b.owners)]) if (!ids.has(id)) throw Error('member')
        const store = this.ports.store
        store.atomic(() => {
            const old = store.bindings().find((x) => x.chat === b.chat && x.primary && x.state !== 'archived')
            if ((old?.revision ?? null) !== b.revision) throw Error('stale')
            const code =
                old?.code ?? 'default-' + createHash('sha256').update(b.chat).digest('hex').slice(0, 16)
            const existing = store.get(code)
            if (
                !old &&
                existing &&
                (existing.state !== 'archived' || !existing.primary || existing.chat !== b.chat)
            )
                throw Error('conflict')
            store.put(
                {
                    code,
                    name: '群默认会话',
                    aliases: [],
                    primary: true,
                    chat: b.chat,
                    project: t.projectId ?? t.cwd,
                    thread: t.id,
                    state: b.active ? 'active' : 'paused',
                    revision: randomUUID(),
                    readers: b.all ? [] : b.readers,
                    all: b.all,
                    owners: b.owners,
                },
                true,
            )
        })
    }
    snapshot() {
        const { store, relay } = this.ports
        const bindings = store
            .bindings()
            .filter((b) => b.state !== 'archived')
            .map(({ chat, code, revision, state, thread, readers, owners, all, primary }) => ({
                chat,
                code,
                revision,
                state,
                thread,
                readers,
                owners,
                all,
                primary,
            }))
        const tasks = relay.db
            .prepare('SELECT job as id,thread,state,created FROM relay ORDER BY created DESC LIMIT 500')
            .all()
            .map((r) => ({ ...r, channel: '私聊' }))
        const group = store.db
            .prepare(
                `SELECT id,json_extract(value,'$.code') as code,json_extract(value,'$.status') as state,json_extract(value,'$.created') as created FROM jobs ORDER BY created DESC LIMIT 500`,
            )
            .all()
            .map((r) => ({ ...r, channel: '群聊' }))
        return {
            autostart: loginAgent(),
            online: this.online,
            started: this.started,
            settings: this.settings,
            bindings,
            tasks: [...tasks, ...group].sort((a: any, b: any) => b.created - a.created),
        }
    }
    async request(path: string, data: any) {
        const { store, read, queue } = this.ports
        if (path === 'state') return this.snapshot()
        if (path === 'chats') return this.directory()
        if (path === 'members') return this.directory(binding.chat.parse(data.chat))
        if (path === 'settings') {
            const next = prefs.parse(data)
            writeFileSync(this.#file + '.tmp', JSON.stringify(next), { mode: 0o600 })
            renameSync(this.#file + '.tmp', this.#file)
            this.settings = next
            queue.minutes = next.minutes
            return next
        }
        if (path === 'bind') {
            await this.bind(data)
            return true
        }
        if (path === 'unbind') {
            const b = store.get(z.string().parse(data.code))
            if (!b?.primary || b.revision !== data.revision) throw Error('stale')
            store.atomic(() => store.put({ ...b, state: 'archived', revision: randomUUID() }))
            return true
        }
        if (!['catalog', 'result', 'preview'].includes(path)) throw Error('route')
        const index = await read()
        if (path === 'catalog')
            return {
                projects: index.projects.map((p) => ({ id: p.id, name: label(p.name) })),
                threads: index.threads.map((t) => ({
                    id: t.id,
                    name: label(t.name),
                    project: projectOf(index, t)?.id,
                    updated: t.updatedAt,
                })),
            }
        if (path === 'result') {
            const r = await queue.recover(z.uuid().parse(data.job), index.threads)
            return { text: r.text, state: r.state, elapsed: r.elapsed }
        }
        if (path === 'preview') {
            const t = index.threads.find((t) => t.id === data.id)
            if (!t) throw Error('missing')
            const [page, loaded] = await Promise.all([
                historyPage(t.id, null),
                desktopLoaded(t).catch(() => false),
            ])
            return { loaded, dialogue: page.turn ? preview(page.turn).dialogue : null }
        }
        throw Error('route')
    }
}

// 管理命令只在父应用的管道中收发。按请求编号匹配乱序响应，错误不回显输入。
const command = z.object({
    id: z.uuid(),
    method: z.enum([
        'state',
        'chats',
        'members',
        'settings',
        'bind',
        'unbind',
        'catalog',
        'result',
        'preview',
    ]),
    data: z.record(z.string(), z.unknown()),
})
export async function handleCommand(admin: Pick<Admin, 'request'>, line: string) {
    let id: string | undefined
    try {
        if (Buffer.byteLength(line) > 512 * 1024) return
        const input = command.parse(JSON.parse(line))
        id = input.id
        const result = await admin.request(input.method, input.data)
        return { id, result }
    } catch (error) {
        if (!id) return
        const reason = error instanceof Error ? error.message : ''
        return {
            id,
            error: ['scope', 'member', 'stale', 'missing', 'conflict'].includes(reason) ? reason : 'failed',
        }
    }
}
export function attachAdmin(admin: Pick<Admin, 'request'>) {
    const input = createInterface({ input: process.stdin, terminal: false })
    input.on('line', async (line) => {
        const reply = await handleCommand(admin, line)
        if (reply)
            process.stdout.write(
                'DORAEMON_REPLY ' +
                    JSON.stringify(reply).replace(
                        /[\u0085\u2028\u2029]/g,
                        (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
                    ) +
                    '\n',
            )
    })
}
