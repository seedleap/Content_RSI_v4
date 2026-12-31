// Antigravity (agy) CLI 执行器：按会话拉起 stream-json 流式对话、注入实时引导环境、处理超时与秒停。
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createSettlementTracker, formatStepLine, safeJsonParse, selectFinalResponse,
} from './protocol.ts'

export type AgyRunParams = {
  prompt: string
  cwd: string
  conversationId?: string
  model: string
  effort: string
  readOnly: boolean
  chatId: string
  messageId: string
  senderId: string
  steerFile: string
  consumedFile: string
  idleTimeoutMs: number
  timeoutMs: number
  onInit?: (conversationId: string) => void
  onStep?: (stepLine: string) => void
  onDelta?: (segmentText: string) => void
  onSteerConsumed?: (messageId: string) => void
}

export type AgyRunResult = {
  exitCode: number
  conversationId: string
  response: string
  aborted: boolean
  abortReason: string
  timedOut: boolean
  stderr: string
  elapsedSec: number
}

export type AgyRunHandle = {
  promise: Promise<AgyRunResult>
  abort: (reason: string) => void
}

export type AgyRunner = {
  start: (params: AgyRunParams) => AgyRunHandle
  compact: (conversationId: string, cwd: string) => Promise<{ ok: boolean; detail: string }>
}

export function resolveAgyBin(configured?: string): string {
  if (configured && configured.trim()) return configured.trim()
  const local = join(homedir(), '.local', 'bin', 'agy')
  return existsSync(local) ? local : 'agy'
}

