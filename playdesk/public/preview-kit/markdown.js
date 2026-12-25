// A small DOM-only Markdown subset. Never parse text as HTML or load embedded images.
function add(parent, tag, text) {
  const el = document.createElement(tag)
  if (text !== undefined) el.textContent = text
  parent.append(el)
  return el
}

function linkTarget(raw) {
  if (!/^https?:\/\//i.test(raw) || /[\s\\\x00-\x1f\x7f]/.test(raw)) return
  try {
    const url = new URL(raw)
    if (!url.username && !url.password && ['https:', 'http:'].includes(url.protocol)) return url.href
  } catch {}
}

const marks = { '**': 'strong', '__': 'strong', '*': 'em', '_': 'em', '~~': 'del' }
function inline(parent, text, depth = 0) {
  if (depth > 5) return parent.append(text)
  const tokens = /\\[\\`*_~[\]()|]|\x60+|!?\[|\*\*?|__?|~~/g
  let cursor = 0, hit
  while ((hit = tokens.exec(text))) {
    const [mark] = hit
    const start = hit.index
    const from = tokens.lastIndex
    let end, render
    if (mark.startsWith('\\')) {
      end = from
      render = () => parent.append(mark[1])
    } else if (mark === '[' || mark === '![') {
      const match = /^([^\]\n]{1,512})\]\(([^\s()]{1,2048}(?:\([^\s()]{0,512}\)[^\s()]{0,512})?)\)/.exec(text.slice(from, from + 3650))
      if (!match) continue
      end = from + match[0].length
      const href = mark === '[' && linkTarget(match[2])
      render = () => {
        if (!href) return parent.append(match[1])
        const a = add(parent, 'a', match[1])
        a.href = href
        a.target = '_blank'
        a.rel = 'noopener noreferrer nofollow'
        a.referrerPolicy = 'no-referrer'
      }
    } else {
      if ((mark === '_' || mark === '__') && /[a-z0-9]/i.test(text[start - 1] || '')) continue
      if (mark.length > 32) continue
      const next = text.slice(from, from + 8192).indexOf(mark)
      if (next <= 0) continue
      const content = text.slice(from, from + next)
      end = from + next + mark.length
      if (mark.startsWith('\x60')) render = () => add(parent, 'code', content)
      else {
        if (/^\s|\s$/.test(content)) continue
        render = () => inline(add(parent, marks[mark]), content, depth + 1)
      }
    }
    if (start > cursor) parent.append(text.slice(cursor, start))
    render()
    tokens.lastIndex = cursor = end
  }
  if (cursor < text.length) parent.append(text.slice(cursor))
}

const heading = /^ {0,3}(#{1,6})\s+(.+)$/
const fence = /^ {0,3}(\x60{3,}|~{3,})(.*)$/
const bullet = /^( *)([-+*]|\d{1,9}[.)])\s+(.+)$/
const quote = /^ {0,3}> ?/
const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/

function cells(line) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim())
}

function tableAt(lines, i) {
  const row = lines[i + 1]
  if (!row?.includes('|') || !lines[i].includes('|') || !/^[\s|:-]+$/.test(row)) return
  const columns = cells(row)
  if (columns.length <= 64 && columns.every(c => /^:?-{3,}:?$/.test(c)) &&
      cells(lines[i]).length === columns.length) return columns
}

function table(parent, lines, i, columns) {
  const scroll = add(parent, 'div')
  scroll.className = 'pk-scroll'
  scroll.tabIndex = 0
  const grid = add(scroll, 'table')
  function row(section, line, tag) {
    const tr = add(section, 'tr')
    const values = cells(line)
    columns.forEach((spec, k) => {
      const cell = add(tr, tag)
      if (spec.endsWith(':')) cell.className = spec.startsWith(':') ? 'pk-center' : 'pk-right'
      inline(cell, values[k] || '')
    })
  }
  row(add(grid, 'thead'), lines[i], 'th')
  const body = add(grid, 'tbody')
  i += 2
  while (lines[i]?.includes('|') && !fence.test(lines[i])) row(body, lines[i++], 'td')
  return i
}

function list(parent, lines, i, first, depth) {
  const indent = first[1].length
  const ordered = /^\d/.test(first[2])
  const group = add(parent, ordered ? 'ol' : 'ul')
  if (ordered) group.start = parseInt(first[2], 10)
  while (i < lines.length) {
    const item = bullet.exec(lines[i])
    if (!item || item[1].length !== indent || /^\d/.test(item[2]) !== ordered) break
    const li = add(group, 'li')
    inline(li, item[3])
    i++
    const nested = []
    while (i < lines.length && lines[i].startsWith(' '.repeat(indent + 1))) {
      nested.push(lines[i++].slice(indent + 1).replace(/^ /, ''))
    }
    if (nested.length) blocks(li, nested, depth + 1)
  }
  return i
}

function blocks(parent, lines, depth = 0) {
  if (depth > 10) return add(parent, 'p', lines.join('\n'))
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const code = fence.exec(line)
    const title = heading.exec(line)
    const columns = tableAt(lines, i)
    const item = bullet.exec(line)
    if (code) {
      const start = ++i
      while (i < lines.length) {
        const close = fence.exec(lines[i])
        if (close && close[1].startsWith(code[1]) && !close[2].trim()) break
        i++
      }
      const pre = add(parent, 'pre')
      pre.tabIndex = 0
      add(pre, 'code', lines.slice(start, i).join('\n'))
      i++
    } else if (title) {
      inline(add(parent, 'h' + title[1].length), title[2].replace(/\s#+$/, '').trimEnd())
      i++
    } else if (rule.test(line)) {
      add(parent, 'hr')
      i++
    } else if (quote.test(line)) {
      const quoted = []
      while (i < lines.length && quote.test(lines[i])) quoted.push(lines[i++].replace(quote, ''))
      blocks(add(parent, 'blockquote'), quoted, depth + 1)
    } else if (columns) {
      i = table(parent, lines, i, columns)
    } else if (item) {
      i = list(parent, lines, i, item, depth)
    } else {
      const start = i++
      while (i < lines.length && lines[i].trim() && !heading.test(lines[i]) && !quote.test(lines[i]) &&
        !fence.test(lines[i]) && !rule.test(lines[i]) && !bullet.test(lines[i]) && !tableAt(lines, i)) i++
      inline(add(parent, 'p'), lines.slice(start, i).join('\n'))
    }
  }
}

export function renderMarkdown(container, text) {
  const root = document.createElement('div')
  root.className = 'pk-md'
  const value = String(text ?? '').replace(/\r\n?/g, '\n')
  // Preserve unusually large logs without building an unbounded DOM.
  if (value.length > 150000 || value.split('\n', 3001).length > 3000) add(root, 'p', value)
  else blocks(root, value.split('\n'))
  container.replaceChildren(root)
}
