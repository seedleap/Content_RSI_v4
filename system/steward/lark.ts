// 飞书传输层：基于本机 lark-cli 的单长连接订阅、卡片发/改、附件拉取与引用展开。
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  extractMediaKeys, extractPlainText, normalizeEvent, safeJsonParse, sanitizeText, validMessageId,
  type IncomingEvent, type ReceiveEvent,
} from './protocol.ts'
import type { SteerAttachment, SteerFailedAttachment } from './hook.ts'

export type ReplyTarget = {
  chatId: string
  parentId?: string
  threadId?: string
}

export type DownloadedMedia = {
  downloaded: SteerAttachment[]
  failed: SteerFailedAttachment[]
}

export type QuotedMessage = {
  messageId: string
  messageType: string
  text: string
  attachments: SteerAttachment[]
  failedAttachments: SteerFailedAttachment[]
}

export type LarkClient = {
  identify: () => Promise<string>
  subscribe: (onEvent: (ev: IncomingEvent) => void, onConnected: () => void, onDisconnect: (reason: string) => void) => { close: () => void; pid: () => number | null }
  sendCard: (target: ReplyTarget, card: Record<string, unknown>, idempotencyKey: string) => Promise<string>
  patchCard: (messageId: string, card: Record<string, unknown>) => Promise<{ ok: boolean; rateLimited: boolean }>
  sendTextFallback: (target: ReplyTarget, text: string) => Promise<string>
  expandMergeForward: (messageId: string) => Promise<string>
  fetchQuoted: (ev: ReceiveEvent, mediaRoot: string) => Promise<QuotedMessage | null>
  downloadMedia: (messageId: string, messageType: string, content: string, mediaRoot: string) => Promise<DownloadedMedia>
}

export function resolveLarkBin(configured?: string): string {
  if (configured && configured.trim()) return configured.trim()
  const local = join(homedir(), '.local', 'bin', 'lark-cli')
  return existsSync(local) ? local : 'lark-cli'
}

// npm 包装脚本退出时可能遗留子订阅进程；识别官方 @larksuite/cli 包时直接启动内置原生二进制。
export function resolveSubscriberBin(command: string): string {
  if (!command.startsWith('/') || process.platform === 'win32') return command
  try {
    const entry = realpathSync(command)
    if (!entry.endsWith('/@larksuite/cli/scripts/run.js')) return command
    const base = dirname(dirname(entry))
    const meta = safeJsonParse<{ name?: string }>(readFileSync(join(base, 'package.json'), 'utf8'))
    if (meta?.name !== '@larksuite/cli') return command
    const native = join(base, 'bin', 'lark-cli')
    if (realpathSync(native) !== native || !lstatSync(native).isFile()) return command
    accessSync(native, constants.X_OK)
    return native
  } catch {
    return command
  }
}

function execLark(
  bin: string,
  args: string[],
  opts: { input?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = opts.timeoutMs ?? 25000
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: process.env,
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    let err = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      reject(new Error(`lark-cli 超时 (${timeoutMs}ms)`))
    }, timeoutMs)

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => { out += chunk })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => { err = (err + chunk).slice(-4000) })
    child.on('error', e => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const parsed = safeJsonParse<Record<string, unknown>>(out.trim()) ?? safeJsonParse<Record<string, unknown>>(err.trim())
      if (code !== 0) {
        const apiErr = (parsed?.error as Record<string, unknown> | undefined)?.message || parsed?.msg || err.trim() || `exit ${code}`
        const apiCode = (parsed?.error as Record<string, unknown> | undefined)?.code ?? parsed?.code
        reject(new Error(`${apiCode ? `[${apiCode}] ` : ''}${String(apiErr).slice(0, 240)}`))
        return
      }
      if (!parsed) {
        resolve({})
        return
      }
      if ((parsed.code !== undefined && parsed.code !== 0) || parsed.ok === false || parsed.error) {
        const apiErr = (parsed.error as Record<string, unknown> | undefined)?.message || parsed.msg || 'Feishu API rejected'
        const apiCode = (parsed.error as Record<string, unknown> | undefined)?.code ?? parsed.code
        reject(new Error(`${apiCode ? `[${apiCode}] ` : ''}${String(apiErr).slice(0, 240)}`))
        return
      }
      resolve(parsed)
    })
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(opts.input)
    }
  })
}

function createdFile(dir: string, prefix: string): string | null {
  try {
    const files = readdirSync(dir).filter(f => !f.startsWith('.') && (f === prefix || f.startsWith(prefix + '.')))
    if (files.length) return join(dir, files[0])
  } catch { /* ignore */ }
  return null
}

function cleanupPartials(dir: string, prefix: string) {
  try {
    for (const f of readdirSync(dir)) {
      if (f.startsWith('.' + prefix) && f.endsWith('.tmp')) rmSync(join(dir, f), { force: true })
    }
  } catch { /* ignore */ }
}

function sentId(json: Record<string, unknown>): string {
  const data = (json.data ?? json) as Record<string, unknown>
  const id = String(data.message_id || '')
  return validMessageId(id) ? id : ''
}

