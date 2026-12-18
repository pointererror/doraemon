import { tracker, type Report } from './activity.ts'
import { privateDisplay, privateInput } from './private-display.ts'
import type { Owner } from './owner.ts'
import type { Navigation } from './navigation.ts'
import type { CardPort, Feedback } from './cards.ts'
import { createHash, randomBytes } from 'node:crypto'
import { member, type Store } from './store.ts'

type Request = { user: string; chat: string; mid: string; text: string }
type Ports = {
    independent: (question: string, report: Report) => Promise<string>
    requirement: (thread: string, question: string, report: Report) => Promise<string>
    owner?: Owner
    navigation?: Navigation
    reply: CardPort
}
export function privateText(event: any, since: number): Request | undefined {
    const m = event?.message
    const user = event?.sender?.sender_id?.open_id
    if (
        event?.sender?.sender_type !== 'user' ||
        !member.safeParse(user).success ||
        m?.chat_type !== 'p2p' ||
        m.message_type !== 'text' ||
        !m.message_id ||
        !m.chat_id ||
        !(Number(m.create_time) >= since)
    )
        return
    try {
        const text = JSON.parse(m.content).text?.trim()
        if (text) return { user, chat: m.chat_id, mid: m.message_id, text }
    } catch {
        return
    }
}

