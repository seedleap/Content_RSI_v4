// 纯函数协议层：飞书事件归一化、白名单鉴权、文本与附件解析、命令与打断识别、卡片构造、stream-json 结算。
// 不含网络、文件或进程副作用，便于完整离线单测。

export const MAX_CARD_CHARS = 16000
export const VALID_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

export type Mention = {
  id: string
  key: string
  name: string
}

export type ReceiveEvent = {
  type: 'im.message.receive_v1'
  eventId: string
  messageId: string
  chatId: string
  chatType: string
  messageType: string
  content: string
  senderId: string
  senderType: string
  rootId: string
  replyTo: string
  threadId: string
  mentions: Mention[]
  createTimeMs: number
}

export type RecallEvent = {
  type: 'im.message.recalled_v1'
  eventId: string
  messageId: string
  chatId: string
  chatType: string
  recallTimeMs: number
}

export type IncomingEvent = ReceiveEvent | RecallEvent

export type StewardConfig = {
  botName: string
  botOpenId: string
  ownerOpenIds: string[]
  groups: string[]
  model: string
  effort: string
  workspaceDir: string
  larkBin: string
  agyBin: string
  maxMessageAgeMs: number
  coalesceMs: number
  coalesceMaxWaitMs: number
  patchIntervalMs: number
  turnIdleTimeoutMs: number
  turnTimeoutMs: number
  mediaRetentionHours: number
}

export type MediaKey = {
  kind: 'image' | 'file'
  fileKey: string
  name: string
}

export type AuthDecision =
  | { allow: true; scope: 'p2p' | 'group'; readOnly: boolean }
  | { allow: false; reason: string }

export type SlashCommand =
  | { name: 'new' | 'stop' | 'compact' | 'status' | 'help'; arg: string }
  | { name: 'model'; arg: string }

export function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== 'string') return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function validMessageId(id: unknown): id is string {
  return typeof id === 'string' && /^om_[A-Za-z0-9_-]{4,128}$/.test(id)
}

export function validChatId(id: unknown): id is string {
  return typeof id === 'string' && /^oc_[A-Za-z0-9_-]{4,128}$/.test(id)
}

function parseMentions(raw: unknown): Mention[] {
  if (!Array.isArray(raw)) return []
  return raw.map((x: Record<string, unknown>) => {
    const idObj = x?.id as Record<string, unknown> | string | undefined
    const id = typeof idObj === 'string' ? idObj : String(idObj?.open_id || idObj?.user_id || '')
    return {
      id,
      key: String(x?.key || ''),
      name: String(x?.name || ''),
    }
  })
}

