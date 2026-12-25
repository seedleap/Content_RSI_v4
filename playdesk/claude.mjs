import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import timers from 'node:timers/promises'
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util'
import headless from '@xterm/headless'
import { accessCommand } from './game-access.mjs'
import { followTurn, samePrompt } from './claude-turn.mjs'
import { forkClaude } from './claude-fork.mjs'
import { forkStamp } from './fork-files.mjs'
import { InputNotReady } from './recovery.mjs'

const hub = 'http://127.0.0.1:19099/api'
const size = { cols: 120, rows: 34 }
const enc = encodeURIComponent
export const claudeModels = [
  { id: 'claude-opus-5-6', name: 'Opus 5.6', preferred: true },
  { id: 'claude-fable-5-2', name: 'Fable 5.2' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5' },
].map((m) => ({
  ...m,
  provider: 'claude',
  levels: ['low', 'medium', 'high', 'xhigh', 'max'],
  default: 'xhigh',
}))

function settings(cwd, data) {
  // Native Read rules also cover file mentions before a tool is requested.
  // Match the first differing digit without exposing a list of existing projects.
  const deny = ['Skill']
  const id = basename(cwd)
  if (/^\d{4,}$/.test(id)) {
    const prefix = 'Read(/' + dirname(cwd) + '/'
    for (let i = 0; i < id.length; i++) {
      deny.push(prefix + id.slice(0, i) + '[' + '0123456789'.replace(id[i], '') + ']*/**)')
      if (i >= 4) deny.push(prefix + id.slice(0, i) + '/**)')
    }
    deny.push(prefix + id + '[0-9]*/**)')
  }
  return {
    permissions: { deny },
    autoMemoryEnabled: false,
    claudeMdExcludes: ['**/CLAUDE.md', '**/CLAUDE.local.md', '**/.claude/rules/**'],
    hooks: {
      PreToolUse: [{ hooks: [{ type: 'command', command: accessCommand(cwd, data), timeout: 5 }] }],
    },
  }
}
export function configureClaude(cwd, data) {
  const defaults = settings(cwd, data)
  const dir = join(cwd, '.claude'),
    path = join(dir, 'settings.local.json')
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!lstatSync(dir).isDirectory() || (stat && (!stat.isFile() || stat.nlink > 1)))
    throw new Error('Claude 项目设置路径无效。')
  const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  config.permissions ??= {}
  config.permissions.deny = [...new Set([...(config.permissions.deny || []), ...defaults.permissions.deny])]
  config.autoMemoryEnabled = defaults.autoMemoryEnabled
  config.claudeMdExcludes = defaults.claudeMdExcludes
  if (config.disableAllHooks) throw new Error('此项目已关闭工具检查，无法启动跨游戏访问限制。')
  config.hooks ??= {}
  const check = defaults.hooks.PreToolUse[0]
  config.hooks.PreToolUse = [
    check,
    ...(config.hooks.PreToolUse || []).filter((h) => !isDeepStrictEqual(h, check)),
  ]
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
}

// A branch must still match the newly copied tree and its own generated settings.
function pristineFolder({ root, cwd, id, firstTurn, session, data, forkStamp: stamp }) {
  if ((!stamp && (!firstTurn || session?.established)) || session?.sent || !root || !/^\d{4,}$/.test(id)) return false
  if (cwd !== join(root, id) || realpathSync(cwd) !== join(realpathSync(root), id)) return false
  const dir = join(cwd, '.claude')
  for (const folder of [root, cwd, dir]) {
    const stat = lstatSync(folder)
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o022) return false
  }
  const path = join(dir, 'settings.local.json')
  if (readdirSync(dir).length !== 1 || !lstatSync(path).isFile()) return false
  if (!isDeepStrictEqual(JSON.parse(readFileSync(path, 'utf8')), settings(cwd, data))) return false
  if (stamp) return !!session?.established && forkStamp(cwd) === stamp
  return readdirSync(cwd).every(
    (name) =>
      name === '.claude' ||
      ((name === '.DS_Store' ||
        /^reference(?:-\d+-\d+-[a-f0-9]{8})?\.(?:mov|mp4|m4v|webm|mkv|avi)$/i.test(name)) &&
        lstatSync(join(cwd, name)).isFile()),
  )
}

