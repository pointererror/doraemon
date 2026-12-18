import type { Report } from './activity.ts'
import { Preferences } from './preferences.ts'
import { historyPage, preview } from './history.ts'
import type { NativeQueue } from './native-queue.ts'
import type { Relay, Receipt } from './relay.ts'
import { Desktop } from './desktop.ts'
import { randomBytes } from 'node:crypto'
import { catalog, label, projectOf, type Project, type Thread, type Catalog } from './catalog.ts'
import type { Feedback } from './cards.ts'

type View = '项目' | '会话' | '最近会话' | '搜索结果'
const pageSize = 5
const notice = (text: string): Feedback => ({ state: 'notice', text })
const failed = (text: string): Feedback => ({ state: 'failed', text })
export class Navigation {
    preferences = new Preferences()
    #query = ''
    #restored = false
    desktop = new Desktop()
    native?: NativeQueue
    relay?: Relay
    history = historyPage
    #origin: View = '最近会话'
    #cursors: (string | null)[] = [null]
    #next?: string | null
    async status(t: Thread) {
        if (this.native && !this.native.authorized(t)) return '仅可浏览列表，未授权查看对话或发送任务。'
        if (this.native)
            return (await this.native.available(t))
                ? '原生队列可用，下一条消息将发送到原会话。'
                : '发送消息时将尝试后台加载。'
        return this.relay?.enabled(t)
            ? '本人私聊中转已开启，下一条消息将投递到这个原会话。'
            : this.desktop.status(t)
    }
    async stop() {
        if (this.native) return failed('原生队列任务请在电脑上检查或停止，本次未中断任何会话。')
        return this.relay?.cancel() ?? this.desktop.stop()
    }
    browsing = false
    read: () => Promise<Catalog>
    project?: Project
    thread?: Thread
    #created?: string
    #view?: View
    #page = 0
    #data?: Catalog
    #choices = new Map<string, string>()
    constructor(read = catalog) {
        this.read = read
    }
    reset() {
        this.preferences.remember()
        this.#restored = true
        this.#created = undefined
        this.browsing = false
        this.thread = undefined
        this.project = undefined
        this.#view = undefined
        this.#choices.clear()
    }
    action(key: string) {
        return this.#choices.get(key)
    }
    async task(text: string, receipt?: Receipt, report?: Report): Promise<Feedback> {
        const t = this.thread
        if (!t || this.#view) return failed('请先选择会话，或发送「独立聊天」。本条消息未发送。')
        const fresh = await this.read()
        if (
            this.#created !== t.id &&
            !fresh.threads.some((x) => x.id === t.id && x.cwd === t.cwd && x.projectId === t.projectId)
        )
            return failed('会话已变化，未发送。')
        if (this.native) return receipt ? this.native.enqueue(t, text, receipt) : failed('缺少回执，未发送。')
        if (this.relay && receipt) return this.relay.enqueue(t, text, receipt)
        return this.desktop.send(t, text, report)
    }
    #button(label: string, command: string) {
        const key = randomBytes(12).toString('hex')
        this.#choices.set(key, command)
        return { label, key }
    }
    #items() {
        const d = this.#data!
        if (this.#view === '项目') return d.projects
        const rows = d.threads.filter((t) => {
            if (this.#view === '会话') return projectOf(d, t)?.id === this.project?.id
            if (this.#view === '搜索结果')
                return [label(t.name), label(projectOf(d, t)?.name ?? null)].some((v) =>
                    v.toLowerCase().includes(this.#query),
                )
            return true
        })
        return rows.sort((a, b) => b.updatedAt - a.updatedAt)
    }
    #show(): Feedback {
        const items = this.#items()
        const pages = Math.max(1, Math.ceil(items.length / pageSize))
        this.#page = Math.max(0, Math.min(this.#page, pages - 1))
        const rows = items.slice(this.#page * pageSize, (this.#page + 1) * pageSize)
        const title = this.#view === '会话' ? label(this.project!.name) + ' · 会话' : this.#view
        this.#choices.clear()
        const lines = rows.map((item, i) => {
            const count =
                'roots' in item
                    ? this.#data!.threads.filter((t) => projectOf(this.#data!, t)?.id === item.id).length
                    : 0
            const detail =
                'roots' in item
                    ? count + ' 个会话'
                    : [
                          label(projectOf(this.#data!, item)?.name ?? '未归类'),
                          new Date(item.updatedAt * 1000).toLocaleString('zh-CN', {
                              month: 'numeric',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                              timeZone: 'Asia/Shanghai',
                          }),
                      ].join(' · ')
            return i + 1 + '. ' + label(item.name) + '\n' + detail
        })
        const buttons: NonNullable<Feedback['buttons']> = rows.map((item, i) => {
            const project = 'roots' in item
            const readOnly = !project && this.native && !this.native.authorized(item)
            return {
                ...this.#button(project ? '进入' : readOnly ? '权限' : '打开', '选择 ' + (i + 1)),
                row: lines[i],
                primary: !readOnly,
                locked: !!readOnly,
            }
        })
        if (this.#page > 0) buttons.push(this.#button('上一页', '上一页'))
        if (this.#page + 1 < pages) buttons.push(this.#button('下一页', '下一页'))
        if (this.#view === '最近会话')
            buttons.push(
                this.#button('按项目找', '项目'),
                this.#button('搜索', '搜索'),
                this.#button('任务记录', '任务记录'),
            )
        else {
            if (this.#view === '会话') buttons.push(this.#button('切换项目', '项目'))
            buttons.push(this.#button('最近会话', '最近会话'))
        }
        return {
            ...notice(
                [
                    title + ' · ' + (this.#page + 1) + '/' + pages,
                    ...lines,
                    rows.length ? '发送「选择 1」打开第一项。可发送「上一页」「下一页」。' : '暂无会话。',
                ].join('\n'),
            ),
            plain: !rows.length,
            subtitle: rows.length ? '仅本人可见' : '',
            title: title + ' · ' + (this.#page + 1) + '/' + pages,
            buttons,
        }
    }
    async #conversation(action: string): Promise<Feedback> {
        const t = this.thread
        if (!t) return notice('未选择项目会话。')
        this.#choices.clear()
        const back = this.#button('返回列表', '返回列表')
        if (!this.native?.authorized(t))
            return {
                ...notice('已选择「' + label(t.name) + '」。' + (await this.status(t))),
                plain: true,
                buttons: [back],
            }
        const ready = await this.native.available(t)
        const status = ready ? '原生队列可用' : '发送时按需后台加载'
        const cursors =
            action === '更早一轮' && this.#next
                ? [...this.#cursors, this.#next]
                : action === '更新一轮' && this.#cursors.length > 1
                  ? this.#cursors.slice(0, -1)
                  : action === '展开全文' || action === '收起'
                    ? this.#cursors
                    : [null]
        const buttons = []
        let dialogue: { question: string; answer: string } | undefined
        let body = '暂时无法读取对话，请刷新。'
        this.#next = null
        this.#cursors = cursors
        try {
            const page = await this.history(t.id, cursors.at(-1)!)
            this.#next = page.next
            const round = page.turn && preview(page.turn)
            dialogue = round?.dialogue
            body = round?.text ?? '暂无对话。'
            if (page.next) buttons.push(this.#button('更早一轮', '更早一轮'))
            if (cursors.length > 1) buttons.push(this.#button('更新一轮', '更新一轮'))
        } catch {
            /* 读取失败不发送原始异常 */
        }
        buttons.push(this.#button('刷新最新', '刷新最新'))
        buttons.push({ ...back, newRow: true }, this.#button('切换项目', '项目'))
        const where = cursors.length === 1 ? '最近一轮' : '往前 ' + (cursors.length - 1) + ' 轮'
        return {
            ...notice(where + ' · ' + status + '\n\n' + body),
            title: label(t.name),
            subtitle:
                label(this.project?.name ?? '未归类') +
                ' · ' +
                (ready ? '可续聊' : '发送时加载') +
                ' · ' +
                where,
            dialogue,
            tone: ready ? 'green' : 'blue',
            hint: !ready
                ? '浏览不会切换桌面。发送消息时将按需后台加载，接在最新一轮之后。'
                : cursors.length > 1
                  ? '正在查看历史，发送会接在最新一轮之后。'
                  : '直接输入即可继续此会话。',
            preview: true,
            buttons,
        }
    }
    async openTask(thread: string): Promise<Feedback> {
        const data = await this.read()
        const t = data.threads.find((t) => t.id === thread)
        if (!t || !this.native?.authorized(t)) return failed('该会话不可用。')
        this.#restored = true
        this.browsing = true
        this.#data = data
        this.#origin = '最近会话'
        this.#page = 0
        this.#view = undefined
        this.project = projectOf(data, t)
        this.preferences.remember(t)
        this.thread = t
        return this.#conversation('刷新最新')
    }
    async recover(job: string): Promise<Feedback> {
        if (!this.native) return failed('任务不可用。')
        const result = await this.native.recover(job, (await this.read()).threads)
        this.#choices.clear()
        return {
            ...result,
            buttons: [this.#button('重新获取回答', '任务 ' + job), this.#button('最近会话', '最近会话')],
        }
    }
    async command(text: string): Promise<Feedback | undefined> {
        if (text === '我的任务') text = '任务记录'
        // 旧版命令不作为开发任务投递。
        if (['收藏', '取消收藏', '收藏夹'].includes(text))
            return notice('请使用「最近会话」或「搜索 关键词」查找会话。')
        if (text === '前台打开会话' || text === '重新打开会话')
            return notice('请直接发送消息，投递时会按需后台加载。')
        // 重启后恢复上次会话，但不把第一条不明意图的文本静默投递。
        if (!this.#restored && this.native && this.preferences.hasLast && this.browsing) {
            const data = await this.read()
            const last = data.threads.find((t) => this.preferences.last(t) && this.native?.authorized(t))
            if (last) {
                this.#data = data
                this.thread = last
                this.project = projectOf(data, last)
                if (
                    !/^(当前会话|最近会话|首页|项目|搜索(?: .*)?|独立聊天|切换需求(?: .*)?|任务记录|重新获取回答|会话|刷新最新|新建会话)$/.test(
                        text,
                    )
                ) {
                    this.#restored = true
                    return {
                        ...(await this.#conversation('刷新最新')),
                        hint: '已恢复上次会话。刚才的消息未发送，确认目标后请重新输入。',
                    }
                }
            }
        }
        this.#restored = true
        if (text === '任务记录' || text === '重新获取回答') {
            if (!this.native) return failed('仅原生队列模式支持任务查询。')
            this.#choices.clear()
            const rows = this.native.tasks(
                (await this.read()).threads,
                text === '重新获取回答' ? this.thread?.id : undefined,
            )
            if (text === '重新获取回答' && this.thread) {
                const latest = rows.find((r) => r.thread.id === this.thread?.id)
                if (latest) return this.recover(latest.job)
            }
            return {
                ...notice(rows.length ? '只读取已有任务，不会再次执行。' : '暂无原会话任务。'),
                title: '任务记录',
                subtitle: '最近 5 条 · 只读查看',
                buttons: [
                    ...rows.map((r) => ({
                        ...this.#button('查看', '任务 ' + r.job),
                        row: label(r.thread.name) + '\n' + r.status,
                        primary: true,
                    })),
                    this.#button('最近会话', '最近会话'),
                ],
            }
        }
        if (text === '搜索' || text.startsWith('搜索 ')) {
            this.#query = text.slice(2).trim().toLowerCase()
            text = '搜索结果'
        }
        if (text === '首页') text = '最近会话'
        if (text === '返回列表' && this.thread) {
            this.preferences.remember()
            this.thread = undefined
            this.#view = this.#origin
            this.#data = await this.read()
            return this.#show()
        }
        if (
            text === '当前会话' ||
            (this.thread && ['更早一轮', '更新一轮', '刷新最新', '展开全文', '收起'].includes(text))
        ) {
            const t = this.thread
            if (
                t &&
                this.native &&
                !(await this.read()).threads.some(
                    (x) => x.id === t.id && x.cwd === t.cwd && x.projectId === t.projectId,
                )
            ) {
                this.#choices.clear()
                this.thread = undefined
                return failed('会话已变化，请刷新列表。')
            }
            return this.#conversation(text)
        }
        if (text === '新建会话') {
            if (this.native) return failed('原生队列模式仅可继续已授权的原会话。')
            if (!this.project) return failed('请先选择项目。')
            const p = (await this.read()).projects.find((p) => p.id === this.project?.id)
            if (!p || p.roots.length !== 1 || p.roots[0].path !== this.project.roots[0]?.path)
                return failed('项目目录不唯一或已变化，请在电脑上创建。')
            try {
                this.thread = await this.desktop.create(p)
                this.#created = this.thread.id
            } catch {
                return failed('桌面共享连接不可用或创建未确认，请在电脑上核对。')
            }
            this.#choices.clear()
            this.#view = undefined
            this.browsing = true
            return notice('已在桌面共享服务新建会话。')
        }
        if (
            text === '项目' ||
            text === '会话' ||
            text === '最近会话' ||
            text === '返回项目' ||
            text === '搜索结果'
        ) {
            this.preferences.remember()
            if (text === '会话' && !this.project) return failed('请先发送「项目」并选择项目。')
            this.browsing = true
            this.thread = undefined
            this.#created = undefined
            this.#view = undefined
            this.#choices.clear()
            if (text !== '会话') this.project = undefined
            this.#data = await this.read()
            this.#view = text === '返回项目' ? '项目' : text
            this.#page = 0
            if (text === '搜索结果' && !this.#query) {
                this.#view = undefined
                return {
                    ...notice('发送「搜索 关键词」，例如「搜索 联调」。只匹配可见的会话名和项目名。'),
                    title: '查找会话',
                    buttons: [this.#button('最近会话', '最近会话')],
                }
            }
            return this.#show()
        }
        if (text === '上一页' || text === '下一页') {
            if (!this.#view) return failed('请先发送「项目」或「最近会话」。')
            this.#page += text === '下一页' ? 1 : -1
            return this.#show()
        }
        const match = /^选择\s*(\d+)$/.exec(text)
        if (!match) return
        const n = Number(match[1])
        if (!this.#view || n < 1 || n > pageSize) return failed('请从当前列表选择。')
        const item = this.#items()[this.#page * pageSize + n - 1]
        if (!item) return failed('序号无效，请从当前列表选择。')
        const fresh = await this.read()
        if ('roots' in item) {
            const project = fresh.projects.find((p) => p.id === item.id)
            if (!project) return failed('项目已变化，请刷新列表。')
            this.project = project
            this.thread = undefined
            this.#data = fresh
            this.#view = '会话'
            this.#page = 0
            return this.#show()
        }
        const t = fresh.threads.find((t) => t.id === item.id)
        if (!t || t.cwd !== item.cwd || t.projectId !== item.projectId)
            return failed('会话已变化，请刷新列表。')
        this.project = projectOf(fresh, t)
        this.thread = t
        if (this.native?.authorized(t)) this.preferences.remember(t)
        this.#origin = this.#view
        this.#view = undefined
        return this.#conversation('刷新最新')
    }
}
