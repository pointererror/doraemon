import { existsSync } from 'node:fs'
import { z } from 'zod'
import { RelayQueue, queueFile } from '../src/relay.ts'

function run() {
    const [action, target, id, turn] = process.argv.slice(2)
    const thread = z.uuid().parse(target)
    if (!existsSync(queueFile)) return { empty: true }
    const queue = new RelayQueue(queueFile)
    try {
        if (action === 'peek') return queue.peek(thread) ?? { empty: true }
        const job = z.uuid().parse(id)
        if (action === 'claim') return queue.claim(job, thread) ?? { empty: true }
        if (action === 'sent' || action === 'busy' || action === 'uncertain' || action === 'denied') {
            return {
                ok: queue.report(job, thread, action, action === 'sent' ? z.uuid().parse(turn) : undefined),
            }
        }
        throw Error('invalid action')
    } finally {
        queue.db.close()
    }
}
try {
    console.log(JSON.stringify(run()))
} catch {
    console.error('relay command failed')
    process.exitCode = 1
}
