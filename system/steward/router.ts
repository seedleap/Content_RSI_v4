// 会话编排层：消息去重、空闲连发合并、轮中实时引导（引导不排队）、撤回/打断中止、流式卡片限流刷新。
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeJSON } from '../workshop/files.ts'
import type { AgyRunHandle, AgyRunner } from './agy.ts'
import { drainSteerInbox, type SteerAttachment, type SteerEntry, type SteerFailedAttachment } from './hook.ts'
import type { LarkClient, QuotedMessage, ReplyTarget } from './lark.ts'
import {
  buildCard, extractPlainText, isShortInterrupt, parseCommand, parseModelUpdate, safeJsonParse,
  sanitizeText, sessionKeyOf, shouldAccept, splitCardChunks,
  type IncomingEvent, type ReceiveEvent, type StewardConfig,
} from './protocol.ts'

export type SessionRecord = {
  conversationId: string
  model?: string
  effort?: string
  turns: number
  updatedAt: string
}

type PersistedState = {
  sessions: Record<string, SessionRecord>
  seen: string[]
}

type PreparedMessage = {
  ev: ReceiveEvent
  text: string
  quoted: QuotedMessage | null
  attachments: SteerAttachment[]
  failedAttachments: SteerFailedAttachment[]
}

type CoalesceBucket = {
  items: ReceiveEvent[]
  readOnly: boolean
  firstAt: number
  timer: ReturnType<typeof setTimeout>
}

type ActiveRun = {
  id: string
  sKey: string
  readOnly: boolean
  replyTarget: ReplyTarget
  sourceMessageIds: Set<string>
  steerFile: string
  consumedFile: string
  cardMsgId: string
  recentSteps: string[]
  liveText: string
  patchDelayMs: number
  lastPatchAt: number
  patchTimer: ReturnType<typeof setTimeout> | null
  patching: boolean
  finished: boolean
  abortReason: string
  handle: AgyRunHandle
  startedAt: number
}

export type StewardRouter = {
  handleEvent: (ev: IncomingEvent) => void
  activeCount: () => number
  sessionCount: () => number
  shutdown: () => void
  cleanupMedia: () => void
}

const MAX_SEEN = 2000

