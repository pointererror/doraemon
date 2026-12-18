import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { appIdForProject } from '../src/config.ts'

test('仅从本地文件读取 App ID，外部配置优先且不改变进程环境', () => {
    const file = pathToFileURL(join(mkdtempSync(join(tmpdir(), 'feishu-config-')), '.env.local'))
    const saved = process.env.FEISHU_APP_ID
    try {
        delete process.env.FEISHU_APP_ID
        assert.throws(() => appIdForProject(undefined, file), /FEISHU_APP_ID/)
        writeFileSync(file, 'FEISHU_APP_ID=cli_local\nFEISHU_TEST_UNUSED=unused\n')
        assert.equal(appIdForProject(undefined, file), 'cli_local')
        assert.equal(process.env.FEISHU_APP_ID, undefined)
        assert.equal(process.env.FEISHU_TEST_UNUSED, undefined)
        assert.equal(appIdForProject('cli_override', file), 'cli_override')
        assert.throws(() => appIdForProject('invalid', file), /FEISHU_APP_ID/)
    } finally {
        if (saved !== undefined) process.env.FEISHU_APP_ID = saved
    }
})
