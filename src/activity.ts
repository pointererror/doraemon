// 仅汇总协议事件类型，工具参数、命令输出和模型中间消息均不进入飞书。
const labels = new Map([
    ['commandExecution', '执行命令'],
    ['mcpToolCall', '调用工具'],
    ['dynamicToolCall', '调用工具'],
    ['webSearch', '搜索资料'],
    ['fileChange', '编辑文件'],
    ['imageView', '查看图片'],
    ['collabAgentToolCall', '协作处理'],
])
export const refreshMs = 15000
export type Phase = 'received' | 'loading' | 'search' | 'tool' | 'execute' | 'approval' | 'input' | 'working'
export type Report = (summary: string, phase?: Phase) => void

export function currentPhase(items: { type: string; status?: string }[], wait?: string): Phase {
    if (wait === '等待审批') return 'approval'
    if (wait === '等待输入') return 'input'
    const active = items.findLast((item) => item.status === 'inProgress')
    switch (active?.type) {
        case 'webSearch':
            return 'search'
        case 'mcpToolCall':
        case 'dynamicToolCall':
            return 'tool'
        case 'commandExecution':
        case 'fileChange':
            return 'execute'
        default:
            return 'working'
    }
}
export function activity(items: { type: string }[]) {
    const counts = new Map<string, number>()
    for (const item of items) {
        const label = labels.get(item.type)
        if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    return Array.from(counts, ([name, n]) => (n === 1 ? name : name + ' × ' + n)).join(' · ')
}

// 过程卡片按序更新，最终结果等待最后一次更新结束。快速连续事件合并到最终摘要。
export function tracker(update: (summary: string, phase: Phase) => Promise<void>) {
    let summary = '',
        phase: Phase = 'loading',
        next = 0,
        finished = false
    let tail = Promise.resolve()
    let pending: NodeJS.Timeout | undefined
    function send(value: string, stage: Phase) {
        clearTimeout(pending)
        pending = undefined
        next = Date.now() + 2000
        tail = tail.then(() => update(value, stage)).catch(() => {})
    }
    // 心跳与事件共享串行队列，结束时等待最后一次更新，避免覆盖最终卡片。
    pending = setTimeout(() => send(summary, phase), 2000).unref()
    const timer = setInterval(() => {
        if (Date.now() >= next) send(summary, phase)
    }, refreshMs)
    timer.unref()
    return {
        report(value: string, stage: Phase = 'working') {
            if (finished || (summary === value && phase === stage)) return
            summary = value
            phase = stage
            const delay = next - Date.now()
            if (delay <= 0) send(value, stage)
            else pending ??= setTimeout(() => send(summary, phase), delay).unref()
        },
        get phase() {
            return phase
        },
        async finish() {
            finished = true
            clearInterval(timer)
            clearTimeout(pending)
            await tail
            return summary || undefined
        },
    }
}
