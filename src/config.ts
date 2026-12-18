import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'

export const dataDir = join(homedir(), 'Library', 'Application Support', 'feishu-codex')
export const appFile = join(dataDir, 'app.env')

// 新安装把应用编号放在用户数据目录，原有项目继续读取 .env.local。
export function projectConfig(local = appFile, legacy = new URL('../.env.local', import.meta.url)) {
    return existsSync(local) ? pathToFileURL(local) : legacy
}

export function appIdForProject(override = process.env.FEISHU_APP_ID, file = projectConfig()) {
    let id = override
    if (id === undefined) {
        try {
            id = parseEnv(readFileSync(file, 'utf8')).FEISHU_APP_ID
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
    }
    if (!id || !/^cli_\w+$/.test(id)) throw Error('missing or invalid FEISHU_APP_ID')
    return id
}
