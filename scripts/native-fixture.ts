// 只验证本机窗口和生命周期，隔离真实身份、数据库与消息发送。
import { realpathSync } from 'node:fs'
import { attachAdmin } from '../src/admin.ts'
const dir = process.argv[2]
if (!dir || !dir.includes('Doraemon-test-')) throw Error('invalid test directory')
if (realpathSync(process.cwd()) !== realpathSync(dir) || !process.argv[1].startsWith('/'))
    throw Error('unexpected launch directory')
const started = Date.now()
const settings = { private: true, groups: true, minutes: 30, memory: 1 }
const groups = ['示例群 A', '示例群 B', '示例群 C', '示例群 D', '示例群 E']
const titles = [
    '列表排序需求',
    '文件进度同步',
    '导出格式设置',
    '界面主题配置',
    '飞书机器人交互优化',
    '活动规则确认',
]
const projectNames = ['示例项目 A', '示例项目 B', '协作工具']
const tasks = [24, 22, 17, 21, 16, 18, 12, 8, 12, 14, 17, 8, 9, 10].flatMap((count, day) =>
    Array.from({ length: count }, (_, i) => {
        const date = new Date(started)
        date.setDate(date.getDate() - day)
        date.setMinutes(Math.max(0, date.getMinutes() - i * 4))
        return {
            id: 'demo-' + day + '-' + i,
            channel: i % 2 ? '群聊' : '私聊',
            thread: i === 0 ? 'sample' : 'sample-' + (i % titles.length),
            code: 'demo',
            created: date.getTime(),
            state: i >= count - 2 - (day % 3) ? 'failed' : i === 1 ? 'delivered' : 'done',
        }
    }),
)
const snapshot = () => ({
    settings,
    online: true,
    started,
    bindings: [
        {
            code: 'demo',
            primary: true,
            chat: 'oc_test',
            thread: 'sample',
            state: 'active' as const,
            all: false,
            revision: 'test',
            readers: ['ou_test', 'ou_design'],
            owners: { 产品: 'ou_test', 前端: 'ou_design' },
        },
    ],
    tasks,
    autostart: false,
})
attachAdmin({
    async request(path, data) {
        switch (path) {
            case 'state':
                return snapshot()
            case 'catalog':
                return {
                    threads: titles.map((name, i) => ({
                        id: i ? 'sample-' + i : 'sample',
                        name,
                        project: 'p' + (i % 3),
                        updated: started / 1000 - i * 12500,
                    })),
                    projects: projectNames.map((name, i) => ({ id: 'p' + i, name })),
                }
            case 'chats':
                return groups.map((name, i) => ({ id: i ? 'oc_demo' + i : 'oc_test', name }))
            case 'members':
                if (data.chat === 'oc_demo1') {
                    return Array.from({ length: 300 }, (_, i) => ({
                        id: 'ou_member_' + String(i).padStart(6, '0'),
                        name: i < 2 ? '同名成员' : '测试成员 ' + i,
                    }))
                }
                if (data.chat === 'oc_demo2') {
                    await new Promise((resolve) => setTimeout(resolve, 450))
                    return [{ id: 'ou_delayed', name: '延迟返回成员' }]
                }

                return [
                    { id: 'ou_test', name: '示例成员甲' },
                    { id: 'ou_design', name: '示例成员乙' },
                ]
            case 'preview':
                return {
                    loaded: true,
                    dialogue: {
                        question: '列表按创建时间排序吗？',
                        answer: '按最新创建时间倒序排列。',
                    },
                }
            case 'result':
                return { text: '已完成', state: 'done' as const, elapsed: 1200 }
            case 'bind':
                if (
                    data.chat !== 'oc_demo1' ||
                    data.revision !== null ||
                    data.thread !== 'sample' ||
                    data.active !== false ||
                    data.readers.length !== 2 ||
                    data.owners['产品'] !== 'ou_member_000000'
                )
                    throw Error('scope')
                return true
            case 'settings':
                return settings
            default:
                throw Error('fixture')
        }
    },
})
process.stdin.on('end', () => process.exit())
setInterval(
    () =>
        console.log(
            'DORAEMON_STATUS ' +
                JSON.stringify({
                    online: true,
                    direct: true,
                    groups: true,
                    started,
                    active: 0,
                    attention: false,
                    login: false,
                }),
        ),
    250,
)
