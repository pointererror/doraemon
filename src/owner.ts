import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { member } from './store.ts'

// 只固定本应用内的 open_id。文件异常时拒绝访问，禁止重新抢占。
export class Owner {
    #file: string
    #app: string
    #digest?: string
    static local(app: string) {
        return new Owner(
            join(homedir(), 'Library', 'Application Support', 'feishu-codex', 'private-owner.sha256'),
            app,
        )
    }
    constructor(file: string, app: string) {
        this.#file = file
        this.#app = app
        try {
            const value = readFileSync(file, 'utf8')
            if (!/^[a-f0-9]{64}$/.test(value)) throw Error('invalid owner')
            this.#digest = value
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        }
    }
    get bound() {
        return !!this.#digest
    }
    #hash(user: string) {
        return createHash('sha256')
            .update(this.#app + '\0' + member.parse(user))
            .digest('hex')
    }
    matches(user: string) {
        return this.#digest === this.#hash(user)
    }
    bind(user: string) {
        const digest = this.#hash(user)
        writeFileSync(this.#file, digest, { flag: 'wx', mode: 0o600 })
        this.#digest = digest
    }
}
