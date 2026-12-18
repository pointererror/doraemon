import { fallback, groupDisplay } from './private-display.ts'
import * as Lark from '@larksuiteoapi/node-sdk'
import { execFileSync } from 'node:child_process'
import { renderPages } from './cards.ts'
import type { Owner } from './owner.ts'
import type { Store, Message, Job } from './store.ts'
import { appIdForProject } from './config.ts'

export function credentials(appId = appIdForProject()) {
    const appSecret = execFileSync(
        '/usr/bin/security',
        ['find-generic-password', '-a', appId, '-s', 'feishu-codex', '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    if (!appSecret) throw Error('missing secret')
    return clientOptions(appId, appSecret)
}

export function clientOptions(appId: string, appSecret: string) {
    return {
        appId,
        appSecret,
        loggerLevel: Lark.LoggerLevel.fatal,
        logger: { fatal() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {} },
    }
}
export function parseEvent(data: any, bot: string): Message | undefined {
    const { sender, message: m } = data
    if (
        !bot ||
        sender?.sender_type !== 'user' ||
        !sender.sender_id?.open_id ||
        m?.chat_type !== 'group' ||
        m.message_type !== 'text' ||
        !m.message_id ||
        !m.chat_id
    )
        return
    const mention = m.mentions?.find((a: any) => a.id?.open_id === bot)
    if (!mention?.key) return
    try {
        const raw = JSON.parse(m.content).text
        if (typeof raw !== 'string' || !raw.includes(mention.key)) return
        const mentions: Record<string, string> = {}
        for (const item of m.mentions ?? []) {
            if (item.key && item.key !== mention.key && raw.includes(item.key))
                mentions[item.key] = item.id?.open_id ?? ''
        }
        const text = raw.replaceAll(mention.key, '').trim()
        return {
            text,
            mentions,
            user: sender.sender_id.open_id,
            mid: m.message_id,
            chat: m.chat_id,
            parent: m.parent_id,
            root: m.root_id,
        }
    } catch {
        return
    }
}
// 仅按直接父消息 ID 取一条，不遍历群历史或递归读取其他引用。
async function readQuote(client: Lark.Client, chat: string, mid: string) {
    let timer: NodeJS.Timeout | undefined
    try {
        const result = await Promise.race([
            client.im.message.get({ path: { message_id: mid } }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error('timeout')), 8000)
            }),
        ])
        if (result.code !== 0) {
            console.warn('引用消息读取失败', result.code)
            return
        }
        const item = result.data?.items?.find((row) => row.message_id === mid && row.chat_id === chat)
        if (
            !item ||
            item.deleted ||
            item.msg_type !== 'text' ||
            item.sender?.sender_type !== 'user' ||
            !item.body?.content
        )
            return
        const body = JSON.parse(item.body.content)
        if (typeof body.text !== 'string') return
        let text: string = body.text
        for (const mention of item.mentions ?? []) if (mention.key) text = text.replaceAll(mention.key, '')
        return groupDisplay(text.trim(), true)
    } catch (error) {
        const code = (error as { response?: { data?: { code?: number } } })?.response?.data?.code
        console.warn('引用消息读取异常', Number.isInteger(code) ? code : 'unknown')
    } finally {
        clearTimeout(timer)
    }
}

// 只给新入队的群提问回执。表情请求独立执行，不阻塞事件确认或回答发送。
export async function receiveGroup(client: Lark.Client, store: Store, message: Message, owner?: Owner) {
    const parent = message.parent || message.root
    let revisions: string[] | undefined
    if (parent && !store.linked(parent)) {
        revisions = store.quoteBindings(message, owner)
        if (!revisions.length) return
        const quote = await readQuote(client, message.chat, parent)
        message = { ...message, quote: quote ?? null }
    }
    if (!store.receive(message, owner, revisions)) return
    try {
        const result = await client.im.messageReaction.create({
            path: { message_id: message.mid },
            data: { reaction_type: { emoji_type: 'GoGoGo' } },
        })
        if (result.code !== 0) console.warn('群提问表情回执失败', result.code)
    } catch (error) {
        console.warn('群提问表情回执异常', error instanceof Error ? error.name : 'unknown')
    }
}

