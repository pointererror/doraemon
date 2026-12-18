import { contactHelp, draftQuestion, resolveContact, type Person } from './contact.ts'
import { refreshMs } from './activity.ts'
import { groupDisplay, fallback } from './private-display.ts'
import type { CardPort } from './cards.ts'
import { advanceGroup, groupDesktop, type GroupDesktop } from './group-direct.ts'
import { Store, type Job, type Binding } from './store.ts'
export type Ports = {
    members?: (chat: string) => Promise<Person[]>
    progress?: CardPort
    deliver: (thread: string, id: string, text: string) => Promise<boolean>
    send: (chat: string, j: Job, text: string, onPage?: (mid: string) => boolean) => Promise<string>
}

export class Worker {
    store: Store
    ports: Ports
    advance = advanceGroup
    desktop: GroupDesktop = groupDesktop
    minutes = () => 30
    busy = false
    enabled = () => true
    memory = () => 1
    nextAttempt = new Map<string, number>()
    constructor(store: Store, ports: Ports) {
        this.store = store
        this.ports = ports
        // 已经开始外发的消息可能成功，重启后避免盲目重发。
        for (const j of store.jobs('sending', 'injecting'))
            store.save({ ...j, status: j.status === 'sending' ? 'uncertain' : 'available' })
    }
    async progress(j: Job, stage: string, summary?: string, phase: Job['phase'] = 'working') {
        const reply = this.ports.progress
        const current = () =>
            this.enabled() &&
            this.store.get(j.code)?.revision === j.revision &&
            this.store.job(j.id)?.status === j.status
        if (!reply || !current() || (!j.progressCard && j.status !== 'queued')) return
        const card = await reply(
            j.mid!,
            j.id + '-start',
            {
                state: phase === 'queued' ? 'queued' : 'thinking',
                phase: phase === 'queued' ? undefined : phase,
                text: stage,
                activity: summary,
                elapsed: Date.now() - j.created,
            },
            j.progressCard,
        ).catch(() => undefined)
        if (!card || !current()) return
        const first = !j.progressCard
        j.progressCard = card
        j.activity = summary
        j.phase = phase
        j.progressAt = Date.now()
        this.store.atomic(() => {
            if (!current()) return
            this.store.save(j)
            if (first) this.store.link(card, j.id)
        })
    }
    // 只信任绑定群的实时成员目录。模型拟好问题后再核对一次，防止同名成员替换。
    async checkContact(j: Job, b: Binding) {
        if (!j.contact || !this.ports.members) return '暂时无法核对群成员，本次未发送。'
        const people = await this.ports.members(b.chat).catch(() => undefined)
        if (!people) return '群成员查询失败，本次未发送。'
        const match = resolveContact(j.contact, b, people)
        if (!match.recipient) return match.error
        if (j.recipient && j.recipient !== match.recipient) return '群成员已变化，请直接 @ 对方重新提问。'
        j.recipient = match.recipient
        const duplicate = this.store
            .jobs('sending', 'waiting', 'uncertain')
            .some(
                (other) =>
                    other.kind === 'ask' &&
                    other.revision === j.revision &&
                    other.user === j.recipient &&
                    other.contact?.question === j.contact?.question,
            )
        if (duplicate) return '同一问题已发起或发送结果尚未确认，本次未重复发送。'
    }

    async prepareQuestion(b: Binding, j: Job) {
        if (j.status === 'queued') {
            const problem = await this.checkContact(j, b)
            if (problem) return problem
        }
        const result = await this.advance(
            this.store,
            b,
            j,
            j.text,
            this.desktop,
            this.minutes(),
            this.enabled,
            (stage, summary, phase) => this.progress(j, stage, summary, phase),
        )
        if (result === undefined || j.undelivered || j.answerFailure) return result
        const draft = draftQuestion(result)
        if (!draft) return '未能整理出安全、明确的问句，本次未发送。请写明要询问的具体问题。'
        const problem = await this.checkContact(j, b)
        if (problem || !j.recipient) return problem ?? contactHelp
        // 只有核验通过的任务才转成外发提问，复用原任务 UUID 和 waiting 回执链。
        j.kind = 'ask'
        j.user = j.recipient
        j.text = draft
        return draft + '（请引用此消息并 @机器人 回复）'
    }

    async contactReceipt(j: Job, ok: boolean) {
        if (
            !j.contact ||
            j.kind !== 'ask' ||
            !j.progressCard ||
            !this.ports.progress ||
            !this.enabled() ||
            this.store.get(j.code)?.revision !== j.revision
        )
            return
        await this.ports
            .progress(
                j.mid!,
                j.id + '-receipt',
                {
                    state: ok ? 'done' : 'failed',
                    title: ok ? '已发起提问' : '发送未确认',
                    plain: true,
                    text: ok ? '已在本群 @ 对方，等待引用回复。' : '请先核实群消息，勿重复发送。',
                    elapsed: Date.now() - j.created,
                },
                j.progressCard,
            )
            .catch(() => undefined)
    }
    // 收到答复后即使原会话繁忙也先更新代问卡，后续进度和最终回复单独引用成员的答复。
    async acknowledgeAnswer(j: Job) {
        if (!j.followUp || j.followUp.acknowledged || !this.ports.progress) return
        const ask = this.store.job(j.followUp.askId)
        if (!ask?.progressCard || ask.revision !== j.revision) return
        await this.ports
            .progress(
                j.mid!,
                j.id + '-received',
                {
                    state: 'done',
                    title: '已收到答复',
                    plain: true,
                    text: '对方已回复，后续处理请看该条回复下的消息。',
                    elapsed: j.created - ask.created,
                },
                ask.progressCard,
            )
            .catch(() => undefined)
        if (this.store.job(j.id)?.status !== 'queued') return
        j.followUp.acknowledged = true
        this.store.save(j)
    }

