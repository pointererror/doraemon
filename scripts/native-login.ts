import { loginAgent } from '../src/login-agent.ts'
if (!process.env.DORAEMON_APP || !['on', 'off'].includes(process.argv[2])) process.exit(1)
loginAgent(process.argv[2] === 'on')