export async function directory(client: Lark.Client, chat?: string) {
    const list: { id: string; name: string }[] = []
    const tokens = new Set<string>()
    let page_token: string | undefined
    do {
        const params = { page_token, page_size: 100 }
        const res = chat
            ? await client.im.chatMembers.get({
                  path: { chat_id: chat },
                  params: { ...params, member_id_type: 'open_id' },
              })
            : await client.im.chat.list({ params })
        if (res.code !== 0 || !res.data) throw Error('directory')
        for (const item of res.data.items ?? []) {
            const id = 'member_id' in item ? item.member_id : 'chat_id' in item ? item.chat_id : undefined
            if (id) list.push({ id, name: item.name || '未命名' })
        }
        page_token = res.data.has_more ? res.data.page_token : undefined
        if (res.data.has_more && (!page_token || tokens.has(page_token))) throw Error('incomplete directory')
        if (page_token) tokens.add(page_token)
    } while (page_token)
    return list
}

export function sender(client: Lark.Client) {
    return async (chat: string, j: Job, text: string, onPage?: (mid: string) => boolean) => {
        const failure = j.undelivered ? '未投递' : j.answerFailure
        const pending =
            j.notice === 'contact' || j.kind === 'clarify' || text === fallback || text.trim() === '待确认'
        const pages =
            j.kind === 'ask'
                ? ['']
                : renderPages({
                      state: failure ? 'failed' : pending ? 'notice' : 'done',
                      tone:
                          j.notice === 'hello'
                              ? 'blue'
                              : pending || j.undelivered || failure === '等待超时'
                                ? 'yellow'
                                : undefined,
                      title:
                          failure ??
                          (j.notice === 'contact'
                              ? '未发起提问'
                              : j.notice === 'hello'
                                ? '我在'
                                : j.notice === 'missing'
                                  ? '未读到引用'
                                  : j.kind === 'clarify'
                                    ? '请确认需求'
                                    : pending
                                      ? '待确认'
                                      : '答复完成'),
                      plain: true,
                      text,
                      phase: failure
                          ? j.undelivered || (failure === '等待超时' && !j.turn)
                              ? 'loading'
                              : 'working'
                          : undefined,
                      activity: j.kind === 'reply' && !pending ? (j.activity ?? '') : undefined,
                      elapsed: j.kind === 'reply' ? Date.now() - j.created : undefined,
                  })
        let first = ''
        for (const [index, content] of pages.entries()) {
            const mid = await sendPage(content, index)
            if (!first) first = mid
            if (pages.length > 1 && onPage && !onPage(mid)) throw Error('binding changed')
        }
        return first

        async function sendPage(content: string, index: number) {
            if (!index && j.kind === 'reply' && j.progressCard) {
                try {
                    const updated = await client.im.message.patch({
                        path: { message_id: j.progressCard },
                        data: { content },
                    })
                    if (updated.code === 0) return j.progressCard
                } catch (error) {
                    // 明确拒绝更新时单独回复。网络结果未知时避免发送两份答案。
                    const code = (error as { response?: { data?: { code?: number } } })?.response?.data?.code
                    if (!code) throw Error('unconfirmed card update')
                }
            }
            const r =
                j.kind === 'ask'
                    ? await client.im.message.create({
                          params: { receive_id_type: 'chat_id' },
                          data: {
                              receive_id: chat,
                              uuid: j.id,
                              msg_type: 'text',
                              content: JSON.stringify({
                                  text:
                                      '<at user_id="' +
                                      j.user +
                                      '">' +
                                      (j.contact ? '群成员' : '负责人') +
                                      '</at> ' +
                                      text,
                              }),
                          },
                      })
                    : await client.im.message.reply({
                          path: { message_id: j.mid! },
                          data: {
                              uuid: index ? j.id + '-p' + index : j.progressCard ? j.id + '-end' : j.id,
                              msg_type: 'interactive',
                              content,
                          },
                      })
            if (r.code !== 0 || !r.data?.message_id) throw Error('message failed')
            return r.data.message_id
        }
    }
}
