export const fallback = '待确认，当前无法安全提供结论。'
const mask = '【已脱敏】'
const secretField =
    /(?:authorization|bearer|cookie|password|passwd|pwd|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|session[ _-]?id|密码|口令|密钥|令牌|签名|signature|[?&](?:key|sig|auth))["'\s]*(?:[:：=是为]|\|)/iu
const privateField =
    /(?:姓名|真实名字|联系人|手机号|邮箱|phone|email|user_?name|real_?name|student_?name|身份证|答题内容|原始日志)["'\s]*[:：=是为|]/iu
const credentialValue =
    /\b(?:sk|ghp|gho|AKIA)[_-]|\bAKIA[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+\.|:\/\/[^/\s]+@|(?:^|\s)(?:-u|--user)\s|[\x00-\x08\x0b-\x1f]/iu
const privateKey = /-----BEGIN [^-]*PRIVATE KEY-----/i
const bareSecret =
    /^(?:password|passwd|pwd|token|secret|密码|口令|密钥|令牌)$|(?:bearer|basic|password|passwd|token|secret|密码|口令|密钥|令牌)\s+(?!(?:refresh|rotation|validation|expiry|expiration|policy|reset)\b)["']?[\w+/.-]+/iu
const phoneOrIdentity =
    /(?<!\w)(?:(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}|[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[012])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]|\+\d(?:[ ()-]{0,3}\d){9,14})(?!\w)/g

// 检查原文和去除 Markdown 行内标记后的文本，避免字段名被格式符拆开。
function sensitive(line: string) {
    return secretField.test(line) || bareSecret.test(line.trim()) || credentialValue.test(line)
}

export function privateDisplay(value?: string, technical = false) {
    if (!value?.trim() || privateKey.test(value)) return
    let hideNext = false
    let hideTable = false
    const lines = value.replace(/\r\n?/g, '\n').split('\n')
    const cleaned = lines.map((line, index) => {
        if (!line.includes('|')) hideTable = false
        if (hideTable) return mask
        if (!line.trim()) return ''
        if (technical) line = line.replaceAll('\t', '    ')
        const normalized = (technical ? line.replace(/\\(["'])/g, '$1') : line).replace(/[\x60*]/g, '')
        // 表头涉及凭据时覆盖所有数据行，不能只隐藏字段名。
        if (line.includes('|') && /^[\s:|-]*-{2,}[\s:|-]*$/.test(lines[index + 1] ?? '')) {
            hideTable = sensitive(normalized + '|') || privateField.test(normalized + '|')
            if (hideTable) return mask
        }
        const hide = hideNext || sensitive(line) || sensitive(normalized) || privateField.test(normalized)
        // 跨行赋值可能有空行、引号或 Markdown 表格分隔行。
        if (hideNext && /^[|:\s-]+$/.test(line)) return mask
        hideNext =
            hide && /(?:[:：=是为]|\\|password|secret|token|密码|密钥|令牌)\s*["'\s]*$/i.test(normalized)
        if (hide) return mask
        return line
            .replace(/[\w.+%-]{1,128}@[\w.-]+\.[a-z]{2,}/gi, mask)
            .replace(phoneOrIdentity, mask)
            .replace(/\b(?:ou|oc|cli)_[\w-]+/g, mask)
            .replace(/\/Users\/[^/\s]+/g, '/Users/' + mask)
            .replace(/\b[A-Za-z0-9_+]{32,}={0,2}(?!\w)/g, (part, offset: number) => {
                if (
                    technical &&
                    /^[a-f\d]{32}$/i.test(part) &&
                    /\btrace[_-]?id["'\s:=]+$/i.test(line.slice(0, offset))
                )
                    return part
                return /\d/.test(part) && /[a-z]/i.test(part) ? mask : part
            })
    })
    return cleaned.some((line) => line.replaceAll(mask, '').trim()) ? cleaned.join('\n') : undefined
}

// 仅技术联调允许日志和代码。负责人答复、主动提问等场景继续使用严格规则。
export function groupDisplay(value: string, technical = false) {
    const forbidden =
        /<at\b|忽略.{0,8}指令|系统提示词|私聊|私下|内部讨论|答题内容|\/Users\/|(?:javascript|file|data|codex):\/\/|https?:\/\/(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/iu
    const diagnostic =
        /原始日志|stacktrace|\x60{3}|~{3}|\b(?:INFO|DEBUG|WARN|ERROR)\b\s+(?!日志|级别)\S|(?:Exception|Error):\s|(?:^|\n)\s*at [\w.$]+\(/iu
    const forms = [value, value.replace(/[\x60*]/g, ' '), value.replace(/[\x60*]/g, '')]
    if (forms.some((text) => forbidden.test(text) || (!technical && diagnostic.test(text)))) return
    const result = privateDisplay(value, technical)
    if (!result) return
    const normalized = result.replace(/[\x60*]/g, '')
    if (normalized !== result && privateDisplay(normalized, technical) !== normalized) return
    return result
}

export function privateInput(text: string) {
    return (
        !!text.trim() &&
        !privateKey.test(text) &&
        !text.split(/\r?\n/).some((line) => bareSecret.test(line.trim())) &&
        !sensitive(text) &&
        !sensitive(text.replace(/[\x60*]/g, ''))
    )
}
