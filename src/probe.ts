import { session } from './codex.ts'
const threadId = process.env.CODEX_THREAD_ID
if (!threadId) throw Error('missing thread ID')
await session(async (rpc) => {
    const { config } = await rpc('config/read', {})
    console.log('MCP count', Object.keys(config.mcp_servers || {}).length)
    const { thread } = await rpc('thread/read', { threadId })
    console.log('metadata', thread.id === threadId)
    const page = await rpc('thread/turns/list', { threadId, itemsView: 'full', limit: 1 })
    console.log('history', page.data.length, page.data[0]?.status)
})