// Claude can repaint only the arrow. Reconstruct the visible rows at the PTY's
// actual size so a stale selection in the scrollback cannot authorize a key.
async function visibleRows(raw) {
  const terminal = new headless.Terminal({ ...size, allowProposedApi: true, scrollback: 0 })
  try {
    await new Promise((resolve) => terminal.write(raw, resolve))
    const buf = terminal.buffer.active
    return Array.from(
      { length: size.rows },
      (_, i) => buf.getLine(buf.viewportY + i)?.translateToString(true) || '',
    ).join('\n')
  } finally {
    terminal.dispose()
  }
}

function folderKey(raw, cwd) {
  const lines = stripVTControlCharacters(raw)
    .split(/[\r\n]+/)
    .map((s) => s.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
  const yes = lines.findLastIndex((s) => /^(?:[❯›>]\s*)?(?:\d+[.)]\s*)?Yes, I trust this folder$/i.test(s))
  const no = lines.findLastIndex((s) => /^(?:[❯›>]\s*)?(?:\d+[.)]\s*)?No, exit$/i.test(s))
  if (yes < 0 || no < 0 || Math.abs(yes - no) !== 1) return null
  const tail = lines.slice(Math.max(yes, no) + 1).join(' ')
  if (!/^Enter to confirm(?:\s*[·•]\s*Esc to cancel)?$/i.test(tail)) return null
  const before = lines.slice(0, Math.min(yes, no))
  const path = before.findLast((s) => /(?:^| )[/~]/.test(s))
  if (
    !path ||
    ![cwd, cwd.replace(homedir() + '/', '~/')].includes(
      path.replace(/^(?:Accessing workspace|Trust this folder):\s*/i, ''),
    )
  )
    return null
  const selected = (i) => /^[❯›>]/.test(lines[i])
  if (selected(yes) === selected(no)) return null
  return selected(yes) ? '\r' : yes > no ? '\x1b[B' : '\x1b[A'
}

export function checkPrompt(text) {
  if (
    /总控台|control\s*hub|1[89]999|19099|槽位|\bslots?\b|换账号|多账号|封号|代理|\bproxy\b|isp\.decodo|clash-verge|claude-slot\d+|protectedSlots|(?:\d{1,3}\.){3}\d{1,3}|[\w.-]+@[\w.-]+\.\w+|额度.{0,8}\d+\s*%/i.test(
      text,
    )
  ) {
    throw new Error('请移除账号、地址或调度信息，Claude 只接收创作需求。')
  }
}

export class Busy extends Error {}
class UnconfirmedRun extends Error {}
const occupied = '原会话正在使用，消息尚未发送，空闲后会自动发送。'
export function guard(pool, id, model, cwd, session) {
  const s = pool.slots?.find((s) => String(s.id) === String(id))
  const fable = model.includes('fable')
  const protectedIds = (pool.sentinel?.protectedSlots || []).map(String)
  if (
    !s ||
    protectedIds.includes(String(id)) ||
    s.isProtected ||
    s.isAdminOrOwner ||
    (fable && (s.warmup?.blockFable || s.warmupBlockFable)) ||
    s.loggedIn === false
  )
    throw new Busy()
  const active = s.activeTerms || []
  const here = pool.slots.flatMap((slot) => slot.activeTerms || []).filter((t) => t.cwd === cwd)
  const [term] = here
  if (
    term &&
    (here.length !== 1 ||
      !session?.established ||
      !session.sessionId ||
      !active.includes(term) ||
      !term.termId ||
      term.sessionId !== session.sessionId ||
      String(term.slotId) !== String(id) ||
      term.status !== 'waiting' ||
      (term.model && term.model !== model))
  )
    throw new Busy(occupied)
  const limit = Math.min(10, Number(pool.maxTermsPerSlot) || 10)
  if (
    Math.max(active.length, s.activeTermCount || 0) + (term ? 0 : 1) > limit ||
    (fable &&
      !term &&
      (s.activeFableCount || active.some((t) => t.isFable || /fable/i.test(t.effectiveModel || t.model))))
  )
    throw new Busy()
  const usage = s.usage?.official || {}
  const metrics = [
    usage.fiveHour,
    usage.sevenDay,
    ...(usage.scoped || []).filter((m) => fable && /fable/i.test(m.label)),
  ]
  const threshold = Math.min(78, Number(pool.sentinel?.wrapThreshold) || 78)
  if (
    metrics.some((m) => m && (!m.resetsAtMs || m.resetsAtMs > Date.now()) && Number(m.percent) >= threshold)
  )
    throw new Busy()
  return term
}