export function createAgyRunner(
  configuredBin: string,
  log: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, meta?: Record<string, unknown>) => void,
): AgyRunner {
  const bin = resolveAgyBin(configuredBin)

  function start(params: AgyRunParams): AgyRunHandle {
    const startedAt = Date.now()
    const safePrompt = params.prompt.length > 180_000
      ? params.prompt.slice(0, 180_000) + '\n\n[输入过长已截断]'
      : params.prompt
    const args = ['--output-format', 'stream-json']
    if (params.readOnly) args.push('--mode', 'plan')
    else args.push('--dangerously-skip-permissions')
    if (params.conversationId) args.push('--conversation', params.conversationId)
    if (params.model) args.push('--model', params.model)
    if (params.effort) args.push('--effort', params.effort)
    // agy 1.6+ 的 -p 是带值参数，用 -p=<prompt> 绑定避免以 - 开头的文本被误解析为 flag。
    args.push(`-p=${safePrompt}`)

    // 显式剥离旧桥的 FEISHU_BRIDGE_ACTIVE，确保全局旧 hook 零开销跳过，仅激活 V4 总管自身的 .agents/hooks.json。
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.FEISHU_BRIDGE_ACTIVE
    env.FORCE_COLOR = '0'
    env.V4_STEWARD_ACTIVE = '1'
    env.V4_STEWARD_NODE_BIN = process.execPath
    env.V4_STEWARD_CHAT_ID = params.chatId
    env.V4_STEWARD_MSG_ID = params.messageId
    env.V4_STEWARD_SENDER_ID = params.senderId
    env.V4_STEWARD_STEER_FILE = params.steerFile
    env.V4_STEWARD_CONSUMED_FILE = params.consumedFile

    let proc: ChildProcess | null = null
    let aborted = false
    let abortReason = ''
    let timedOut = false
    let conversationId = params.conversationId || ''
    let initNotified = false
    let streamText = ''
    let lastSegment = ''
    let finalResponse = ''
    let stderr = ''
    let settled = false
    let settledByPostResult = false
    const consumedIds = new Set<string>()
    const tracker = createSettlementTracker()

    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let wallTimer: ReturnType<typeof setTimeout> | null = null
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let steerPoll: ReturnType<typeof setInterval> | null = null

    const clearTimers = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      if (wallTimer) { clearTimeout(wallTimer); wallTimer = null }
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
      if (killTimer) { clearTimeout(killTimer); killTimer = null }
      if (steerPoll) { clearInterval(steerPoll); steerPoll = null }
    }

    const terminate = (reason: string, isTimeout = false) => {
      if (aborted || settled) return
      aborted = true
      abortReason = reason
      if (isTimeout) timedOut = true
      clearTimers()
      if (proc && !proc.killed) {
        try { proc.kill('SIGTERM') } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          try { proc?.kill('SIGKILL') } catch { /* ignore */ }
        }, 1500)
      }
    }

    const pollConsumed = () => {
      if (!params.consumedFile || !existsSync(params.consumedFile)) return
      try {
        const lines = readFileSync(params.consumedFile, 'utf8').split('\n')
        for (const line of lines) {
          if (!line.trim()) continue
          const obj = safeJsonParse<{ messageId?: string }>(line)
          const mid = obj?.messageId || ''
          if (mid && !consumedIds.has(mid)) {
            consumedIds.add(mid)
            params.onSteerConsumed?.(mid)
          }
        }
      } catch { /* ignore */ }
    }

    const rearmIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      if (params.idleTimeoutMs > 0 && !aborted && !settled) {
        idleTimer = setTimeout(() => terminate('idle_timeout', true), params.idleTimeoutMs)
      }
    }

    const armPostResultSettle = () => {
      if (settleTimer || aborted || settled) return
      settleTimer = setTimeout(() => {
        if (aborted || settled) return
        settledByPostResult = true
        log('WARN', 'agy 输出终态后进程未退出，主动收尾', { conversationId: conversationId.slice(0, 12) })
        if (proc && !proc.killed) {
          try { proc.kill('SIGTERM') } catch { /* ignore */ }
          killTimer = setTimeout(() => {
            try { proc?.kill('SIGKILL') } catch { /* ignore */ }
          }, 1500)
        }
      }, 5000)
    }

    log('INFO', '启动 agy 回合', {
      resume: Boolean(params.conversationId),
      model: params.model,
      effort: params.effort,
      readOnly: params.readOnly,
      chatId: params.chatId,
    })

    proc = spawn(bin, args, {
      cwd: params.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    rearmIdle()
    if (params.timeoutMs > 0) {
      wallTimer = setTimeout(() => terminate('wall_timeout', true), params.timeoutMs)
    }
    steerPoll = setInterval(pollConsumed, 800)

    let rem = ''
    const handleLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      const obj = safeJsonParse<Record<string, unknown>>(trimmed)
      if (!obj) return

      if (typeof obj.conversation_id === 'string' && obj.conversation_id) {
        conversationId = obj.conversation_id
        if (!initNotified) {
          initNotified = true
          params.onInit?.(conversationId)
        }
      }

      if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
        const su = obj.step_update as Record<string, unknown>
        if (typeof su.conversation_id === 'string' && su.conversation_id) {
          conversationId = su.conversation_id
          if (!initNotified) {
            initNotified = true
            params.onInit?.(conversationId)
          }
        }
        if (su.step_type === 'tool') {
          if (su.state !== 'DONE') lastSegment = ''
          const lineTxt = formatStepLine(su)
          if (lineTxt) params.onStep?.(lineTxt)
        } else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
          streamText += su.text_delta
          lastSegment += su.text_delta
          params.onDelta?.(lastSegment)
        }
      } else if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
        const res = obj.result as Record<string, unknown>
        if (typeof res.conversation_id === 'string' && res.conversation_id) {
          conversationId = res.conversation_id
        }
        if (typeof res.response === 'string' && res.response.trim()) {
          finalResponse = res.response
        }
      }

      pollConsumed()
      const state = tracker.observe(obj)
      if (state.settleMode === 'post_result') armPostResultSettle()
    }

    proc.stdout?.on('data', (chunk: Buffer) => {
      rearmIdle()
      rem += chunk.toString('utf8')
      let idx: number
      while ((idx = rem.indexOf('\n')) >= 0) {
        const line = rem.slice(0, idx)
        rem = rem.slice(idx + 1)
        handleLine(line)
      }
    })

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000)
    })

    const promise = new Promise<AgyRunResult>(resolve => {
      const finish = (code: number) => {
        if (settled) return
        settled = true
        if (rem.trim()) handleLine(rem)
        pollConsumed()
        clearTimers()
        const response = selectFinalResponse({ finalResponse, lastSegment, streamText })
        const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
        log('INFO', 'agy 回合结束', {
          exitCode: code,
          aborted,
          abortReason,
          elapsedSec,
          conversationId: conversationId.slice(0, 12),
          chars: response.length,
        })
        resolve({
          exitCode: aborted ? 130 : (settledByPostResult && response ? 0 : code),
          conversationId,
          response,
          aborted,
          abortReason,
          timedOut,
          stderr: stderr.trim(),
          elapsedSec,
        })
      }

      proc!.once('close', code => finish(code ?? 1))
      proc!.once('error', err => {
        stderr = (stderr + '\n' + err.message).trim()
        finish(1)
      })
    })

    return {
      promise,
      abort: (reason: string) => terminate(reason, false),
    }
  }

  function compact(conversationId: string, cwd: string): Promise<{ ok: boolean; detail: string }> {
    return new Promise(resolve => {
      const child = spawn(bin, ['conversations', 'compact', conversationId], {
        cwd,
        env: { ...process.env, FORCE_COLOR: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      let err = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        resolve({ ok: false, detail: '压缩超时' })
      }, 90000)
      child.stdout?.on('data', d => { out += d.toString('utf8') })
      child.stderr?.on('data', d => { err += d.toString('utf8') })
      child.once('error', e => {
        clearTimeout(timer)
        resolve({ ok: false, detail: e.message })
      })
      child.once('close', code => {
        clearTimeout(timer)
        const text = (out || err).trim().slice(0, 240)
        resolve({ ok: code === 0, detail: text || (code === 0 ? '已完成压缩' : `exit ${code}`) })
      })
    })
  }

  return { start, compact }
}