// 兼容飞书 v2 原始事件包与 lark-cli 扁平化 NDJSON 输出。
export function normalizeEvent(raw: unknown): IncomingEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>

  if (r.header && r.event && typeof r.header === 'object' && typeof r.event === 'object') {
    const h = r.header as Record<string, unknown>
    const ev = r.event as Record<string, unknown>
    const eventType = String(h.event_type || '')
    if (eventType === 'im.message.recalled_v1') {
      const messageId = String(ev.message_id || '')
      if (!messageId) return null
      return {
        type: 'im.message.recalled_v1',
        eventId: String(h.event_id || ''),
        messageId,
        chatId: String(ev.chat_id || ''),
        chatType: String(ev.chat_type || ''),
        recallTimeMs: Number(ev.recall_time || h.create_time || Date.now()),
      }
    }
    if (ev.message && typeof ev.message === 'object') {
      const m = ev.message as Record<string, unknown>
      const s = (ev.sender ?? {}) as Record<string, unknown>
      const sid = (s.sender_id ?? {}) as Record<string, unknown>
      const messageId = String(m.message_id || '')
      const chatId = String(m.chat_id || '')
      if (!messageId || !chatId) return null
      return {
        type: 'im.message.receive_v1',
        eventId: String(h.event_id || ''),
        messageId,
        chatId,
        chatType: String(m.chat_type || ''),
        messageType: String(m.message_type || 'text'),
        content: String(m.content ?? ''),
        senderId: String(sid.open_id || sid.user_id || ''),
        senderType: String(s.sender_type || 'user'),
        rootId: String(m.root_id || ''),
        replyTo: String(m.parent_id || ''),
        threadId: String(m.thread_id || ''),
        mentions: parseMentions(m.mentions),
        createTimeMs: Number(m.create_time || h.create_time || Date.now()),
      }
    }
  }

  // lark-cli 扁平格式（可选包裹在 data 下）
  const d = r.data && typeof r.data === 'object' && ((r.data as Record<string, unknown>).message_id || (r.data as Record<string, unknown>).type)
    ? (r.data as Record<string, unknown>)
    : r
  const kind = String(d.type || r.type || r.event_type || 'im.message.receive_v1')
  const messageId = String(d.message_id || d.id || '')
  if (!messageId) return null

  if (kind === 'im.message.recalled_v1') {
    return {
      type: 'im.message.recalled_v1',
      eventId: String(d.event_id || r.event_id || ''),
      messageId,
      chatId: String(d.chat_id || ''),
      chatType: String(d.chat_type || ''),
      recallTimeMs: Number(d.recall_time || d.timestamp || Date.now()),
    }
  }

  if (kind !== 'im.message.receive_v1') return null
  const chatId = String(d.chat_id || '')
  if (!chatId) return null
  const sender = (d.sender ?? {}) as Record<string, unknown>
  return {
    type: 'im.message.receive_v1',
    eventId: String(d.event_id || ''),
    messageId,
    chatId,
    chatType: String(d.chat_type || ''),
    messageType: String(d.message_type || 'text'),
    content: String(d.content ?? ''),
    senderId: String(d.sender_id || sender.id || ''),
    senderType: String(d.sender_type || sender.sender_type || 'user'),
    rootId: String(d.root_id || ''),
    replyTo: String(d.reply_to || d.parent_id || ''),
    threadId: String(d.thread_id || ''),
    mentions: parseMentions(d.mentions),
    createTimeMs: Number(d.create_time || d.timestamp || Date.now()),
  }
}

export function shouldAccept(ev: ReceiveEvent, config: Pick<StewardConfig, 'botOpenId' | 'ownerOpenIds' | 'groups' | 'maxMessageAgeMs'>, nowMs = Date.now()): AuthDecision {
  if (!validMessageId(ev.messageId) || !validChatId(ev.chatId)) return { allow: false, reason: 'invalid_ids' }
  if (ev.senderType === 'bot') return { allow: false, reason: 'bot_sender' }
  if (config.botOpenId && ev.senderId === config.botOpenId) return { allow: false, reason: 'self_sender' }

  const maxAge = Number(config.maxMessageAgeMs || 0)
  if (maxAge > 0 && Number.isFinite(ev.createTimeMs) && nowMs - ev.createTimeMs > maxAge) {
    return { allow: false, reason: 'stale_message' }
  }

  const owners = new Set(config.ownerOpenIds.map(s => s.trim()).filter(Boolean))
  if (!owners.size) return { allow: false, reason: 'no_owners' }
  if (!owners.has(ev.senderId)) return { allow: false, reason: 'sender_not_owner' }

  if (ev.chatType === 'p2p') {
    return { allow: true, scope: 'p2p', readOnly: false }
  }

  if (ev.chatType === 'group') {
    const groups = new Set(config.groups.map(s => s.trim()).filter(Boolean))
    if (!groups.has(ev.chatId)) return { allow: false, reason: 'group_not_allowed' }
    const mentioned = Boolean(config.botOpenId) && ev.mentions.some(m => m.id === config.botOpenId)
    if (!mentioned) return { allow: false, reason: 'group_not_mentioned' }
    return { allow: true, scope: 'group', readOnly: true }
  }

  return { allow: false, reason: `unsupported_chat:${ev.chatType}` }
}

export function sessionKeyOf(ev: Pick<ReceiveEvent, 'chatType' | 'chatId' | 'threadId' | 'rootId' | 'messageId'>): string {
  if (ev.chatType === 'p2p') return `p2p:${ev.chatId}`
  const anchor = ev.threadId || ev.rootId || ev.messageId
  return `group:${ev.chatId}:${anchor}`
}

