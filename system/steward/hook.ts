// Antigravity 生命周期 Hook：实现飞书轮中实时引导（PreInvocation / Stop 原子吸收）与同会话防重复外发（PreToolUse）。
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isDuplicateFeishuSend, safeJsonParse } from './protocol.ts'

export type SteerAttachment = {
  kind: 'image' | 'file'
  path: string
  name?: string
}

export type SteerFailedAttachment = {
  kind: 'image' | 'file'
  fileKey: string
  name?: string
  error: string
}

export type SteerEntry = {
  messageId: string
  text?: string
  quotedText?: string
  attachments?: SteerAttachment[]
  failedAttachments?: SteerFailedAttachment[]
  at?: number
}

// 用 POSIX rename 原子切走收件箱，避免和并发写入竞争或读到半行。
export function drainSteerInbox(steerFile: string, consumedFile = ''): SteerEntry[] {
  if (!steerFile || !existsSync(steerFile)) return []
  const draining = `${steerFile}.draining.${process.pid}.${Date.now()}`
  try {
    renameSync(steerFile, draining)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw err
  }

  let raw = ''
  try {
    raw = readFileSync(draining, 'utf8')
  } finally {
    try { rmSync(draining, { force: true }) } catch { /* ignore */ }
  }

  const entries: SteerEntry[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const obj = safeJsonParse<SteerEntry>(trimmed)
    if (obj && typeof obj === 'object') entries.push(obj)
  }

  if (entries.length && consumedFile) {
    const now = new Date().toISOString()
    const lines = entries.map(e => JSON.stringify({ messageId: e.messageId || '', consumedAt: now })).join('\n') + '\n'
    try { appendFileSync(consumedFile, lines, { mode: 0o600 }) } catch { /* ignore */ }
  }

  return entries
}

export function formatSteerEntries(
  entries: SteerEntry[],
  header = '[用户在执行中途发来实时引导，请立刻结合调整并在本轮最终回复中一并回应]',
): string {
  if (!entries.length) return ''
  const blocks = [header]
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const parts: string[] = []
    if (entries.length > 1) parts.push(`--- 引导 ${i + 1} ---`)
    if (e.quotedText) parts.push(`[被引用原消息]\n${e.quotedText}`)
    if (e.text) parts.push(e.text)
    if (e.attachments?.length) {
      parts.push('新附件已下载到本机（请用 read_file 查看）：\n' + e.attachments.map(a => `- [${a.kind}] ${a.path}`).join('\n'))
    }
    if (e.failedAttachments?.length) {
      parts.push(
        '以下新附件下载失败（你未看到内容，请如实告知用户，勿猜测）：\n' +
        e.failedAttachments.map(f => `- [${f.kind}] ${f.name || f.fileKey}: ${f.error}`).join('\n'),
      )
    }
    if (parts.length) blocks.push(parts.join('\n'))
  }
  return blocks.join('\n\n')
}

export function handleHookEvent(
  eventName: string,
  payload: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  if (!env.V4_STEWARD_ACTIVE) {
    if (eventName === 'PreToolUse') return { decision: 'allow' }
    if (eventName === 'Stop') return { decision: 'stop' }
    return {}
  }

  const steerFile = String(env.V4_STEWARD_STEER_FILE || '')
  const consumedFile = String(env.V4_STEWARD_CONSUMED_FILE || '')
  const chatId = String(env.V4_STEWARD_CHAT_ID || '')
  const messageId = String(env.V4_STEWARD_MSG_ID || '')
  const senderId = String(env.V4_STEWARD_SENDER_ID || '')

  if (eventName === 'PreInvocation') {
    const entries = drainSteerInbox(steerFile, consumedFile)
    if (!entries.length) return {}
    return {
      injectSteps: [{ userMessage: formatSteerEntries(entries) }],
    }
  }

  if (eventName === 'PreToolUse') {
    const toolCall = (payload.toolCall ?? {}) as { name?: string; args?: Record<string, unknown> }
    const toolName = String(toolCall.name || '')
    if (toolName === 'run_command') {
      const args = toolCall.args ?? {}
      const cmdLine = String(args.CommandLine || args.command || '')
      if (isDuplicateFeishuSend(cmdLine, { chatId, messageId, senderId })) {
        return {
          decision: 'deny',
          reason: '禁止向当前飞书会话重复调用 lark-cli 发消息：你的最终文字回复会自动更新到当前飞书卡片。发往其他群或联系他人不受限制。',
        }
      }
    }
    return { decision: 'allow' }
  }

  if (eventName === 'Stop') {
    const entries = drainSteerInbox(steerFile, consumedFile)
    if (entries.length) {
      return {
        decision: 'continue',
        reason: formatSteerEntries(
          entries,
          '[用户在你即将收尾时发来最新引导，请立刻结合处理并在最终回复中回应]',
        ),
      }
    }
    return { decision: 'stop' }
  }

  return {}
}

function readStdin(): Promise<string> {
  return new Promise(resolve => {
    let buf = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { buf += chunk })
    process.stdin.on('end', () => resolve(buf))
    process.stdin.on('error', () => resolve(buf))
  })
}

async function main() {
  const eventName = process.argv[2] || ''
  const raw = await readStdin()
  const payload = safeJsonParse<Record<string, unknown>>(raw) ?? {}
  let out: Record<string, unknown>
  try {
    out = handleHookEvent(eventName, payload, process.env)
  } catch {
    out = eventName === 'PreToolUse' ? { decision: 'allow' } : (eventName === 'Stop' ? { decision: 'stop' } : {})
  }
  process.stdout.write(JSON.stringify(out) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    const ev = process.argv[2] || ''
    const fallback = ev === 'PreToolUse' ? { decision: 'allow' } : (ev === 'Stop' ? { decision: 'stop' } : {})
    process.stdout.write(JSON.stringify(fallback) + '\n')
  })
}