export function createLarkClient(
  opts: { larkBin: string; botOpenId?: string },
  log: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, meta?: Record<string, unknown>) => void,
): LarkClient {
  const bin = resolveLarkBin(opts.larkBin)
  let botOpenId = opts.botOpenId || ''

  async function identify(): Promise<string> {
    const json = await execLark(bin, ['api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot'])
    const bot = (json.bot || (json.data as Record<string, unknown> | undefined)?.bot || json.data) as Record<string, unknown> | undefined
    const found = String(bot?.open_id || '')
    if (!found) throw new Error('无法从 lark-cli 获取机器人 open_id')
    if (botOpenId && found !== botOpenId) throw new Error(`机器人身份不匹配（配置 ${botOpenId}，实得 ${found}）`)
    botOpenId = found
    return found
  }

  async function sendNative(target: ReplyTarget, msgType: 'interactive' | 'text', content: string, key: string): Promise<string> {
    const parent = target.parentId && validMessageId(target.parentId) ? target.parentId : ''
    const uuid = createHash('sha256')
      .update(JSON.stringify(['v4-steward', target.chatId, parent, target.threadId || '', msgType, key]))
      .digest('hex')
      .slice(0, 40)
    const base = '/open-apis/im/v1/messages'
    const args = ['api', 'POST', parent ? `${base}/${parent}/reply` : base, '--as', 'bot']
    if (!parent) args.push('--params', JSON.stringify({ receive_id_type: 'chat_id' }))
    args.push('--data', '-')
    const payload = parent
      ? { msg_type: msgType, content, uuid, reply_in_thread: Boolean(target.threadId) }
      : { msg_type: msgType, content, uuid, receive_id: target.chatId }
    const body = JSON.stringify(payload)

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const json = await execLark(bin, args, { input: body, timeoutMs: 25000 })
        const id = sentId(json)
        if (id) return id
      } catch (err) {
        log('WARN', '飞书发送尝试失败', { attempt, error: err instanceof Error ? err.message : String(err) })
      }
      if (attempt === 1) await new Promise(r => setTimeout(r, 1200))
    }
    return ''
  }

  async function sendCard(target: ReplyTarget, card: Record<string, unknown>, idempotencyKey: string): Promise<string> {
    return sendNative(target, 'interactive', JSON.stringify(card), idempotencyKey)
  }

  async function patchCard(messageId: string, card: Record<string, unknown>): Promise<{ ok: boolean; rateLimited: boolean }> {
    if (!validMessageId(messageId)) return { ok: false, rateLimited: false }
    const body = JSON.stringify({ content: JSON.stringify(card) })
    try {
      await execLark(bin, ['im', 'messages', 'patch', '--as', 'bot', '--message-id', messageId, '--data', '-'], { input: body, timeoutMs: 20000 })
      return { ok: true, rateLimited: false }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const rateLimited = /230429|frequency limit/i.test(msg)
      log('WARN', '飞书更新卡片失败', { messageId, rateLimited, error: msg })
      return { ok: false, rateLimited }
    }
  }

  async function sendTextFallback(target: ReplyTarget, text: string): Promise<string> {
    const clean = sanitizeText(text).slice(0, 3800).trim()
    if (!clean) return ''
    return sendNative(target, 'text', JSON.stringify({ text: clean }), `fallback:${clean.slice(0, 64)}:${Date.now()}`)
  }

  async function expandMergeForward(messageId: string): Promise<string> {
    if (!validMessageId(messageId)) return ''
    try {
      const json = await execLark(bin, ['im', '+messages-mget', '--as', 'bot', '--message-ids', messageId], { timeoutMs: 20000 })
      const data = (json.data ?? {}) as Record<string, unknown>
      const msgs = Array.isArray(data.messages) ? data.messages : []
      const first = msgs[0] as Record<string, unknown> | undefined
      const content = String(first?.content || '').trim()
      return content && content !== 'Merged and Forwarded Message' ? content : ''
    } catch (err) {
      log('WARN', '展开合并转发失败', { messageId, error: err instanceof Error ? err.message : String(err) })
      return ''
    }
  }

  async function downloadMedia(messageId: string, messageType: string, content: string, mediaRoot: string): Promise<DownloadedMedia> {
    const keys = extractMediaKeys(messageType, content)
    if (!keys.length) return { downloaded: [], failed: [] }
    const dir = join(mediaRoot, messageId.replace(/[^A-Za-z0-9_-]/g, '_'))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const downloaded: SteerAttachment[] = []
    const failed: SteerFailedAttachment[] = []

    for (let i = 0; i < keys.length; i++) {
      const item = keys[i]
      const safeName = item.name ? item.name.replace(/[^A-Za-z0-9._-]/g, '_') : `${item.kind}_${i + 1}`
      const timeoutMs = item.kind === 'image' ? 45000 : 120000
      let lastErr = ''
      let ok = false

      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          // 传 cwd: dir + 相对路径，满足 lark-cli 允许根目录限制。
          const json = await execLark(bin, [
            'im', '+messages-resources-download',
            '--as', 'bot',
            '--message-id', messageId,
            '--file-key', item.fileKey,
            '--type', item.kind,
            '--output', safeName,
          ], { cwd: dir, timeoutMs })
          const data = (json.data ?? json) as Record<string, unknown>
          const rawPath = String(data.path || data.output || '')
          const resolved = rawPath ? (rawPath.startsWith('/') ? rawPath : join(dir, rawPath)) : (createdFile(dir, safeName) || join(dir, safeName))
          downloaded.push({ kind: item.kind, path: resolved, name: item.name || safeName })
          ok = true
          break
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err)
          cleanupPartials(dir, safeName)
          log('WARN', '附件下载失败', { attempt, messageId, kind: item.kind, error: lastErr })
          if (attempt === 1) await new Promise(r => setTimeout(r, 1500))
        }
      }

      if (!ok) {
        failed.push({ kind: item.kind, fileKey: item.fileKey, name: item.name || safeName, error: lastErr.slice(0, 160) })
      }
    }
    return { downloaded, failed }
  }

  async function fetchQuoted(ev: ReceiveEvent, mediaRoot: string): Promise<QuotedMessage | null> {
    const targetId = ev.replyTo || (ev.rootId && ev.rootId !== ev.messageId ? ev.rootId : '')
    if (!validMessageId(targetId)) return null
    try {
      const json = await execLark(bin, ['api', 'GET', `/open-apis/im/v1/messages/${encodeURIComponent(targetId)}`, '--as', 'bot'], { timeoutMs: 15000 })
      const data = (json.data ?? {}) as Record<string, unknown>
      const items = Array.isArray(data.items) ? data.items : []
      const item = items[0] as Record<string, unknown> | undefined
      if (!item) return null
      const msgType = String(item.msg_type || 'text')
      const body = (item.body ?? {}) as Record<string, unknown>
      const rawContent = String(body.content || '')
      let text = msgType === 'merge_forward' ? await expandMergeForward(targetId) : ''
      if (!text) text = extractPlainText(msgType, rawContent, [], botOpenId)
      const { downloaded, failed } = await downloadMedia(targetId, msgType, rawContent, mediaRoot)
      return { messageId: targetId, messageType: msgType, text, attachments: downloaded, failedAttachments: failed }
    } catch (err) {
      log('WARN', '拉取引用消息失败', { targetId, error: err instanceof Error ? err.message : String(err) })
      return null
    }
  }

  function subscribe(
    onEvent: (ev: IncomingEvent) => void,
    onConnected: () => void,
    onDisconnect: (reason: string) => void,
  ) {
    let closed = false
    let proc: ChildProcess | null = null
    let backoffMs = 2000
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    const subBin = resolveSubscriberBin(bin)

    const start = () => {
      if (closed) return
      proc = spawn(subBin, [
        'event', '+subscribe', '--as', 'bot',
        '--event-types', 'im.message.receive_v1,im.message.recalled_v1',
        '--format', 'ndjson',
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

      const current = proc
      let notifiedConnected = false
      createInterface({ input: current.stdout!, crlfDelay: Infinity }).on('line', line => {
        if (!line.startsWith('{') || line.length > 2 * 1024 * 1024) return
        const parsed = safeJsonParse<Record<string, unknown>>(line)
        if (!parsed) return
        const ev = normalizeEvent(parsed)
        if (ev) onEvent(ev)
      })
      createInterface({ input: current.stderr!, crlfDelay: Infinity }).on('line', line => {
        if (!notifiedConnected && /(?:^|[\s\]])(?:Connected\.|connected to wss:\/\/)/i.test(line)) {
          notifiedConnected = true
          backoffMs = 2000
          onConnected()
        } else if (/error|fail|disconnect/i.test(line)) {
          log('WARN', 'lark-cli 订阅日志', { line: line.slice(0, 240) })
        }
      })

      const scheduleReconnect = (reason: string) => {
        if (closed || proc !== current) return
        proc = null
        onDisconnect(reason)
        const delay = backoffMs
        backoffMs = Math.min(30000, backoffMs * 2)
        log('WARN', '飞书长连接断开，准备重连', { reason, retryInMs: delay })
        reconnectTimer = setTimeout(start, delay)
      }

      current.once('error', err => scheduleReconnect(err.message))
      current.once('close', (code, sig) => scheduleReconnect(`code=${code ?? 'null'} sig=${sig ?? 'none'}`))
    }

    start()
    return {
      pid: () => proc?.pid ?? null,
      close: () => {
        closed = true
        if (reconnectTimer) clearTimeout(reconnectTimer)
        if (proc && !proc.killed) {
          try { proc.kill('SIGTERM') } catch { /* ignore */ }
        }
      },
    }
  }

  return { identify, subscribe, sendCard, patchCard, sendTextFallback, expandMergeForward, fetchQuoted, downloadMedia }
}
