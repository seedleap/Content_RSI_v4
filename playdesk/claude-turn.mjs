import { createReadStream, lstatSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

// A shell can move inside its project during a turn. Only map clean, local
// working directories. A historical scratch folder may already have been removed.
export function recordSubdir(root, dir) {
  if (dir === root) return ''
  if (typeof dir !== 'string' || !dir.startsWith(root + sep) || resolve(dir) !== dir || dir.includes('\0'))
    return null
  const suffix = dir.slice(root.length + 1)
  let current = root
  try {
    for (const part of suffix.split(sep)) {
      current = join(current, part)
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat) break
      if (!stat.isDirectory()) return null
    }
  } catch {
    return null
  }
  return suffix
}

const clean = (s) =>
  String(s || '')
    .replace(/\r\n?/g, '\n')
    .trim()
export function samePrompt(text, prompt) {
  return (
    clean(text) === clean(prompt) ||
    clean(String(text).replace(/<\/?pasted_content\b[^>]*>/gi, '')) === clean(prompt)
  )
}

function textOf(message) {
  const parts = message?.content
  if (typeof parts === 'string') return parts.trim()
  return Array.isArray(parts)
    ? parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim()
    : ''
}

// Hub history can truncate a long turn and omits stop_reason. Read only the bound
// session's new records. Never forward terminal text, reasoning, or tool contents.
export function followTurn({ cwd, prompt }, { internalSlot, sessionId, sentAt }, home) {
  if (!/^\d+$/.test(String(internalSlot)) || !/^[a-f0-9-]{36}$/i.test(sessionId) || !sentAt) return null
  const relative = join(
    '.claude-slot' + internalSlot,
    'projects',
    cwd.replace(/[^A-Za-z0-9]/g, '-'),
    sessionId + '.jsonl',
  )
  let offset = 0,
    matched = false,
    live = '',
    final = '',
    error = false
  function accept(line) {
    if (!/"type"\s*:\s*"(user|assistant)"/.test(line)) return
    let row
    try {
      row = JSON.parse(line)
    } catch {
      return
    }
    if (
      row.sessionId !== sessionId ||
      row.isSidechain ||
      row.isMeta ||
      row.isCompactSummary ||
      !(Date.parse(row.timestamp) >= sentAt) ||
      recordSubdir(cwd, row.cwd) === null
    )
      return
    if (row.type === 'user') {
      const text = textOf(row.message)
      if (!text) return
      if (matched && !final) throw new Error('原会话已有另一条新消息，请检查对话，未重复发送。')
      if (!final) matched = samePrompt(text, prompt)
    } else if (row.type === 'assistant' && matched && !final) {
      if (row.isApiErrorMessage) {
        error = true
        return
      }
      if (row.message?.model === '<synthetic>') return
      const text = textOf(row.message)
      if (text) live = text
      if (text && row.message.stop_reason === 'end_turn') final = text
    }
  }
  return async () => {
    try {
      const file = join(await realpath(home), relative)
      if ((await realpath(file)) !== file) return null
      const info = await stat(file)
      if (!info.isFile()) return null
      if (info.size < offset) return null
      if (info.size > offset) {
        const stream = createReadStream(file, { start: offset, end: info.size - 1 })
        const pending = []
        for await (const chunk of stream) {
          let start = 0,
            end
          while ((end = chunk.indexOf(10, start)) >= 0) {
            const part = chunk.subarray(start, end)
            const line = pending.length ? Buffer.concat([...pending, part]) : part
            pending.length = 0
            accept(line.toString('utf8'))
            offset += line.length + 1
            start = end + 1
          }
          // A partial final record is read again after the writer finishes the line.
          if (start < chunk.length) pending.push(chunk.subarray(start))
        }
      }
      return { matched, live, final, error }
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EACCES') return null
      throw err
    }
  }
}
