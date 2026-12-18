import test from 'node:test'
import assert from 'node:assert/strict'
import { privateDisplay } from '../src/private-display.ts'
import { preview } from '../src/history.ts'
import { safe } from '../src/store.ts'
import { renderCard } from '../src/cards.ts'

test('技术回答默认完整展示，群聊继续严格过滤', () => {
    const answer = 'INFO `getReward` List<UUID> https://example.org/api\n\n' + '说明'.repeat(400)
    const turn = {
        id: 't',
        status: 'completed',
        items: [
            { type: 'userMessage', content: [{ type: 'text', text: '请检查' }] },
            { type: 'agentMessage', phase: 'final_answer', text: answer },
        ],
    }
    assert.equal(preview(turn).dialogue.answer, answer)
    assert.equal(safe(answer), false)
    const card = JSON.parse(renderCard({ state: 'done', plain: true, text: answer }))
    assert.match(card.body.elements[0].text.content, /example.org/)
})

test('敏感行与普通行分开处理，密钥、联系方式和本机用户名不外发', () => {
    const input = [
        '普通说明',
        'Authorization: Bearer example',
        'https://example.org/?access_token=hidden',
        'password:',
        'hidden',
        '邮箱 someone@example.org 电话 +86 13812345678',
        '/Users/sample/project/src',
        '结束',
    ].join('\n')
    const output = privateDisplay(input)!
    assert.match(output, /普通说明/)
    assert.match(output, /结束/)
    assert.match(output, /project\/src/)
    assert.doesNotMatch(output, /hidden|example|someone|sample|13812345678/)
    assert.equal(privateDisplay('说明\n-----BEGIN RSA PRIVATE KEY-----\nsecret-data'), undefined)
})

test('保留技术路径和记录 ID，跨行凭据在展示前过滤', () => {
    const path = 'https://example.org/api/student/student-schedule-reward/class/status'
    const id = 'abc12345-1234-4567-8123-123456789012'
    const text = path + '\n' + id + '\n' + '测'.repeat(148) + '密码是\n\nvalue-to-hide\n正常内容'
    const result = privateDisplay(text)!
    assert.ok(result.startsWith(path + '\n' + id))
    assert.ok(result.endsWith('正常内容'))
    assert.doesNotMatch(result, /value-to-hide/)
    assert.equal(privateDisplay('https://example.org/path?sig=example'), undefined)
})

test('本人和群聊保留技术讨论与业务编号，敏感表头和跨行赋值不泄漏', () => {
    const explanation =
        '需求 1000000001，记录 10000000011234，Token 刷新、密码校验和邮箱登录详见 https://example.org/doc'
    assert.ok(safe(explanation))
    assert.equal(privateDisplay(explanation), explanation)
    for (const privatePart of [
        '|姓名|密码|\n|---|---|\n|测试|hidden1|\n|测试|hidden2|',
        'access_token:\n\nhidden1',
        '{"password":"hidden1"}',
        'https://example.org/?token=hidden1',
    ]) {
        const output = privateDisplay([explanation, privatePart, '最后一段'].join('\n'))!
        assert.ok(output.startsWith(explanation))
        assert.ok(output.endsWith('最后一段'))
        assert.doesNotMatch(output, /hidden/)
        assert.match(output, /已脱敏/)
    }
})