// 首次配对后仅接受绑定身份的私聊。只在内存中保留最近对话和当前卡片。
export class PrivateChat {
    #store: Store
    #ports: Ports
    #pin = randomBytes(6).toString('hex')
    #expires = Date.now() + 15 * 60_000
    #owner?: { user: string; chat: string }
    #selected?: { code: string; revision: string }
    #history: { question: string; answer: string }[] = []
    #menu?: { card: string; mid: string }
    #pending = 0
    #tail = Promise.resolve()
    constructor(store: Store, ports: Ports) {
        this.#store = store
        this.#ports = ports
        if (ports.owner && ports.navigation) ports.navigation.browsing = true
        if (ports.owner?.bound) this.#pin = ''
    }
    get pairingCode() {
        return this.#pin
    }
    click(event: any) {
        const key = event?.action?.value?.navigation
        const menu = this.#menu
        if (
            !this.#owner ||
            this.#pending ||
            this.#owner.user !== event.operator?.open_id ||
            this.#owner.chat !== event.context?.open_chat_id
        )
            return false
        const card = event.context?.open_message_id
        if (typeof key !== 'string' || typeof card !== 'string') return false
        const receipt = /^(receipt|switch|open):([a-f0-9-]{36})$/.exec(key)
        if (receipt) {
            const target = this.#ports.navigation?.native?.receipt(receipt[2], card)
            if (!target) return false
            const text =
                receipt[1] === 'switch'
                    ? '最近会话'
                    : receipt[1] === 'open'
                      ? '打开任务会话 ' + target.thread
                      : '任务 ' + receipt[2]
            void this.receive({ ...this.#owner, text, mid: 'action:' + key }, { mid: target.mid, card })
            return true
        }
        if (!menu || menu.card !== card) return false
        const text = this.#ports.navigation?.action(key)
        if (!text) return false
        this.#menu = undefined
        void this.receive({ ...this.#owner, text, mid: 'action:' + key }, menu)
        return true
    }
    receive(r: Request, menu?: { card: string; mid: string }) {
        const binding = this.#ports.owner
        if (!this.#owner && binding?.bound) {
            if (!binding.matches(r.user)) return
            this.#owner = { user: r.user, chat: r.chat }
        }
        const pairing = !this.#owner
        if (pairing) {
            if (!this.#pin || Date.now() >= this.#expires || r.text !== '配对 ' + this.#pin) return
        } else if (r.user !== this.#owner?.user || r.chat !== this.#owner.chat || r.text.startsWith('配对 '))
            return
        const id = createHash('sha256')
            .update('private:' + r.mid)
            .digest('hex')
            .slice(0, 32)
        // 先占用消息 ID，重投或发送结果不确定时都不重复回复。
        if (!this.#store.db.prepare('insert or ignore into seen values(?)').run(r.mid).changes) return
        if (pairing) {
            binding?.bind(r.user)
            this.#owner = { user: r.user, chat: r.chat }
            this.#pin = ''
        }
        const nav = this.#ports.navigation
        if (nav && r.text === '停止') {
            return nav
                .stop()
                .then((result) => this.#ports.reply(r.mid, id, result))
                .catch(() => console.warn('stop reply failed'))
        }
        const started = Date.now()
        const queued = this.#pending++ > 0
        const question = !menu && !pairing && r.text !== '独立聊天' && !r.text.startsWith('切换需求')
        const thinking: Feedback = { state: 'thinking', phase: 'received', text: '收到啦，正在准备处理…' }
        // 先反馈，再排队。卡片发送和更新按单条消息串行，避免慢请求覆盖最终答案。
        const initial =
            question || queued
                ? this.#ports
                      .reply(
                          r.mid,
                          id,
                          queued
                              ? { state: 'queued', text: '已收到，正在等待上一条消息处理完成。' }
                              : thinking,
                      )
                      .catch(() => undefined)
                : undefined
        this.#tail = this.#tail
            .then(async () => {
                const card = menu?.card ?? (await initial)
                if (queued && question && card)
                    await this.#ports.reply(r.mid, id, thinking, card).catch(() => undefined)
                let result: Feedback
                try {
                    result = pairing
                        ? {
                              state: 'notice',
                              text: '本人账号已绑定。发送「项目」或「最近会话」浏览，发送「独立聊天」返回。',
                          }
                        : await this.#respond(r, id, started, card)
                } catch {
                    result = { state: 'failed', text: '暂时无法处理，请稍后重试。' }
                }
                const mode = nav?.browsing
                    ? 'Codex · 项目与会话'
                    : this.#selected
                      ? '需求 ' + this.#selected.code
                      : '独立聊天'
                const mid = menu?.mid ?? r.mid
                const delivered = await this.#ports.reply(
                    mid,
                    id,
                    { ...result, mode, elapsed: Date.now() - started },
                    card,
                )
                if (result.buttons && delivered) this.#menu = { mid, card: delivered }
            })
            .catch(() => console.warn('private reply unconfirmed'))
            .finally(() => {
                nav?.native?.posted(r.mid)
                this.#pending--
            })
        return this.#tail
    }
    #authorized(code: string, user: string) {
        const b = this.#store.get(code)
        return b?.state === 'active' && (this.#ports.owner?.matches(user) || b.readers.includes(user))
            ? b
            : undefined
    }
    async #respond(r: Request, id: string, started: number, card?: string): Promise<Feedback> {
        const nav = this.#ports.navigation
        if (nav) {
            if (r.mid.startsWith('action:')) {
                if (r.text.startsWith('任务 ')) return nav.recover(r.text.slice(3))
                if (r.text.startsWith('打开任务会话 ')) return nav.openTask(r.text.split(' ')[1])
            }
            const command = await nav.command(r.text)
            if (command) return command
            if (r.mid.startsWith('action:')) return { state: 'failed', text: '卡片已失效，请重新打开。' }
            if (nav.browsing && r.text !== '独立聊天' && !r.text.startsWith('切换需求')) {
                const progress = tracker(async (summary, phase) => {
                    if (card && !nav.native)
                        await this.#ports.reply(
                            r.mid,
                            id,
                            {
                                state: 'thinking',
                                text: '原会话正在处理…',
                                activity: summary,
                                phase,
                                elapsed: Date.now() - started,
                            },
                            card,
                        )
                })
                try {
                    return await nav.task(r.text, { id, card, mid: r.mid }, progress.report)
                } finally {
                    await progress.finish()
                }
            }
        }
        if (r.text === '独立聊天') {
            nav?.reset()
            this.#selected = undefined
            this.#history = []
            return { state: 'notice', text: '已进入新的独立聊天。' }
        }
        if (r.text.startsWith('切换需求')) {
            const code = /^切换需求\s+([\w.-]{2,80})$/.exec(r.text)?.[1]
            if (!code) return { state: 'failed', text: '请发送「切换需求 编号」。' }
            const b = this.#authorized(code, r.user)
            if (!b) return { state: 'failed', text: '需求不存在或未授权，当前对话未切换。' }
            if (nav?.native) {
                const opened = await nav.openTask(b.thread)
                if (opened.state !== 'failed') {
                    this.#selected = undefined
                    this.#history = []
                }
                return opened
            }
            nav?.reset()
            this.#selected = { code, revision: b.revision }
            this.#history = []
            return { state: 'notice', text: '已切换到需求 ' + code + '。' }
        }
        const target = this.#selected
        const current = () => (target ? this.#authorized(target.code, r.user) : undefined)
        const allowed = () => !target || current()?.revision === target.revision
        if (!allowed()) return { state: 'failed', text: '需求授权已变化，请重新切换或发送「独立聊天」。' }
        if (!privateInput(r.text)) return { state: 'failed', text: '请移除凭据后重试。' }
        const input = JSON.stringify({ 最近对话: this.#history, 当前问题: r.text })
        const progress = tracker(async (summary, phase) => {
            if (card && allowed())
                await this.#ports.reply(
                    r.mid,
                    id,
                    {
                        state: 'thinking',
                        text: '正在处理你的消息…',
                        activity: summary,
                        phase,
                        elapsed: Date.now() - started,
                    },
                    card,
                )
        })
        try {
            const result = target
                ? await this.#ports.requirement(current()!.thread, input, progress.report)
                : await this.#ports.independent(input, progress.report)
            const activity = await progress.finish()
            const text = privateDisplay(result)
            if (!allowed() || !text)
                return { state: 'failed', phase: 'working', activity, text: '暂时无法安全回答，请换个问题。' }
            this.#history.push({ question: r.text, answer: text })
            this.#history = this.#history.slice(-6)
            return { state: 'done', text, plain: true, activity: activity ?? '' }
        } catch {
            const activity = await progress.finish()
            return { state: 'failed', phase: progress.phase, activity, text: 'AI 暂时不可用，请稍后重试。' }
        }
    }
}
