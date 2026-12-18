import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { writeFileSync, renameSync } from 'node:fs'
import * as Lark from '@larksuiteoapi/node-sdk'
import { clientOptions, credentials } from '../src/feishu.ts'
import { appFile, dataDir } from '../src/config.ts'
import { Owner } from '../src/owner.ts'
import { pairingSession } from '../src/pairing.ts'

// 独立子进程只和本机向导使用匿名管道通信。错误只传固定状态，不打印 SDK 异常。
async function main() {
    if (!process.env.DORAEMON_APP || process.stdin.isTTY || process.stdout.isTTY) process.exit(1)
    process.umask(0o077)
    const lock = new DatabaseSync(join(dataDir, 'lock.sqlite'))
    try {
        lock.exec('begin exclusive')
    } catch {
        process.exit(2)
    }
    process.stdin.on('end', () => process.exit(1))
    const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
    const { appId, secret } = JSON.parse((await input.next()).value ?? '')
    if (!/^cli_\w+$/.test(appId) || typeof secret !== 'string' || !secret) process.exit(1)
    const owner = Owner.local(appId)
    if (owner.bound) process.exit(2)
    const options = clientOptions(appId, secret)
    const info = await new Lark.Client(options).request({ method: 'GET', url: '/open-apis/bot/v3/info/' })
    if (!info.bot?.open_id) process.exit(1)
    process.stdout.write('AUTHENTICATED\n')
    if ((await input.next()).value !== 'CONNECT') process.exit(1)
    // 使用与正式服务相同的钥匙串读取路径，确认用户允许访问后再提供配对码。
    try {
        if (credentials(appId).appSecret !== secret) process.exit(3)
    } catch {
        process.exit(3)
    }
    let pending: ReturnType<typeof pairingSession> | undefined
    const dispatcher = new Lark.EventDispatcher({ logger: options.logger }).register({
        'im.message.receive_v1': (event) => {
            const user = pending?.accept(event)
            if (!user) return
            try {
                const temp = appFile + '.' + process.pid
                writeFileSync(temp, 'FEISHU_APP_ID=' + appId + '\n', { flag: 'wx', mode: 0o600 })
                renameSync(temp, appFile)
                owner.bind(user)
                process.exit(0)
            } catch {
                process.exit(4)
            }
        },
    })
    const ws = new Lark.WSClient({
        ...options,
        onReady: () => {
            if (pending) return
            pending = pairingSession()
            process.stdout.write('PAIR ' + pending.code + '\n')
            setTimeout(() => process.exit(5), 900_000)
        },
        onError: () => process.exit(6),
    })
    await ws.start({ eventDispatcher: dispatcher })
}
main().catch(() => process.exit(1))
