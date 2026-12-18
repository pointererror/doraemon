import { loginAgent } from './login-agent.ts'
import { Admin, attachAdmin } from './admin.ts'
import { Worker } from './worker.ts'
import { catalog } from './catalog.ts'
import { Preferences } from './preferences.ts'
import { RelayQueue, queueFile } from './relay.ts'
import { NativeQueue } from './native-queue.ts'
import { Owner } from './owner.ts'
import { Navigation } from './navigation.ts'
import { cardSender } from './cards.ts'
import * as Lark from '@larksuiteoapi/node-sdk'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { openStore } from './store.ts'
import { credentials, directory, parseEvent, receiveGroup, sender } from './feishu.ts'
import { personalAnswer, deliver } from './codex.ts'
import { PrivateChat, privateText } from './private-chat.ts'

async function main() {
    if (!process.stdout.isTTY && process.argv[2] !== '--admin') throw Error('interactive only')
    const menu = process.argv[2] === '--admin' && !!process.env.DORAEMON_APP
    if (menu) console.log('本机服务已加载')
    const store = openStore()
    const lock = new DatabaseSync(
        join(homedir(), 'Library', 'Application Support', 'feishu-codex', 'lock.sqlite'),
    )
    lock.exec('begin exclusive')
    process.on('exit', () => lock.close())
    const options = credentials()
    const client = new Lark.Client(options)
    const info = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info/' })
    if (!info.bot?.open_id) throw Error('identity')
    if (menu) console.log('机器人身份已确认')
    const owner = Owner.local(options.appId)
    const navigation = new Navigation()
    const reply = cardSender(client)
    let admin: Admin | undefined
    const args = process.argv.slice(2)
    const managed = args[0] === '--admin'
    if (managed) args.shift()
    const [mode, ...targets] = args
    if (managed && (mode !== '--all-local' || targets.length)) throw Error('admin requires owner')
    if (mode !== undefined) {
        const allLocal = mode === '--all-local' && targets.length === 0
        if (!owner.bound || (!allLocal && mode !== '--queue')) throw Error('invalid private mode')
        const relay = new RelayQueue(queueFile, true)
        const queue = new NativeQueue(relay, allLocal ? catalog : targets, reply)
        if (managed) {
            admin = new Admin({
                store,
                relay,
                queue,
                client,
                dir: join(homedir(), 'Library', 'Application Support', 'feishu-codex'),
                read: () => queue.readCatalog(),
            })
            if (menu) {
                attachAdmin(admin)
                const dashboard = admin
                const count = relay.db.prepare(
                    "SELECT count(*) AS n FROM relay WHERE state IN ('native_wait','native_running','native_returning')",
                )
                const report = () => {
                    const status = {
                        online: dashboard.online,
                        direct: dashboard.settings.private,
                        groups: dashboard.settings.groups,
                        started: dashboard.started,
                        active:
                            Number(count.get()?.n) +
                            store.jobs('queued', 'sending', 'injecting', 'desktop_wait', 'desktop_running')
                                .length,
                        attention: queue.needsAttention,
                        login: loginAgent(),
                    }
                    console.log('DORAEMON_STATUS ' + JSON.stringify(status))
                }
                process.stdout.on('error', () => process.exit(1))
                process.stdin.on('end', () => process.exit(0))
                setInterval(report, 2000)
            }
            const worker = new Worker(store, {
                members: (chat) => directory(client, chat),
                progress: reply,
                send: sender(client),
                deliver,
            })
            worker.enabled = () => !!admin?.settings.groups && !!admin.online
            worker.minutes = () => admin!.settings.minutes
            worker.memory = () => admin!.settings.memory
            setInterval(() => {
                if (worker.enabled()) worker.tick().catch(() => console.warn('group queue unavailable'))
            }, 1500)
        }
        if (allLocal) navigation.read = () => queue.readCatalog()
        navigation.native = queue
        navigation.preferences = new Preferences(
            join(homedir(), 'Library', 'Application Support', 'feishu-codex', 'private-navigation.json'),
        )
        setInterval(() => queue.tick().catch(() => console.warn('native read unavailable')), 3000)
    }
    let since = Infinity
    let chat: PrivateChat | undefined
    const dispatcher = new Lark.EventDispatcher({ logger: options.logger }).register({
        'card.action.trigger': (event: unknown) =>
            admin?.settings.private !== false && chat?.click(event)
                ? { toast: { type: 'info', content: '正在更新…' } }
                : { toast: { type: 'info', content: '请使用最新的私聊卡片。' } },
        'im.message.receive_v1': (event) => {
            if (admin?.settings.groups && Number(event.message?.create_time) >= since) {
                const m = parseEvent(event, info.bot.open_id)
                if (m) void receiveGroup(client, store, m, owner).catch(() => console.warn('群消息入队失败'))
            }
            if (admin?.settings.private === false) return
            const r = privateText(event, since)
            if (r && chat) chat.receive(r)
        },
    })
    const ws = new Lark.WSClient({
        ...options,
        onReady: () => {
            if (admin) admin.online = true
            if (chat) return
            since = Date.now()
            chat = new PrivateChat(store, {
                owner,
                navigation,
                independent: (question, report) => personalAnswer(undefined, question, report),
                requirement: personalAnswer,
                reply,
            })
            if (owner.bound) console.log('connected, owner bound')
            else process.stdout.write('connected, 15 min pairing: ' + chat.pairingCode + '\n')
        },
        onError: () => process.exit(1),
        onReconnecting: () => {
            if (admin) admin.online = false
        },
        onReconnected: () => {
            if (admin) admin.online = true
            console.log('reconnected')
        },
    })
    await ws.start({ eventDispatcher: dispatcher })
}
main().catch(() => {
    console.error('private startup failed')
    process.exit(1)
})
