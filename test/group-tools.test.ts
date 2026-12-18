import test from 'node:test'
import assert from 'node:assert/strict'
import { groupRules } from '../src/codex.ts'
import { groupDisplay } from '../src/private-display.ts'
import { Store } from '../src/store.ts'

test('联调可展示 SQL、日志、异常栈和 Trace ID，主动联系仍限制', () => {
    const sample = [
        'ERROR 订单状态不匹配',
        'traceId=abc12345abc12345abc12345abc12345',
        'IllegalStateException: mismatch',
        '    at demo.Service.check(Service.java:12)',
        '```sql',
        'SELECT id FROM sample WHERE id = 1000000001;',
        '```',
    ].join('\n')
    assert.equal(groupDisplay(sample, true), sample)
    assert.equal(groupDisplay(sample), undefined)
    assert.equal(groupDisplay(sample + '\nAuthorization: Bearer hidden', true), sample + '\n【已脱敏】')
    assert.equal(groupDisplay('内部讨论', true), undefined)
})

test('群聊统一具备测试库联调指令，保留环境、写入范围和回查限制', () => {
    const policy = groupRules
    for (const phrase of [
        '直接执行',
        '仅使用本机可信测试配置',
        '仅询问方案',
        '提交后回查',
        '禁止删除',
        '生产数据库',
        '不得编辑文件',
        '禁止盲重试',
    ])
        assert.ok(policy.includes(phrase))
    assert.match(policy, /不得透露/)
})

test('技术群输入先脱敏再入队，原有成员检查不能绕过', () => {
    const store = new Store(':memory:')
    store.put({
        code: 'demo',
        chat: 'oc_demo',
        readers: ['ou_test'],
        owners: {},
        aliases: [],
        thread: 'demo',
        project: '/tmp',
        name: '联调',
        state: 'active',
        revision: 'one',
    })
    const message = {
        mid: 'demo',
        user: 'ou_test',
        chat: 'oc_demo',
        text: 'ERROR 测试\npassword=hidden\n查一下原因',
    }
    store.receive({ ...message, mid: 'other', user: 'ou_other' })
    store.receive(message)
    const jobs = store.jobs('queued')
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].text, 'ERROR 测试\n【已脱敏】\n查一下原因')
    store.db.close()
})
