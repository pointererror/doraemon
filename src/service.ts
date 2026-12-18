import { cardSender } from './cards.ts'
import { Owner } from './owner.ts'
import * as Lark from '@larksuiteoapi/node-sdk'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { openStore } from './store.ts'
import { Worker } from './worker.ts'
import { credentials, directory, parseEvent, receiveGroup, sender } from './feishu.ts'
import { deliver } from './codex.ts'

async function main() {
    const store = openStore()
    const lock = new DatabaseSync(
        join(homedir(), 'Library', 'Application Support', 'feishu-codex', 'lock.sqlite'),
    )
    lock.exec('begin exclusive')
    process.on('exit', () => lock.close())
    const options = credentials()
    const owner = Owner.local(options.appId)
    const client = new Lark.Client(options)
    const info = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info/' })
    const bot = info.bot?.open_id
    if (!bot) throw Error('bot identity')
    const worker = new Worker(store, {
        members: (chat) => directory(client, chat),
        progress: cardSender(client),
        deliver,
        send: sender(client),
    })
    const dispatcher = new Lark.EventDispatcher({ logger: options.logger }).register({
        'im.message.receive_v1': (event) => {
            const message = parseEvent(event, bot)
            if (message)
                void receiveGroup(client, store, message, owner).catch(() => console.warn('群消息入队失败'))
        },
    })
    const ws = new Lark.WSClient({
        ...options,
        onReady: () => console.log('connected'),
        onError: () => {
            console.error('connection failed')
            process.exit(1)
        },
    })
    await ws.start({ eventDispatcher: dispatcher })
    setInterval(() => worker.tick().catch(() => console.error('queue failure')), 1500)
}
main().catch(() => {
    console.error('startup failed: check running instance, keychain and bot configuration')
    process.exit(1)
})
