import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { personalAnswer } from '../src/codex.ts'
import { privateInput } from '../src/private-display.ts'

test('本人私聊允许长代码及链接，拦截明显凭据', () => {
    assert.equal(privateInput('请检查 https://example.org/test\n' + '<div>测试</div>'.repeat(100)), true)
    assert.equal(privateInput('检查 token 过期逻辑'), true)
    assert.equal(privateInput('password=example'), false)
    assert.equal(privateInput('{"access_token":"example"}'), false)
})

test('模拟 App Server 本人临时会话使用默认工具，支持编辑事件，审批请求不自动放行', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'personal-'))
    const path = join(dir, 'codex')
    const oldHome = process.env.HOME,
        oldBin = process.env.CODEX_BIN
    t.after(() => {
        if (oldHome === undefined) delete process.env.HOME
        else process.env.HOME = oldHome
        if (oldBin === undefined) delete process.env.CODEX_BIN
        else process.env.CODEX_BIN = oldBin
    })
    process.env.HOME = dir
    process.env.CODEX_BIN = path
    writeFileSync(
        path,
        `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') !== 'app-server --stdio') process.exit(1)
const emit = data => console.log(JSON.stringify(data))
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {method,params,id}=JSON.parse(line)
    if(id==null)return
    if(method==='thread/start'){
        if(params.sandbox || params.approvalPolicy || params.config || !params.ephemeral)process.exit(2)
        return emit({id,result:{thread:{id:'test',ephemeral:true}}})
    }
    emit({id,result:{}})
    if(method!=='turn/start')return
    if(params.input[0].text.includes('approval'))return emit({id:30,method:'item/commandExecution/requestApproval',params:{}})
    for(const type of ['commandExecution','fileChange','reasoning','mcpToolCall'])emit({method:'item/started',params:{item:{type,text:'hidden'}}})
    emit({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'完成'}}})
    emit({method:'turn/completed',params:{turn:{status:'completed'}}})
})
`,
        { mode: 0o700 },
    )
    const events: string[] = []
    const answer = await personalAnswer(undefined, 'test', (summary) => events.push(summary))
    assert.equal(answer, '完成')
    assert.equal(events.at(-1), '执行命令 · 编辑文件 · 调用工具')
    assert.doesNotMatch(events.join(' '), /hidden|reasoning/)
    await assert.rejects(personalAnswer(undefined, 'approval', () => {}))
})
