import { marked, type Tokens } from 'marked'

const plain = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } })

function cellText(cell: Tokens.TableCell) {
    return cell.tokens
        .map((t) => (['codespan', 'strong', 'em'].includes(t.type) && 'text' in t ? t.text : t.raw))
        .join('')
}

function nativeTable(table: Tokens.Table) {
    const columns = table.header.map((cell, i) => ({
        name: 'c' + i,
        display_name: cellText(cell) || '列 ' + (i + 1),
        data_type: 'text',
        width: 'auto',
    }))
    const rows = table.rows.map((row) => Object.fromEntries(row.map((cell, i) => ['c' + i, cellText(cell)])))
    return { tag: 'table', columns, rows, page_size: 5, row_height: 'auto' }
}

// 只接受展示格式。不把回答中的飞书标签、图片或链接解释为交互指令。
export function answerElements(value: string) {
    const elements: object[] = []
    let tables = 0
    let markdown: string[] = []
    function flush() {
        if (!markdown.length) return
        const content = markdown.join('\n\n')
        elements.push(
            /[*_`]|^\s*(?:[-+]|\d+[.)]|#)\s/m.test(content) ? { tag: 'markdown', content } : plain(content),
        )
        markdown = []
    }
    for (const block of marked.lexer(value)) {
        if (block.type === 'space') continue
        const raw = block.raw.trimEnd()
        if (
            block.type === 'table' &&
            block.rows.length &&
            block.header.length <= 10 &&
            block.rows.length <= 100 &&
            tables < 3
        ) {
            flush()
            elements.push(nativeTable(block as Tokens.Table))
            tables++
        } else if (block.type === 'table') {
            flush()
            for (const row of (block as Tokens.Table).rows) {
                elements.push(
                    plain(row.map((cell, i) => cellText(block.header[i]) + '  ' + cellText(cell)).join('\n')),
                )
            }
        } else if (/[<>]|!\[|\]\s*[(\[]|\[.*?\]:|(?:https?|file|javascript|codex):/i.test(raw)) {
            flush()
            elements.push(plain(raw))
        } else {
            markdown.push(block.type === 'heading' ? '**' + block.text + '**' : raw)
        }
    }
    flush()
    return elements.length && elements.length <= 80 ? elements : [plain(value)]
}
