import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Thread } from './catalog.ts'

const schema = z.object({ pins: z.array(z.string()).optional(), last: z.string().optional() })
function fingerprint(t: Thread) {
    return createHash('sha256')
        .update(JSON.stringify([t.id, t.projectId, t.cwd]))
        .digest('hex')
}

// 仅保存会话与项目的组合摘要，目录变化后不自动恢复。
export class Preferences {
    #file?: string
    #state: z.infer<typeof schema> = {}
    constructor(file?: string) {
        this.#file = file
        if (file)
            try {
                this.#state = schema.parse(JSON.parse(readFileSync(file, 'utf8')))
            } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
                    console.warn('private preferences unavailable')
            }
    }
    #save(state: z.infer<typeof schema>) {
        if (this.#file) {
            const temp = this.#file + '.' + randomUUID()
            writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
            renameSync(temp, this.#file)
        }
        this.#state = state
    }
    last(t: Thread) {
        return this.#state.last === fingerprint(t)
    }
    get hasLast() {
        return !!this.#state.last
    }
    remember(t?: Thread) {
        const last = t && fingerprint(t)
        if (last !== this.#state.last) this.#save({ ...this.#state, last })
    }
}