// An idle timeout alone can also occur during generation. Never append to a draft or a dialog.
function emptyPrompt(raw) {
  const rows = stripVTControlCharacters(raw || '')
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const index = rows.findLastIndex((s) => s.startsWith('❯'))
  if (rows[index] !== '❯') return false
  const footer = rows.slice(index + 1).filter((s) => !/^[─━╌\uFFFD]+$/.test(s))
  return (
    footer.length === 1 &&
    /auto mode on|shift\+tab to cycle|\? for shortcuts/i.test(footer[0]) &&
    !/esc to interrupt|esc to cancel/i.test(footer[0])
  )
}

function abnormal(raw) {
  const text = stripVTControlCharacters(raw || '')
  return (
    /account verification|verify your (account|identity)|on hold|organization disabled|账号验证/i.test(
      text,
    ) ||
    /(?:\b(?:http(?:\/[\d.]+)?|status(?: code)?|(?:api )?error)\s*[:=]?\s*(?:401|403)\b|\b(?:401|403)\s+(?:unauthorized|forbidden|authentication_error|permission_error)|^\s*(?:401|403)\s*$)/im.test(
      text,
    ) ||
    (text.match(/rate[- ]limit(?:ed| exceeded)|too many requests/gi) || []).length >= 2
  )
}
const anomaly = 'Claude 出现验证或访问限制，已停止本轮。请检查本机服务。'
let opening = Promise.resolve()
function startInOrder(fn) {
  const task = opening.then(fn)
  opening = task.catch(() => {})
  return task
}