export function extractMediaKeys(messageType: string, content: string): MediaKey[] {
  const out: MediaKey[] = []
  const seen = new Set<string>()
  const add = (kind: 'image' | 'file', fileKey: unknown, name: unknown = '') => {
    const key = String(fileKey || '').trim()
    if (!key || seen.has(`${kind}:${key}`)) return
    seen.add(`${kind}:${key}`)
    out.push({ kind, fileKey: key, name: String(name || '').trim() })
  }

  const parsed = safeJsonParse<Record<string, unknown>>(content)
  if (parsed && typeof parsed === 'object') {
    if (parsed.image_key) add('image', parsed.image_key)
    if (parsed.file_key) add('file', parsed.file_key, parsed.file_name || '')
    const zh = parsed.zh_cn as Record<string, unknown> | undefined
    const en = parsed.en_us as Record<string, unknown> | undefined
    const blocks = Array.isArray(parsed.content)
      ? parsed.content
      : Array.isArray(zh?.content)
        ? zh.content
        : Array.isArray(en?.content)
          ? en.content
          : []
    for (const row of blocks) {
      if (!Array.isArray(row)) continue
      for (const node of row as Record<string, unknown>[]) {
        if (node?.image_key) add('image', node.image_key)
        if (node?.file_key) add('file', node.file_key, node.file_name || '')
      }
    }
    return out
  }

  const text = String(content || '')
  for (const m of text.matchAll(/\[Image:\s*([A-Za-z0-9_-]+)\]/g)) add('image', m[1])
  for (const m of text.matchAll(/\[(?:Media|File):\s*([A-Za-z0-9_-]+)\]/g)) add('file', m[1])
  for (const m of text.matchAll(/<(image|file|video|audio)\b([^>]*)\/?>/g)) {
    const tag = m[1]
    const attrs = m[2] || ''
    const keyM = /\bkey="([^"]+)"/.exec(attrs)
    const nameM = /\bname="([^"]+)"/.exec(attrs)
    const coverM = /\bcover_image_key="([^"]+)"/.exec(attrs)
    if (keyM) add(tag === 'image' ? 'image' : 'file', keyM[1], nameM ? nameM[1] : '')
    if (coverM) add('image', coverM[1])
  }
  if (!out.length && (messageType === 'image' || messageType === 'file' || messageType === 'media')) {
    return out
  }
  return out
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function extractPlainText(messageType: string, content: string, mentions: Mention[] = [], botOpenId = ''): string {
  let text = ''
  const parsed = safeJsonParse<Record<string, unknown>>(content)
  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.text === 'string') {
      text = parsed.text
    } else if (Array.isArray(parsed.content) || parsed.zh_cn || parsed.en_us) {
      const body = (Array.isArray(parsed.content) ? parsed : (parsed.zh_cn || parsed.en_us || {})) as Record<string, unknown>
      const lines: string[] = []
      if (body.title) lines.push(String(body.title))
      for (const row of Array.isArray(body.content) ? body.content : []) {
        if (!Array.isArray(row)) continue
        const parts: string[] = []
        for (const node of row as Record<string, unknown>[]) {
          if (node?.tag === 'text' && node.text) parts.push(String(node.text))
          else if (node?.tag === 'a' && (node.text || node.href)) {
            parts.push(node.href ? `${node.text || ''} (${node.href})`.trim() : String(node.text))
          } else if (node?.tag === 'at' && node.user_name) {
            parts.push(`@${node.user_name}`)
          }
        }
        if (parts.length) lines.push(parts.join(''))
      }
      text = lines.join('\n')
    } else if (messageType === 'image' || messageType === 'file' || messageType === 'media' || messageType === 'audio') {
      text = ''
    } else {
      text = String(content || '')
    }
  } else {
    text = String(content || '')
  }

  if (/<p>/.test(text)) {
    text = text.replace(/<\/p>\s*<p>/g, '\n').replace(/<\/?p>/g, '')
  }

  for (const m of mentions) {
    const isBot = Boolean(botOpenId) && m.id === botOpenId
    if (!isBot) continue
    if (m.key) text = text.replaceAll(m.key, ' ')
    if (m.name) text = text.replace(new RegExp(`@${escapeRegExp(m.name)}\\b`, 'g'), ' ')
  }

  text = text
    .replace(/\[(?:Image|Media|File):\s*[A-Za-z0-9_-]+\]/g, ' ')
    .replace(/<(?:image|file|video|audio)\b[^>]*\/?>/g, ' ')

  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function parseCommand(text: string): SlashCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const [rawCmd, ...rest] = trimmed.split(/\s+/)
  const cmd = rawCmd.toLowerCase()
  const arg = rest.join(' ').trim()
  switch (cmd) {
    case '/new':
    case '/reset':
      return { name: 'new', arg }
    case '/stop':
    case '/cancel':
      return { name: 'stop', arg }
    case '/compact':
      return { name: 'compact', arg }
    case '/model':
    case '/effort':
      return { name: 'model', arg }
    case '/status':
      return { name: 'status', arg }
    case '/help':
      return { name: 'help', arg }
    default:
      return null
  }
}

