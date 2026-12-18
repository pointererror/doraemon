import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { session } from './codex.ts'

export type Project = { id: string; name: string; roots: { path: string }[] }
export type Thread = {
    id: string
    name: string | null
    projectId: string | null
    cwd: string
    updatedAt: number
    sidebarProject?: string
}
export type Catalog = { projects: Project[]; threads: Thread[] }

// 迁移前的侧栏项目可能仅保存于桌面偏好中。只匹配已知项目，不改变原线程的 projectId。
function sidebar(projects: Project[]) {
    const mapping = new Map<string, string>()
    try {
        const state = JSON.parse(
            readFileSync(
                join(process.env.CODEX_HOME || join(homedir(), '.codex'), '.codex-global-state.json'),
                'utf8',
            ),
        )
        const aliases = Object.values(
            state['app-server-project-id-by-legacy-project-id-by-host'] ?? {},
        ) as Record<string, string>[]
        for (const [id, value] of Object.entries(state['thread-project-assignments'] ?? {})) {
            const legacy = (value as { projectId: string })?.projectId
            if (!legacy) continue
            const found = projects.filter(
                (p) => p.id === legacy || aliases.some((host) => host[legacy] === p.id),
            )
            if (found.length === 1) mapping.set(id, found[0].id)
        }
    } catch {
        /* 可选的本地侧栏映射缺失时，仍按索引和项目根目录匹配。 */
    }
    return mapping
}

// 只取当前账号的本地交互会话索引。禁止用首条消息或工作目录代替标题。
export async function catalog(): Promise<Catalog> {
    return session(async (rpc) => {
        async function pages(method: string, params: object) {
            const rows = []
            let cursor: string | null = null
            do {
                const page = await rpc(method, { ...params, cursor, limit: 100 })
                rows.push(...page.data)
                cursor = page.nextCursor
            } while (cursor)
            return rows
        }
        const projects = await pages('project/list', {})
        const extra = sidebar(projects)
        const threads = await pages('thread/list', {
            currentAccountOnly: true,
            useStateDbOnly: true,
            archived: false,
            sortKey: 'updated_at',
        })
        return {
            projects: projects.map(({ id, name, roots }) => ({ id, name, roots })),
            threads: threads
                .filter((t) => !t.parentThreadId && !t.attachedToThreadId && !t.ephemeral)
                .map(({ id, name, projectId, cwd, updatedAt }) => ({
                    id,
                    name,
                    projectId,
                    cwd,
                    updatedAt,
                    sidebarProject: extra.get(id),
                })),
        }
    })
}
export function projectOf(data: Catalog, t: Thread) {
    return (
        data.projects.find((p) => p.id === (t.projectId ?? t.sidebarProject)) ??
        data.projects.find((p) => p.roots.some((r) => r.path === t.cwd))
    )
}
// 本人私聊和本机工作台共享标题。仅替换敏感值，保留可搜索的业务名称和路径。
export function label(name: string | null) {
    if (!name?.trim()) return '未命名'
    return name
        .trim()
        .replace(
            /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
            '【已脱敏】',
        )
        .replace(/(\bbearer\s+)\S+/gi, '$1【已脱敏】')
        .replace(
            /((?:password|passwd|pwd|secret|token|api[_ -]?key|access[_ -]?key|authorization|cookie|密码|密钥|令牌|姓名|手机号|邮箱)["']?\s*[:：=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,，;；]+)/giu,
            '$1【已脱敏】',
        )
        .replace(
            /\b(?:sk[-_]|gh[pousr]_|AKIA)[\w-]{10,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|[\w.+%-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)/giu,
            '【已脱敏】',
        )
        .replace(/[\r\n\t]+/g, ' ')
}