export function claudeClient(request = fetch, logHome = homedir()) {
  async function api(path, body, timeout = 15000) {
    let r
    try {
      r = await request(hub + path, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      })
    } catch {
      throw new Error('无法连接本机 Claude 服务。')
    }
    if ([401, 403].includes(r.status)) throw new Error(anomaly)
    if (r.status===429) throw new Error('Claude 服务报告速率限制，已停止本轮。')
    const data = await r.json()
    if (!r.ok || !data.ok) {
      if (
        (path === '/slots/pick' || path.endsWith('/start')) &&
        (r.status === 409 ||
          /no eligible|busy|no available|capacity|已满|暂无可用|无可用|no healthy|no .*available/i.test(
            data.error,
          ))
      )
        throw new Busy()
      throw new Error('Claude 服务未接受请求，请检查会话或素材链接。')
    }
    return data
  }
  async function open(job) {
    const { session, cwd, model, effort, id, signal } = job
    const fable = model.includes('fable')
    signal.throwIfAborted()
    const slotId =
      session?.slotId ||
      (
        await api('/slots/pick', {
          model,
          role: fable ? 'builder' : 'critic',
          taskWeight: fable ? 'heavy' : 'light',
        })
      ).slot?.id
    const pool = await api('/slots')
    const idle = guard(pool, slotId, model, cwd, job.settingsChanged ? null : session)
    const internalSlot = pool.slots.find((s) => String(s.id) === String(slotId))?.internalSlot
    if (job.recovering && (idle || internalSlot!==session.internalSlot || !pristineFolder(job)))
      throw new Error('原目录或会话未通过核对，已停止自动恢复。')
    if (idle) {
      if (idle.effort && idle.effort !== effort) throw new Busy(occupied)
      return {
        slotId,
        internalSlot,
        termId: idle.termId,
        sessionId: session.sessionId,
        established: true,
        attached: true,
      }
    }
    // A start allocates an ID before Claude creates its conversation. Preserve that
    // exact ID on first-turn startup failures without resuming an empty transcript.
    let resume = !!session?.sessionId
    if (job.recovering && (!resume || job.forkStamp || job.settingsChanged))
      throw new Error('原会话未通过核对，已停止自动恢复。')
    if (resume && !job.forkStamp && (job.recovering || pristineFolder(job))) {
      const history = await api('/slots/' + enc(slotId) + '/history?sessionId=' + enc(session.sessionId))
      if (job.recovering && (!Array.isArray(history.messages) || history.messages.length ||
          !pristineFolder(job)))
        throw new Error('原会话记录无法确认为空，已停止自动恢复。')
      if (
        !Array.isArray(history.sessions) ||
        history.activeSessionId === session.sessionId ||
        history.sessions.some((s) => s.sessionId === session.sessionId || s.cwd === cwd)
      )
        throw new Error('这个目录可能已有 Claude 对话，已阻止重复发送。请查看原会话。')
      resume = false
    }
    signal.throwIfAborted()
    const out = await api(
      '/slots/' + enc(slotId) + '/start',
      {
        title: '[playdesk] Game ' + id,
        ...size,
        cwd,
        model,
        effort,
        permissionMode: 'auto',
        ...(resume
          ? { resumeSessionId: session.sessionId }
          : { passSessionId: true, sessionId: session?.sessionId }),
      },
      60000,
    )
    if (out.alreadyRunning) throw new Busy()
    if (!out.termId || (out.term?.cwd && out.term.cwd !== cwd)) throw new Error('Claude 会话目录不匹配。')
    return {
      slotId,
      internalSlot,
      termId: out.termId,
      sessionId: out.sessionId || out.term?.sessionId || session?.sessionId,
      established: resume,
    }
  }

  async function currentMenu(base, job, verify) {
    const signal = AbortSignal.any([job.signal, AbortSignal.timeout(4000)])
    for await (const snap of events(base, signal)) {
      verify(snap.term)
      if (abnormal(snap.recentText)) throw new Error(anomaly)
      if (!snap.bufferText) return null
      return folderKey(await visibleRows(snap.bufferText), job.cwd)
    }
    return null
  }

  async function waitForInput(job, link, base) {
    let safeTimeout = true, observed = false
    let moved = false,
      confirmed = false
    const verify = (term) => {
      if (
        !link.sessionId ||
        term?.cwd !== job.cwd ||
        term.termId !== link.termId ||
        term.sessionId !== link.sessionId ||
        String(term.slotId) !== String(link.slotId)
      )
        throw new Error('Claude 会话与游戏目录不匹配，未发送任务。')
      if (term.status === 'limited') throw new Error(anomaly)
      if (job.beforePrompt && ((term.model && term.model!==job.model) ||
          (term.effort && term.effort!==job.effort)))
        throw new Error('原型号或推理档不匹配，未发送任务。')
      if (['stopped', 'error'].includes(term.status)) throw new Error('Claude 在收到任务前退出了。')
    }
    const deadline = Date.now() + 45000
    if (link.attached) {
      const snap = await api(base)
      verify(snap.term)
      if (abnormal(snap.recentText)) throw new Error(anomaly)
      if (snap.term.status !== 'waiting' || !emptyPrompt(snap.recentText)) throw new Busy(occupied)
    }
    while (Date.now() < deadline) {
      job.signal.throwIfAborted()
      const result = await api(base + '/ready', { timeoutMs: moved && !confirmed ? 650 : 1500 }, 6000)
      job.signal.throwIfAborted()
      verify(result.term)
      const snap = await api(base)
      job.signal.throwIfAborted()
      verify(snap.term)
      const text = snap.recentText || ''
      if (abnormal(text)) throw new Error(anomaly)
      if (job.recovering) {
        const visible=stripVTControlCharacters(text).trim()
        const idle=emptyPrompt(text) && /^❯\s*[─━╌\s]*(?:auto mode on|shift\+tab to cycle|\? for shortcuts)$/i.test(visible)
        if (typeof snap.recentText!=='string' || (visible && !idle) ||
            (result.ready===true && snap.term.status!=='waiting'))
          throw new Error('原输入框无法确认为空，已停止自动恢复。请核对原会话。')
      }
      // Only a verified, unused first-turn terminal is eligible. Never infer this from error text.
      observed=true
      safeTimeout &&= !!job.beforePrompt && result.ready===false && typeof snap.recentText==='string' &&
        !stripVTControlCharacters(text).trim() && !moved && !confirmed &&
        [result.term,snap.term].every(t=>['starting','waiting'].includes(t.status))
      if (link.attached && (!result.ready || snap.term.status !== 'waiting' || !emptyPrompt(text)))
        throw new Busy(occupied)
      if (result.ready === true) return
      if (confirmed || !/yes, i trust this folder/i.test(text)) continue
      const key = await currentMenu(base, job, verify)
      job.signal.throwIfAborted()
      if (!key || !pristineFolder(job))
        throw new Error('无法核对 Claude 的文件夹信任提示，未发送任务。请检查本次编号目录。')
      if (key !== '\r' && moved) continue
      // Only navigate this menu once. Enter requires a fresh snapshot with Yes selected.
      await api(base + '/send', { data: key })
      if (key === '\r') confirmed = true
      else moved = true
    }
    if (observed && safeTimeout && job.beforePrompt && job.firstTurn && !link.attached && !link.established &&
        !link.sentAt && !link.sent && pristineFolder(job)) throw new InputNotReady()
    throw new Error('等待 Claude 输入框超时，未发送任务。可在原编号继续。')
  }

  async function* events(base, signal) {
    const stream = await request(hub + base + '/stream', { signal, redirect: 'error' })
    if ([401,403].includes(stream.status)) throw new Error(anomaly)
    if (stream.status===429) throw new Error('Claude 服务报告速率限制，已停止本轮。')
    if (!stream.ok) throw new Error('Claude 事件连接失败。')
    let buffer = ''
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop()
      for (const frame of frames) {
        const m = frame.match(/^data:\s*(.+)$/m)
        if (!m) continue
        let info
        try {
          info = JSON.parse(m[1])
        } catch {
          continue
        }
        yield info
      }
    }
  }

  // Keep the same watch loop and its accumulated evidence. Only reopen the read stream.
  async function* observedEvents(job,link,base) {
    for (;;) {
      try {
        yield* events(base,job.signal)
      } catch (e) {
        if (!job.reserveCheck || !['ECONNRESET','UND_ERR_SOCKET','ETIMEDOUT','EPIPE'].includes(e.cause?.code))
          throw e
      }
      job.signal.throwIfAborted()
      if (!link.sent || !link.sentAt || !link.sessionId || !link.termId || !link.slotId) return
      const ms=job.reserveCheck?.()
      if (ms==null) {
        if (job.reserveCheck) throw new UnconfirmedRun('Claude 事件连接已中断，已用完原运行核对次数。')
        return
      }
      await timers.setTimeout(ms,undefined,{signal:job.signal})
      const snap=await api(base).catch(error=>{
        if (error.message===anomaly) throw error
        throw new UnconfirmedRun(error.message)
      })
      checkOriginal(job, link, snap)
      job.checked()
    }
  }

  function checkOriginal(job,link,{term,recentText}) {
    job.signal.throwIfAborted()
    if (term?.cwd!==job.cwd ||
        term.termId!==link.termId || term.sessionId!==link.sessionId || String(term.slotId)!==String(link.slotId) ||
        (term.model && term.model!==job.model) || (term.effort && term.effort!==job.effort))
      throw new UnconfirmedRun('原运行状态或会话未通过核对，已停止重连。')
    if (abnormal(recentText) || term.status==='limited') throw new Error(anomaly)
    if (!['running','waiting'].includes(term.status))
      throw new UnconfirmedRun('原运行状态未通过核对，已停止重连。')
  }

  async function watch(job, link, after) {
    const base = '/terms/' + enc(link.termId)
    const signal = job.signal
    const readTurn = followTurn(job, link, logHome)
    let nextRead = 0,
      displayed = ''
    let recent = '',
      running = Boolean(job.reconnect)
    for await (const info of observedEvents(job,link,base)) {
      const term = info.term || info
      recent = (recent + (info.clean || info.text || info.recentText || '')).slice(-5000)
      if (term.status === 'limited' || abnormal(recent)) throw new Error(anomaly)
      if (term.sessionId && !link.sessionId) {
        link.sessionId = term.sessionId
        job.saveSession(link)
      }
      if (readTurn && (Date.now() >= nextRead || ['waiting', 'stopped', 'error'].includes(term.status))) {
        nextRead = Date.now() + 2000
        const turn = await readTurn()
        signal.throwIfAborted()
        if (turn?.error) throw new Error('Claude 未能完成本轮请求，请查看原会话。')
        if (turn?.final) return turn.final
        if (turn?.live && turn.live !== displayed) {
          displayed = turn.live
          job.update?.(displayed)
        }
        // Waiting means the terminal has been quiet. A tool call can still be in flight.
        if (turn?.matched && term.status === 'waiting') continue
      }
      if (['stopped', 'error'].includes(term.status)) throw new Error('Claude 会话已经停止。')
      if (term.status === 'running') running = true
      if (term.status === 'waiting') {
        const since = Number(term.waitingSince) || Date.parse(term.waitingSince)
        if (!running && since && since < after) continue
        if (!running) await timers.setTimeout(650, undefined, { signal })
        const snap = await api(base)
        if (snap.term?.status === 'running') {
          running = true
          continue
        }
        if (abnormal(snap.recentText) || snap.term?.status === 'limited') throw new Error(anomaly)
        link.sessionId ||= snap.term?.sessionId
        if (!link.sessionId) throw new Error('没有收到 Claude 会话编号。')
        job.saveSession(link)
        const history = await api('/slots/' + enc(link.slotId) + '/history?sessionId=' + enc(link.sessionId))
        if (history.activeSessionId && history.activeSessionId !== link.sessionId)
          throw new Error('Claude 会话记录不匹配。')
        const msgs = history.messages || []
        const user = msgs.findLast((m) => m.role === 'user')
        if (!user || !samePrompt(user.text, job.prompt) || (user.ts && user.ts < after)) continue
        const reply = msgs.at(-1)
        if (reply.role === 'limit') throw new Error(anomaly)
        if (reply.role !== 'assistant' || (reply.ts && reply.ts < after)) continue
        const text = String(reply.text || reply.content || '').trim()
        if (text && !/esc to interrupt/i.test(snap.recentText || '')) return text
      }
    }
    throw new Error('Claude 事件连接已中断。')
  }
  return {
    online: async () => Boolean((await api('/slots', undefined, 2500)).ok),
    async run(job) {
      checkPrompt(job.prompt)
      if (job.forkOf) {
        const pool = await api('/slots')
        const parent = job.forkOf.session
        const slot = pool.slots.find((s) => String(s.id) === String(parent.slotId))
        if (
          !slot ||
          slot.isProtected ||
          slot.isAdminOrOwner ||
          slot.loggedIn === false ||
          pool.sentinel?.protectedSlots?.map(String).includes(String(parent.slotId))
        )
          throw new Error('原会话暂不可用，未发送分支消息。')
        if (
          pool.slots.some((s) =>
            s.activeTerms?.some((t) => t.cwd === job.forkOf.cwd && t.status !== 'waiting'),
          )
        )
          throw new Busy('原会话正在使用，空闲后会自动分叉。')
        job.session = await forkClaude(job, slot, logHome)
        job.saveSession(job.session)
      }
      job.signal.throwIfAborted()
      if (job.recovering && (!job.session?.sessionId || !job.session.slotId ||
          job.session.sentAt!=null || job.session.established!==false || !pristineFolder(job)))
        throw new Error('原目录或会话未通过核对，已停止自动恢复。')
      if (!job.recovering && !(job.reconnect && job.reserveCheck)) configureClaude(job.cwd, job.data)
      if (job.forkStamp && !job.reconnect && !job.session?.sentAt && !pristineFolder(job))
        throw new Error('分支文件已变化，无法核对信任提示，未发送消息。')
      const link = job.reconnect ? job.session : await startInOrder(() => open(job))
      const base = '/terms/' + enc(link.termId)
      let owned = !job.reconnect && !link.attached
      const matches = !job.session?.sessionId || link.sessionId === job.session.sessionId
      let stopping, stopFailed=false, timedOut=false
      const stop = () => {
        if (owned || (link.attached && link.sent && job.signal.aborted))
          stopping ??= api(base + '/stop', {}).catch(() => {stopFailed=true})
        return stopping
      }
      job.signal.addEventListener('abort', stop, { once: true })
      try {
        if (!matches) throw new Error('未能续接原来的 Claude 会话。')
        job.saveSession(link)
        job.signal.throwIfAborted()
        if (job.reconnect) {
          const snap = await api(base)
          if (job.reserveCheck) {
            checkOriginal(job,link,snap)
            job.checked()
          }
          const {term} = snap
          if (
            term?.cwd !== job.cwd ||
            !link.sessionId ||
            term?.sessionId !== link.sessionId ||
            term.termId !== link.termId ||
            String(term.slotId) !== String(link.slotId)
          )
            throw new Error('之前的会话已离线，请手动继续。')
          owned = !link.attached
          if (link.internalSlot == null)
            link.internalSlot = (await api('/slots')).slots.find(
              (s) => String(s.id) === String(link.slotId),
            )?.internalSlot
        } else {
          await waitForInput(job, link, base)
          job.signal.throwIfAborted()
          if (job.recovering && !pristineFolder(job)) throw new Error('发送前原目录已变化，已停止自动恢复。')
          link.sentAt = Date.now()
          job.beforePrompt?.(link)
          await api(base + '/prompt', { text: job.prompt, waitReady: true, readyTimeoutMs: 45000 }, 75000)
          link.sent = true
          link.established = true
          job.saveSession(link)
        }
        return await watch(job, link, link.sentAt)
      } catch (error) {
        timedOut=error instanceof InputNotReady
        if (error instanceof UnconfirmedRun) owned=false
        if (link.attached && error.message === anomaly) owned = true
        throw error
      } finally {
        job.signal.removeEventListener('abort', stop)
        await stop()
        delete link.termId
        delete link.sent
        delete link.attached
        if (matches) job.saveSession(link)
        if (timedOut && stopFailed) throw new Error('输入框超时，原终端退出未确认。请核对原会话。')
      }
    },
  }
}