export function parseModelUpdate(arg: string, current: { model: string; effort: string }): { model: string; effort: string } | null {
  const tokens = arg.trim().split(/\s+/).filter(Boolean)
  if (!tokens.length) return null
  if (tokens.length === 1) {
    const t = tokens[0].toLowerCase()
    if (VALID_EFFORTS.has(t)) return { model: current.model, effort: t }
    return { model: tokens[0], effort: current.effort }
  }
  const effort = tokens[1].toLowerCase()
  if (!VALID_EFFORTS.has(effort)) return null
  return { model: tokens[0], effort }
}

// 仅匹配极短、无歧义的中英文紧急停机口令，避免误伤正常对话。
export function isShortInterrupt(text: string): boolean {
  const compact = text
    .trim()
    .replace(/[\s，,。\.！!？?、~～…;；:：'"“”‘’()（）]+/g, '')
    .toLowerCase()
  if (!compact || compact.length > 20) return false
  if (/^(?:stop|cancel|abort|halt|pause)(?:it|now|pls|please)?$/.test(compact)) return true
  if (/^(?:发错了|搞错了|发错人了|发错内容了)$/.test(compact)) return true
  return /^(?:(?:发错了|搞错了|等一下|等等|不好意思|抱歉)?(?:先|快|马上|立刻|赶紧|直接)?(?:暂停|停下|停一下|停止|中止|中断|取消|停|算了|不用做了|别跑了?|别做了?|别改了?|别发了?|别执行了?|不用跑了)(?:吧|啊|呀|哦|了|一下|先)?)$/.test(compact)
}

// 阻止 agent 在同一飞书会话中手动调 lark-cli 重复发消息。发往其他群或只读 GET 照常放行。
export function isDuplicateFeishuSend(commandLine: string, ctx: { chatId?: string; messageId?: string; senderId?: string }): boolean {
  if (!commandLine || !/\blark-cli\b/.test(commandLine)) return false
  const sends = /\+messages-send\b|\+messages-reply\b|\/open-apis\/im\/v1\/messages(?:\b|\/|\?)/.test(commandLine)
  if (!sends) return false
  if (/\/open-apis\/im\/v1\/messages/.test(commandLine) && /\bGET\b/i.test(commandLine) && !/\bPOST\b|\bPATCH\b/i.test(commandLine)) {
    return false
  }
  if (ctx.chatId && commandLine.includes(ctx.chatId)) return true
  if (ctx.messageId && commandLine.includes(ctx.messageId)) return true
  if (ctx.senderId && /\+messages-send\b/.test(commandLine) && commandLine.includes(ctx.senderId)) return true
  return false
}

const REDACT_RULES: Array<{ re: RegExp; mask: string }> = [
  { re: /\blpk_(?:dev|prod)_[0-9]{1,20}_[A-Za-z0-9_-]{10,}\b/g, mask: '[REDACTED_KEY]' },
  { re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, mask: '[REDACTED_KEY]' },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g, mask: '[REDACTED_KEY]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, mask: '[REDACTED_TOKEN]' },
  { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, mask: '[REDACTED_PRIVATE_KEY]' },
]

export function sanitizeText(text: string): string {
  let out = String(text ?? '')
  for (const r of REDACT_RULES) out = out.replace(r.re, r.mask)
  return out
}

export function splitCardChunks(markdown: string, maxChars = MAX_CARD_CHARS): string[] {
  const clean = sanitizeText(markdown).trim()
  if (!clean) return ['（无输出）']
  if (clean.length <= maxChars) return [clean]
  const chunks: string[] = []
  let rest = clean
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n\n', maxChars)
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf('\n', maxChars)
    if (cut < maxChars * 0.4) cut = maxChars
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

export type CardStatus = 'running' | 'done' | 'error' | 'stopped' | 'info'

export function buildCard(opts: { title: string; status?: CardStatus; body: string; footer?: string }): Record<string, unknown> {
  const colors: Record<CardStatus, string> = {
    running: 'blue',
    done: 'green',
    error: 'red',
    stopped: 'grey',
    info: 'wathet',
  }
  const status = opts.status ?? 'running'
  const content = sanitizeText(opts.body || '处理中…').slice(0, MAX_CARD_CHARS)
  const elements: Array<Record<string, unknown>> = [{ tag: 'markdown', content }]
  if (opts.footer) {
    elements.push({ tag: 'hr' })
    elements.push({ tag: 'markdown', content: `<font color='grey'>${sanitizeText(opts.footer)}</font>` })
  }
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: colors[status],
      title: { tag: 'plain_text', content: opts.title },
    },
    body: { elements },
  }
}

export function formatStepLine(step: Record<string, unknown>): string | null {
  if (step.step_type !== 'tool') return null
  const info = (step.tool_info ?? {}) as Record<string, unknown>
  const name = String(step.tool_name || info.name || 'tool')
  const params = (info.parameters ?? {}) as Record<string, unknown>
  const icon = step.state === 'DONE' ? '✓' : '⚙️'
  let detail = ''
  if (name === 'run_command') {
    const summary = String(params.toolSummary || '').replace(/\s+/g, ' ').trim()
    detail = summary ? summary.slice(0, 48) : '执行命令'
  } else if (/^(?:read_file|view_file|edit_file|write_file)$/.test(name)) {
    const p = String(params.Path || params.TargetFile || params.AbsolutePath || '')
    const parts = p.split('/').filter(Boolean)
    const sensitive = /(?:^|\/)(?:\.loopit-ops|\.gemini|\.ssh|\.Content_RSI_v4)(?:\/|$)/i.test(p)
    detail = parts.length ? (sensitive ? parts[parts.length - 1] : parts.slice(-2).join('/')) : ''
  } else if (name === 'search_web' || name === 'grep_search') {
    detail = String(params.query || params.Query || '').slice(0, 40)
  }
  return `${icon} \`${name}\`${detail ? ` ${detail}` : ''}`
}

export function selectFinalResponse(parts: { finalResponse: string; lastSegment: string; streamText: string }): string {
  if (parts.finalResponse.trim()) return parts.finalResponse.trim()
  if (parts.lastSegment.trim()) return parts.lastSegment.trim()
  return parts.streamText.trim()
}

export function createSettlementTracker() {
  const activeTools = new Set<string>()
  let hasResult = false
  let hasTextAfterTool = false

  const finished = (state: unknown) => /^(?:DONE|ERROR|FAILED|CANCELLED|CANCELED)$/i.test(String(state || ''))

  return {
    observe(obj: Record<string, unknown>) {
      if (obj.event === 'result' && obj.result) {
        hasResult = true
        activeTools.clear()
      } else if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
        const su = obj.step_update as Record<string, unknown>
        if (su.step_type === 'tool') {
          const info = (su.tool_info ?? {}) as Record<string, unknown>
          const key = String(su.step_index ?? su.id ?? su.tool_name ?? info.name ?? 'tool')
          if (finished(su.state)) activeTools.delete(key)
          else {
            activeTools.add(key)
            hasTextAfterTool = false
          }
        } else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.trim()) {
          hasTextAfterTool = true
        }
      }
      return {
        hasResult,
        activeToolCount: activeTools.size,
        settleMode: hasResult ? ('post_result' as const) : (activeTools.size === 0 && hasTextAfterTool ? ('post_response_idle' as const) : null),
      }
    },
  }
}
