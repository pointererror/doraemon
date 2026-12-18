import { randomBytes } from 'node:crypto'
import { privateText } from './private-chat.ts'

// 向导只收本人发送的一次性配对消息，不启动问答、群聊或任务队列。
export function pairingSession(now = Date.now()) {
    const code = randomBytes(6).toString('hex')
    let consumed = false
    return {
        code,
        accept(event: unknown, time = Date.now()) {
            if (consumed || time >= now + 900_000) return
            const request = privateText(event, now)
            if (!request || request.text !== '配对 ' + code) return
            consumed = true
            return request.user
        },
    }
}