    async tick() {
        if (this.busy) return
        this.busy = true
        try {
            const running = this.store.jobs('desktop_wait', 'desktop_running')
            const claimed = new Set<string>()
            for (const j of [...running, ...this.store.jobs('queued', 'answered')]) {
                if (!this.enabled()) return
                if (this.store.job(j.id)?.status !== j.status) continue
                if ((this.nextAttempt.get(j.id) ?? 0) > Date.now()) continue
                const b = this.store.get(j.code)
                if (!b || b.state !== 'active' || b.revision !== j.revision) {
                    this.store.save({ ...j, status: j.result ? 'available' : 'cancelled' })
                    continue
                }
                if (j.status === 'answered') {
                    this.store.save({ ...j, status: 'injecting' })
                    try {
                        if (await this.ports.deliver(j.origin, j.id, j.result!)) {
                            if (this.store.job(j.id)?.status === 'injecting')
                                this.store.save({ ...j, status: 'delivered' })
                            this.nextAttempt.delete(j.id)
                            continue
                        }
                    } catch {
                        /* 未连接桌面时仍可用 MCP 查询。 */
                    }
                    if (this.store.job(j.id)?.status !== 'injecting') continue
                    this.store.save(j)
                    this.nextAttempt.set(j.id, Date.now() + 60000)
                    continue
                }
                let output = '请在消息中注明需求编号或唯一需求名称。'
                if (j.notice === 'contact') output = contactHelp
                if (j.notice === 'hello') output = '我在，有什么需要帮忙的？'
                if (j.notice === 'missing') output = '无法读取这条引用消息，请把原文粘贴到消息里并 @我。'
                if (j.kind === 'ask')
                    output = '【' + b.name + '】' + j.text + '（请直接引用此消息并 @机器人 回复）'
                if (j.kind === 'reply') {
                    if (j.followUp && j.status === 'queued') {
                        await this.acknowledgeAnswer(j)
                        if (!this.enabled() || this.store.job(j.id)?.status !== 'queued') continue
                    }
                    if (claimed.has(j.origin)) {
                        if (
                            j.status === 'queued' &&
                            j.text &&
                            (!j.progressAt || Date.now() - j.progressAt >= refreshMs)
                        )
                            await this.progress(
                                j,
                                '上一条任务仍在处理，轮到后会自动开始。',
                                undefined,
                                'queued',
                            )
                        continue
                    }
                    claimed.add(j.origin)
                    output = fallback
                    if (j.text) {
                        if (j.status === 'queued' && (!j.progressCard || j.phase === 'queued'))
                            await this.progress(j, '已接收', undefined, 'received')
                        if (!this.enabled() || this.store.get(j.code)?.revision !== j.revision) continue
                        try {
                            if (j.contact) {
                                const prepared = await this.prepareQuestion(b, j)
                                if (prepared === undefined) continue
                                output = prepared
                                if (!j.undelivered && !j.answerFailure && j.kind === 'reply')
                                    j.notice = 'contact'
                            } else {
                                let previous = j.previous
                                let prompt = j.text
                                const history = []
                                while (previous && history.length < this.memory()) {
                                    const prior = this.store.job(previous)
                                    if (
                                        prior?.kind !== 'reply' ||
                                        prior.status !== 'done' ||
                                        prior.answerFailure ||
                                        prior.undelivered ||
                                        prior.revision !== j.revision
                                    )
                                        break
                                    history.unshift({
                                        上次群提问: prior.text,
                                        上次引用: prior.quote,
                                        上次公开回答: prior.output,
                                    })
                                    previous = prior.previous
                                }
                                if (history.length)
                                    prompt = JSON.stringify({
                                        ...history.at(-1),
                                        更早问答: history.slice(0, -1),
                                        本次追问: j.text,
                                    })
                                const result = await this.advance(
                                    this.store,
                                    b,
                                    j,
                                    prompt,
                                    this.desktop,
                                    this.minutes(),
                                    this.enabled,
                                    (stage, summary, phase) => this.progress(j, stage, summary, phase),
                                )
                                if (result === undefined) continue
                                output = groupDisplay(result, true) ?? fallback
                            }
                        } catch {
                            console.warn('answer unavailable', j.id)
                        }
                    }
                }
                if (!this.enabled()) return
                if (
                    this.store.get(j.code)?.revision !== j.revision ||
                    this.store.job(j.id)?.status !== j.status
                )
                    continue
                this.store.save({ ...j, status: 'sending', output })
                try {
                    const mid = await this.ports.send(b.chat, j, output, (part) => {
                        if (!this.enabled() || this.store.get(j.code)?.revision !== j.revision) return false
                        if (part !== j.progressCard) this.store.link(part, j.id)
                        return true
                    })
                    this.store.atomic(() => {
                        this.store.save({ ...j, mid, output, status: j.kind === 'ask' ? 'waiting' : 'done' })
                        if (j.followUp && !j.undelivered && !j.answerFailure) {
                            const ask = this.store.job(j.followUp.askId)
                            if (ask?.status === 'available') this.store.save({ ...ask, status: 'delivered' })
                        }
                        if (j.kind !== 'clarify' && mid !== j.progressCard && !this.store.linked(mid))
                            this.store.link(mid, j.id)
                    })
                } catch {
                    this.store.save({ ...j, output, status: 'uncertain' })
                    console.warn('send unconfirmed', j.id)
                    await this.contactReceipt(j, false)
                    continue
                }
                await this.contactReceipt(j, true)
            }
        } finally {
            this.busy = false
        }
    }
}
