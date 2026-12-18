import { groupDisplay } from './private-display.ts'
import type { Binding } from './store.ts'

export type Person = { id: string; name: string }
export type Contact = { target: string; mentioned?: string; question: string }
export const contactHelp =
    '请指定一位本群成员和要问的问题，例如「帮我问一下前端，接口联调完了吗？」。不支持跨群、私发或提醒所有人。'
export const draftRules =
    '本群成员已明确请求向指定的一人代问。你只负责拟一句简短问句，服务会核对成员并发送。仅依据本轮提供的问题改写为第二人称，不加姓名、称呼、@、链接或其他信息。不得使用工具、发送消息或执行任何操作。仅输出 JSON {"question":"问句？"}。如涉及敏感信息或无法安全提问，输出 {}。'

function publicText(text: string) {
    return (
        text.length <= 500 &&
        !/[@＠<>&\r\n]|(?:https?|file|javascript):|已脱敏|所有人|全体成员|全员|私发|私聊|私信|跨群|其他群|另一个群|群发/i.test(
            text,
        ) &&
        groupDisplay(text) === text
    )
}

// 只匹配本条群消息开头的显式代问请求，收件人不由模型或引用内容指定。
export function contactRequest(
    text: string,
    mentions: Record<string, string> = {},
): Contact | 'invalid' | undefined {
    const command = text.match(
        /^(?:请\s*)?(?:(?:帮我|替我|麻烦你|帮忙)\s*)?(?:主动\s*)?(?:(?:问一下|问问|询问|问下|问)\s*([@＠]?)|([@＠]))\s*(.*)$/u,
    )
    if (!command) return
    const [, mark, at, body] = command
    if (
        !mark &&
        !at &&
        !/帮我|替我|帮忙|麻烦你|主动/.test(text.slice(0, text.length - body.length)) &&
        !/^(产品|前端|后端|测试)(负责人)?[，,：:\s]/.test(body)
    )
        return
    const match = body.match(
        /^([^\s，,：:？?！!。]{1,60}?)(?:一下)?(?:[，,：:\s]+|(?=问问|问一下|问下|有没有|是否|什么时候|能否|能不能))(.+)$/u,
    )
    if (!match) return 'invalid'
    if (at && text.startsWith(at) && !/^(?:一下\s*)?(?:问|确认|请教)/.test(match[2])) return
    const target = match[1]
    const question = match[2]
        .replace(/^一下\s*/u, '')
        .replace(/^(?:问问|问一下|问下|问)(?:他|她)?\s*/u, '')
        .trim()
    const mentioned = Object.hasOwn(mentions, '@' + target) ? mentions['@' + target] : undefined
    if (
        target === '未命名' ||
        !question ||
        !publicText(question) ||
        !publicText(target) ||
        /^(all|everyone|全部|全体)$/i.test(target) ||
        (target.startsWith('_user_') && !mentioned) ||
        Object.keys(mentions).length > (mentioned ? 1 : 0)
    )
        return 'invalid'
    return { target, mentioned, question }
}

export function resolveContact(contact: Contact, binding: Binding, people: Person[]) {
    const { target, mentioned } = contact
    const role = target.replace(/负责人$/, '')
    const byRole =
        !mentioned && (['产品', '前端', '后端', '测试'].includes(role) || Object.hasOwn(binding.owners, role))
    const id = mentioned || (byRole ? binding.owners[role] : undefined)
    if (byRole && !id) return { error: '该角色还没有配置负责人，请改用姓名或直接 @ 本群成员。' }
    const ids = new Set(people.filter((p) => (id ? p.id === id : p.name.trim() === target)).map((p) => p.id))
    if (ids.size > 1) return { error: '群里有多位同名成员，请重新提问并直接 @ 其中一位。' }
    const [recipient] = ids
    if (!recipient || !/^ou_[\w-]+$/.test(recipient))
        return { error: '未找到对应的本群成员，请核对姓名或直接 @ 对方。' }
    return { recipient }
}

export function draftQuestion(result: string) {
    try {
        const data = JSON.parse(result.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
        const question = typeof data?.question === 'string' ? data.question.trim() : ''
        if (Object.keys(data).length === 1 && publicText(question) && /^[^？?]+[？?]$/.test(question))
            return question as string
    } catch {
        /* 非约定格式不发送 */
    }
}