export function createRouter(deps: {
  config: StewardConfig
  stateDir: string
  lark: LarkClient
  runner: AgyRunner
  log: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, meta?: Record<string, unknown>) => void
  now?: () => number
}): StewardRouter {
  const { config, stateDir, lark, runner, log } = deps
  const now = deps.now ?? (() => Date.now())
  const stateFile = join(stateDir, 'sessions.json')
  const mediaRoot = join(stateDir, 'media')
  const steerRoot = join(stateDir, 'steer')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  mkdirSync(mediaRoot, { recursive: true, mode: 0o700 })
  mkdirSync(steerRoot, { recursive: true, mode: 0o700 })

  const persisted = loadState(stateFile)
  const sessions = persisted.sessions
  const seenList = persisted.seen
  const seenSet = new Set(seenList)
  const activeRuns = new Map<string, ActiveRun>()
  const buckets = new Map<string, CoalesceBucket>()
  let saveTimer: ReturnType<typeof setTimeout> | null = null

  function loadState(file: string): PersistedState {
    if (!existsSync(file)) return { sessions: {}, seen: [] }
    const parsed = safeJsonParse<Partial<PersistedState>>(readFileSync(file, 'utf8'))
    return {
      sessions: parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      seen: Array.isArray(parsed?.seen) ? parsed.seen.slice(-MAX_SEEN) : [],
    }
  }

  function persistNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeJSON(stateFile, { sessions, seen: seenList.slice(-MAX_SEEN) })
  }

  function schedulePersist() {
    if (saveTimer) return
    saveTimer = setTimeout(persistNow, 400)
  }

  function markSeen(messageId: string): boolean {
    if (seenSet.has(messageId)) return false
    seenSet.add(messageId)
    seenList.push(messageId)
    while (seenList.length > MAX_SEEN) {
      const old = seenList.shift()
      if (old) seenSet.delete(old)
    }
    schedulePersist()
    return true
  }

  function targetOf(ev: ReceiveEvent): ReplyTarget {
    return {
      chatId: ev.chatId,
      parentId: ev.messageId,
      threadId: ev.threadId || undefined,
    }
  }

  function sessionModel(sKey: string) {
    const rec = sessions[sKey]
    return {
      model: rec?.model || config.model,
      effort: rec?.effort || config.effort,
    }
  }

  async function prepareMessage(ev: ReceiveEvent): Promise<PreparedMessage> {
    let text = ev.messageType === 'merge_forward'
      ? await lark.expandMergeForward(ev.messageId)
      : ''
    if (!text) text = extractPlainText(ev.messageType, ev.content, ev.mentions, config.botOpenId)
    const [{ downloaded, failed }, quoted] = await Promise.all([
      lark.downloadMedia(ev.messageId, ev.messageType, ev.content, mediaRoot),
      lark.fetchQuoted(ev, mediaRoot),
    ])
    return { ev, text, quoted, attachments: downloaded, failedAttachments: failed }
  }

  function buildTurnPrompt(items: PreparedMessage[], readOnly: boolean, isFirstTurn: boolean): string {
    const parts: string[] = []
    if (isFirstTurn) {
      if (readOnly) {
        parts.push([
          '[飞书群聊只读会话]',
          '- 你正处于群聊 @提及的只读模式，仅做查询与解答，不改动本地文件、不执行发布或写操作，也不要泄露私聊内容与凭据。',
          '- 回复简洁直接、结论先行，时间统一换算为北京时间（UTC+8）。你的最终文字会自动更新到当前飞书卡片，无需另调 lark-cli 回复本群。',
        ].join('\n'))
      } else {
        parts.push([
          '[飞书私聊会话]',
          '- 你正在通过飞书私聊直接服务本机 Owner，工作目录在 Content_RSI_v4，与本机终端拥有一致的本地工具与 Skills 能力。',
          '- 回复简洁清晰（适配飞书卡片），时间统一用北京时间（UTC+8）；最终文字会自动更新到当前卡片，不要手动调 lark-cli 向本会话重复发送。',
        ].join('\n'))
      }
    }

    for (let i = 0; i < items.length; i++) {
      const m = items[i]
      const seg: string[] = []
      if (items.length > 1) seg.push(`--- 消息 ${i + 1} ---`)
      if (m.quoted) {
        const qParts: string[] = []
        if (m.quoted.text) qParts.push(m.quoted.text)
        if (m.quoted.attachments.length) {
          qParts.push('引用附件：\n' + m.quoted.attachments.map(a => `- [${a.kind}] ${a.path}`).join('\n'))
        }
        if (qParts.length) seg.push(`[被引用原消息]\n${qParts.join('\n')}`)
      }
      if (m.text) seg.push(m.text)
      if (m.attachments.length) {
        seg.push('用户附件已下载到本机（可用 read_file 查看）：\n' + m.attachments.map(a => `- [${a.kind}] ${a.path}`).join('\n'))
      }
      if (m.failedAttachments.length) {
        seg.push(
          '以下附件下载失败（你未看到内容，请如实告知用户）：\n' +
          m.failedAttachments.map(f => `- [${f.kind}] ${f.name || f.fileKey}: ${f.error}`).join('\n'),
        )
      }
      if (seg.length) parts.push(seg.join('\n'))
    }
    return parts.join('\n\n')
  }

  function formatRunningBody(run: ActiveRun): string {
    const blocks: string[] = []
    if (run.liveText.trim()) {
      const preview = run.liveText.trim()
      blocks.push(preview.length > 3500 ? '…' + preview.slice(-3500) : preview)
    }
    if (run.recentSteps.length) {
      blocks.push(run.recentSteps.slice(-6).join('\n'))
    }
    return blocks.join('\n\n---\n') || '思考中…'
  }

  function scheduleCardPatch(run: ActiveRun, immediate = false) {
    if (run.finished || !run.cardMsgId) return
    const wait = immediate ? 0 : Math.max(0, run.patchDelayMs - (now() - run.lastPatchAt))
    if (run.patchTimer) {
      if (!immediate) return
      clearTimeout(run.patchTimer)
      run.patchTimer = null
    }
    run.patchTimer = setTimeout(async () => {
      run.patchTimer = null
      if (run.finished || run.patching || !run.cardMsgId) return
      run.patching = true
      try {
        const badge = run.readOnly ? ' · 群只读' : ''
        const elapsed = Math.max(1, Math.round((now() - run.startedAt) / 1000))
        const card = buildCard({
          title: `${config.botName}${badge} · 处理中`,
          status: 'running',
          body: formatRunningBody(run),
          footer: `已耗时 ${elapsed}s · 发新消息可实时引导，发「停」或撤回可中止`,
        })
        const res = await lark.patchCard(run.cardMsgId, card)
        run.lastPatchAt = now()
        if (res.rateLimited) {
          run.patchDelayMs = Math.min(15000, run.patchDelayMs * 2)
        } else if (res.ok && run.patchDelayMs > config.patchIntervalMs) {
          run.patchDelayMs = config.patchIntervalMs
        }
      } finally {
        run.patching = false
      }
    }, wait)
  }

  async function deliverFinal(run: ActiveRun, status: 'done' | 'error' | 'stopped', titleSuffix: string, body: string, footer: string) {
    const badge = run.readOnly ? ' · 群只读' : ''
    const title = `${config.botName}${badge}${titleSuffix ? ' · ' + titleSuffix : ''}`
    const chunks = splitCardChunks(body)
    const firstCard = buildCard({
      title: chunks.length > 1 ? `${title} (1/${chunks.length})` : title,
      status,
      body: chunks[0],
      footer,
    })

    let firstSent = false
    if (run.cardMsgId) {
      const patched = await lark.patchCard(run.cardMsgId, firstCard)
      firstSent = patched.ok
    }
    if (!firstSent) {
      const id = await lark.sendCard(run.replyTarget, firstCard, `${run.id}:final:0`)
      if (!id) await lark.sendTextFallback(run.replyTarget, chunks[0])
    }

    for (let i = 1; i < chunks.length; i++) {
      const card = buildCard({
        title: `${title} (${i + 1}/${chunks.length})`,
        status,
        body: chunks[i],
        footer: i === chunks.length - 1 ? footer : '',
      })
      const id = await lark.sendCard(run.replyTarget, card, `${run.id}:final:${i}`)
      if (!id) await lark.sendTextFallback(run.replyTarget, chunks[i])
    }
  }

  async function runTurn(sKey: string, items: PreparedMessage[], readOnly: boolean) {
    if (!items.length) return
    const firstEv = items[0].ev
    const replyTarget = targetOf(items[items.length - 1].ev)
    const existing = sessions[sKey]
    const isFirstTurn = !existing?.conversationId
    const { model, effort } = sessionModel(sKey)
    const runId = `run_${Date.now()}_${randomUUID().slice(0, 8)}`
    const steerFile = join(steerRoot, `${runId}.steer.jsonl`)
    const consumedFile = join(steerRoot, `${runId}.consumed.jsonl`)

    const badge = readOnly ? ' · 群只读' : ''
    const initCard = buildCard({
      title: `${config.botName}${badge} · 思考中`,
      status: 'running',
      body: '思考中…',
      footer: `${model} (${effort}) · 发新消息可实时引导，发「停」或撤回可中止`,
    })
    const prompt = buildTurnPrompt(items, readOnly, isFirstTurn)

    let run!: ActiveRun
    const handle = runner.start({
      prompt,
      cwd: config.workspaceDir,
      conversationId: existing?.conversationId || '',
      model,
      effort,
      readOnly,
      chatId: firstEv.chatId,
      messageId: firstEv.messageId,
      senderId: firstEv.senderId,
      steerFile,
      consumedFile,
      idleTimeoutMs: config.turnIdleTimeoutMs,
      timeoutMs: config.turnTimeoutMs,
      onInit: cid => {
        const cur = sessions[sKey]
        sessions[sKey] = {
          conversationId: cid,
          model: cur?.model,
          effort: cur?.effort,
          turns: cur?.turns ?? 0,
          updatedAt: new Date(now()).toISOString(),
        }
        schedulePersist()
      },
      onStep: stepLine => {
        run.recentSteps.push(stepLine)
        if (run.recentSteps.length > 12) run.recentSteps.shift()
        scheduleCardPatch(run)
      },
      onDelta: segment => {
        run.liveText = segment
        scheduleCardPatch(run)
      },
      onSteerConsumed: mid => {
        run.recentSteps.push(`✓ 已吸收实时引导 (${mid.slice(-6)})`)
        if (run.recentSteps.length > 12) run.recentSteps.shift()
        scheduleCardPatch(run)
      },
    })

    run = {
      id: runId,
      sKey,
      readOnly,
      replyTarget,
      sourceMessageIds: new Set(items.map(i => i.ev.messageId)),
      steerFile,
      consumedFile,
      cardMsgId: '',
      recentSteps: [],
      liveText: '',
      patchDelayMs: config.patchIntervalMs,
      lastPatchAt: now(),
      patchTimer: null,
      patching: false,
      finished: false,
      abortReason: '',
      handle,
      startedAt: now(),
    }
    // 同步登记在途会话，避免发初始卡片的 300ms 窗口内并发开出两个同会话回合。
    activeRuns.set(sKey, run)
    const initCardPromise = lark.sendCard(replyTarget, initCard, `${runId}:init`)
      .then(id => {
        run.cardMsgId = id
        if (!run.finished && (run.recentSteps.length || run.liveText)) scheduleCardPatch(run, true)
        return id
      })
      .catch(err => {
        log('WARN', '发送初始思考卡片失败', { runId, error: err instanceof Error ? err.message : String(err) })
        return ''
      })

    const result = await handle.promise
    await initCardPromise
    run.finished = true
    if (run.patchTimer) { clearTimeout(run.patchTimer); run.patchTimer = null }
    if (activeRuns.get(sKey) === run) activeRuns.delete(sKey)

    if (result.conversationId && run.abortReason !== 'reset') {
      const cur = sessions[sKey]
      sessions[sKey] = {
        conversationId: result.conversationId,
        model: cur?.model,
        effort: cur?.effort,
        turns: (cur?.turns ?? 0) + 1,
        updatedAt: new Date(now()).toISOString(),
      }
      persistNow()
    }

    // 收尾前原子检视 steerFile，兜住 Stop hook 之后最后几毫秒才落盘的新消息，确保永不丢引导。
    const leftovers = drainSteerInbox(steerFile, '')
    rmSync(steerFile, { force: true })
    rmSync(consumedFile, { force: true })

    const shortCid = result.conversationId ? result.conversationId.slice(0, 8) : '-'
    const footer = `${model} (${effort}) · ${result.elapsedSec}s · #${shortCid}`

    if (result.aborted) {
      const msg = result.timedOut
        ? `本轮超时已自动中止（${result.abortReason}）。${result.response ? '\n\n已完成部分：\n' + result.response : ''}`
        : result.abortReason === 'recalled'
          ? '原消息已撤回，已中止处理。'
          : result.abortReason === 'reset'
            ? '已中止当前轮并重置为新对话。'
            : '已按指令中止当前处理。'
      await deliverFinal(run, 'stopped', '已中止', msg, footer)
      return
    }

    if (result.exitCode !== 0 && !result.response) {
      const detail = sanitizeText(result.stderr || `退出码 ${result.exitCode}`).slice(0, 800)
      await deliverFinal(run, 'error', '执行异常', `本轮未能完成：\n\`\`\`\n${detail}\n\`\`\``, footer)
    } else {
      await deliverFinal(run, 'done', '', result.response || '（已完成，无文字输出）', footer)
    }

    // 若有尾竞态未吸收的引导消息，立刻续跑一轮将其接住（不丢消息）。
    if (leftovers.length) {
      const synthItems: PreparedMessage[] = leftovers.map(entry => ({
        ev: {
          ...firstEv,
          messageId: entry.messageId || firstEv.messageId,
          content: JSON.stringify({ text: entry.text || '' }),
        },
        text: entry.text || '',
        quoted: entry.quotedText ? { messageId: '', messageType: 'text', text: entry.quotedText, attachments: [], failedAttachments: [] } : null,
        attachments: entry.attachments ?? [],
        failedAttachments: entry.failedAttachments ?? [],
      }))
      void runTurn(sKey, synthItems, readOnly)
    }
  }

  function injectSteer(run: ActiveRun, prep: PreparedMessage) {
    const quotedText = prep.quoted
      ? [
          prep.quoted.text,
          prep.quoted.attachments.length ? '引用附件：\n' + prep.quoted.attachments.map(a => `- [${a.kind}] ${a.path}`).join('\n') : '',
        ].filter(Boolean).join('\n')
      : ''
    const entry: SteerEntry = {
      messageId: prep.ev.messageId,
      text: prep.text,
      quotedText: quotedText || undefined,
      attachments: prep.attachments.length ? prep.attachments : undefined,
      failedAttachments: prep.failedAttachments.length ? prep.failedAttachments : undefined,
      at: now(),
    }
    appendFileSync(run.steerFile, JSON.stringify(entry) + '\n', { mode: 0o600 })
    const summary = (prep.text || (prep.attachments.length ? `[${prep.attachments.length}个附件]` : '补充消息')).replace(/\s+/g, ' ').slice(0, 36)
    run.recentSteps.push(`↪ 实时引导：${summary}`)
    if (run.recentSteps.length > 12) run.recentSteps.shift()
    scheduleCardPatch(run, true)
  }

  async function steerActiveRun(run: ActiveRun, ev: ReceiveEvent) {
    const prep = await prepareMessage(ev)
    const active = activeRuns.get(run.sKey)
    // 如果在下载附件期间原回合已经结束，直接无缝开新轮处理。
    if (!active || active !== run || run.finished) {
      void runTurn(run.sKey, [prep], run.readOnly)
      return
    }
    injectSteer(run, prep)
  }

  async function handleCommand(sKey: string, ev: ReceiveEvent, cmd: NonNullable<ReturnType<typeof parseCommand>>, readOnly: boolean) {
    const target = targetOf(ev)
    const running = activeRuns.get(sKey)

    if (cmd.name === 'stop') {
      const b = buckets.get(sKey)
      if (b) { clearTimeout(b.timer); buckets.delete(sKey) }
      if (running && !running.finished) {
        running.abortReason = 'user'
        running.handle.abort('user')
      } else {
        await lark.sendCard(target, buildCard({ title: config.botName, status: 'info', body: '当前没有进行中的对话。' }), `cmd:${ev.messageId}`)
      }
      return
    }

    if (cmd.name === 'new') {
      const b = buckets.get(sKey)
      if (b) { clearTimeout(b.timer); buckets.delete(sKey) }
      delete sessions[sKey]
      persistNow()
      if (running && !running.finished) {
        running.abortReason = 'reset'
        running.handle.abort('reset')
      }
      await lark.sendCard(target, buildCard({ title: config.botName, status: 'info', body: '已开启全新对话，下一条消息将从干净上下文开始。' }), `cmd:${ev.messageId}`)
      return
    }

    if (cmd.name === 'model') {
      const cur = sessionModel(sKey)
      if (!cmd.arg) {
        await lark.sendCard(target, buildCard({
          title: `${config.botName} · 模型设置`,
          status: 'info',
          body: `当前会话模型：\`${cur.model}\` · 推理档位：\`${cur.effort}\`\n\n用法：\`/model xhigh\`、\`/model high\` 或 \`/model <模型名> <档位>\``,
        }), `cmd:${ev.messageId}`)
        return
      }
      const next = parseModelUpdate(cmd.arg, cur)
      if (!next) {
        await lark.sendCard(target, buildCard({
          title: `${config.botName} · 模型设置`,
          status: 'error',
          body: '无法识别档位。可选档位：`none` / `low` / `medium` / `high` / `xhigh` / `max`。',
        }), `cmd:${ev.messageId}`)
        return
      }
      const rec = sessions[sKey]
      sessions[sKey] = {
        conversationId: rec?.conversationId || '',
        model: next.model,
        effort: next.effort,
        turns: rec?.turns ?? 0,
        updatedAt: new Date(now()).toISOString(),
      }
      persistNow()
      await lark.sendCard(target, buildCard({
        title: `${config.botName} · 模型已更新`,
        status: 'done',
        body: `下一轮生效：\`${next.model}\` · 推理档位：\`${next.effort}\``,
      }), `cmd:${ev.messageId}`)
      return
    }

    if (cmd.name === 'compact') {
      if (running && !running.finished) {
        await lark.sendCard(target, buildCard({ title: config.botName, status: 'info', body: '当前回合还在运行，请等结束或先发 `/stop` 再压缩。' }), `cmd:${ev.messageId}`)
        return
      }
      const cid = sessions[sKey]?.conversationId
      if (!cid) {
        await lark.sendCard(target, buildCard({ title: config.botName, status: 'info', body: '当前还没有可压缩的历史会话。' }), `cmd:${ev.messageId}`)
        return
      }
      const res = await runner.compact(cid, config.workspaceDir)
      await lark.sendCard(target, buildCard({
        title: `${config.botName} · 会话压缩`,
        status: res.ok ? 'done' : 'error',
        body: res.ok ? `已压缩会话 \`#${cid.slice(0, 8)}\`。` : `压缩失败：${res.detail}`,
      }), `cmd:${ev.messageId}`)
      return
    }

    if (cmd.name === 'status') {
      const rec = sessions[sKey]
      const cur = sessionModel(sKey)
      const lines = [
        `- **引擎**：Antigravity (\`${cur.model}\` / \`${cur.effort}\`)`,
        `- **当前模式**：${readOnly ? '群聊只读 (`plan`)' : '私聊全权限'}`,
        `- **本会话**：${rec?.conversationId ? `\`#${rec.conversationId.slice(0, 8)}\`（已聊 ${rec.turns} 轮）` : '尚未开聊'}`,
        `- **在途回合**：本会话 ${running && !running.finished ? '运行中' : '空闲'} · 全局 ${activeRuns.size} 个`,
        `- **工作目录**：\`${config.workspaceDir}\``,
      ]
      await lark.sendCard(target, buildCard({ title: `${config.botName} · 运行状态`, status: 'info', body: lines.join('\n') }), `cmd:${ev.messageId}`)
      return
    }

    await lark.sendCard(target, buildCard({
      title: `${config.botName} · 使用说明`,
      status: 'info',
      body: [
        '- 直接发文字、图片、文件、引用或合并转发即可对话',
        '- 回复中途发新消息会**实时引导当前回合**（不排队）',
        '- 发 `停` / `先暂停` / `/stop` 或**直接撤回原消息**可立即中止',
        '- 常用命令：`/new` 新对话 · `/stop` 中止 · `/compact` 压缩 · `/model [档位]` 切档 · `/status` 看状态',
      ].join('\n'),
    }), `cmd:${ev.messageId}`)
  }

  function flushBucket(sKey: string) {
    const bucket = buckets.get(sKey)
    if (!bucket) return
    buckets.delete(sKey)
    clearTimeout(bucket.timer)
    const events = bucket.items
    if (!events.length) return

    void (async () => {
      try {
        const prepared = await Promise.all(events.map(prepareMessage))
        const running = activeRuns.get(sKey)
        if (running && !running.finished) {
          for (const prep of prepared) injectSteer(running, prep)
          return
        }
        await runTurn(sKey, prepared, bucket.readOnly)
      } catch (err) {
        log('ERROR', '处理消息批次失败', { sKey, error: err instanceof Error ? err.message : String(err) })
      }
    })()
  }

  function enqueueCoalesce(sKey: string, ev: ReceiveEvent, readOnly: boolean) {
    const existing = buckets.get(sKey)
    if (existing) {
      existing.items.push(ev)
      clearTimeout(existing.timer)
      const remain = Math.max(50, config.coalesceMaxWaitMs - (now() - existing.firstAt))
      existing.timer = setTimeout(() => flushBucket(sKey), Math.min(config.coalesceMs, remain))
      return
    }
    const delay = Math.max(0, config.coalesceMs)
    if (delay === 0) {
      const bucket: CoalesceBucket = { items: [ev], readOnly, firstAt: now(), timer: setTimeout(() => {}, 0) }
      buckets.set(sKey, bucket)
      flushBucket(sKey)
      return
    }
    const bucket: CoalesceBucket = {
      items: [ev],
      readOnly,
      firstAt: now(),
      timer: setTimeout(() => flushBucket(sKey), delay),
    }
    buckets.set(sKey, bucket)
  }

  function handleRecall(messageId: string) {
    for (const [sKey, bucket] of buckets.entries()) {
      const idx = bucket.items.findIndex(e => e.messageId === messageId)
      if (idx >= 0) {
        bucket.items.splice(idx, 1)
        if (!bucket.items.length) {
          clearTimeout(bucket.timer)
          buckets.delete(sKey)
        }
        return
      }
    }
    for (const run of activeRuns.values()) {
      if (!run.finished && run.sourceMessageIds.has(messageId)) {
        run.abortReason = 'recalled'
        run.handle.abort('recalled')
        return
      }
    }
  }

  function handleEvent(ev: IncomingEvent) {
    if (ev.type === 'im.message.recalled_v1') {
      handleRecall(ev.messageId)
      return
    }

    const auth = shouldAccept(ev, config, now())
    if (!auth.allow) return
    if (!markSeen(ev.messageId)) return

    const sKey = sessionKeyOf(ev)
    const plain = extractPlainText(ev.messageType, ev.content, ev.mentions, config.botOpenId)
    const cmd = parseCommand(plain)
    if (cmd) {
      void handleCommand(sKey, ev, cmd, auth.readOnly).catch(err => {
        log('ERROR', '命令处理失败', { cmd: cmd.name, error: err instanceof Error ? err.message : String(err) })
      })
      return
    }

    const running = activeRuns.get(sKey)
    if (running && !running.finished) {
      if (isShortInterrupt(plain)) {
        running.abortReason = 'user'
        running.handle.abort('user')
        return
      }
      void steerActiveRun(running, ev).catch(err => {
        log('ERROR', '实时引导写入失败', { sKey, error: err instanceof Error ? err.message : String(err) })
      })
      return
    }

    enqueueCoalesce(sKey, ev, auth.readOnly)
  }

  function cleanupMedia() {
    const ttlMs = Math.max(1, config.mediaRetentionHours) * 3600 * 1000
    const cutoff = now() - ttlMs
    for (const dir of [mediaRoot, steerRoot]) {
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        try {
          const st = statSync(full)
          if (st.mtimeMs < cutoff) rmSync(full, { recursive: true, force: true })
        } catch { /* ignore */ }
      }
    }
  }

  function shutdown() {
    for (const b of buckets.values()) clearTimeout(b.timer)
    buckets.clear()
    for (const run of activeRuns.values()) {
      if (!run.finished) {
        run.abortReason = 'shutdown'
        run.handle.abort('shutdown')
      }
    }
    persistNow()
  }

  return {
    handleEvent,
    activeCount: () => activeRuns.size,
    sessionCount: () => Object.keys(sessions).length,
    shutdown,
    cleanupMedia,
  }
}
