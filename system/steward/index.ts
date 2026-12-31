// V4 飞书 RSI 总管入口：npm run -s v4 -- steward [init | status | stop | --check | --detach]
import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { home, readJSON, writeJSON } from '../workshop/files.ts'
import { createAgyRunner, resolveAgyBin } from './agy.ts'
import { createLarkClient, resolveLarkBin } from './lark.ts'
import { sanitizeText, type StewardConfig } from './protocol.ts'
import { createRouter } from './router.ts'

export type StewardHealth = {
  pid: number
  subscriberPid: number | null
  connected: boolean
  botOpenId: string
  model: string
  effort: string
  activeRuns: number
  sessions: number
  startedAt: string
  updatedAt: string
  lastError: string
}

const DEFAULT_CONFIG: StewardConfig = {
  botName: 'RSI总管',
  botOpenId: '',
  ownerOpenIds: [],
  groups: [],
  model: 'gemini-4-neon',
  effort: 'xhigh',
  workspaceDir: home,
  larkBin: '',
  agyBin: '',
  maxMessageAgeMs: 10 * 60 * 1000,
  coalesceMs: 2500,
  coalesceMaxWaitMs: 6000,
  patchIntervalMs: 2500,
  turnIdleTimeoutMs: 20 * 60 * 1000,
  turnTimeoutMs: 45 * 60 * 1000,
  mediaRetentionHours: 24,
}

export function defaultStateDir(): string {
  return resolve(process.env.CONTENT_RSI_V4_STEWARD_DIR || join(home, '.Content_RSI_v4', 'steward'))
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function loadConfig(stateDir: string): StewardConfig {
  const file = join(stateDir, 'config.json')
  if (!existsSync(file)) throw new Error(`未找到总管配置：${file}（请先运行 npm run -s v4 -- steward init）`)
  const raw = readJSON<Partial<StewardConfig>>(file)
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    ownerOpenIds: Array.isArray(raw.ownerOpenIds) ? raw.ownerOpenIds.map(String) : [],
    groups: Array.isArray(raw.groups) ? raw.groups.map(String) : [],
    workspaceDir: resolve(raw.workspaceDir || home),
    larkBin: resolveLarkBin(raw.larkBin),
    agyBin: resolveAgyBin(raw.agyBin),
  }
}

export function initConfig(stateDir: string): { file: string; created: boolean } {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, 'config.json')
  if (existsSync(file)) return { file, created: false }
  writeJSON(file, {
    botName: DEFAULT_CONFIG.botName,
    botOpenId: '',
    ownerOpenIds: [],
    groups: [],
    model: DEFAULT_CONFIG.model,
    effort: DEFAULT_CONFIG.effort,
    workspaceDir: home,
    larkBin: resolveLarkBin(),
    agyBin: resolveAgyBin(),
  })
  return { file, created: true }
}

function readLock(stateDir: string): { pid: number; startedAt: string } | null {
  const file = join(stateDir, 'steward.lock')
  if (!existsSync(file)) return null
  try {
    const rec = readJSON<{ pid?: number; startedAt?: string }>(file)
    return rec.pid ? { pid: rec.pid, startedAt: rec.startedAt || '' } : null
  } catch {
    return null
  }
}

function acquireLock(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, 'steward.lock')
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n'
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, payload, { flag: 'wx', mode: 0o600 })
      return () => {
        if (readLock(stateDir)?.pid === process.pid) rmSync(file, { force: true })
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      const existing = readLock(stateDir)
      if (existing && pidAlive(existing.pid)) {
        throw new Error(`V4 飞书总管已在运行（PID ${existing.pid}），拒绝双开订阅`)
      }
      rmSync(file, { force: true })
    }
  }
  throw new Error('无法获取 V4 飞书总管进程锁')
}

function makeLogger(stateDir: string, echo: (s: string) => void) {
  const logFile = join(stateDir, 'steward.log')
  return (level: 'INFO' | 'WARN' | 'ERROR', msg: string, meta?: Record<string, unknown>) => {
    const line = `[${new Date().toISOString()}] [${level}] ${sanitizeText(msg)}${meta ? ' ' + sanitizeText(JSON.stringify(meta)) : ''}`
    try { appendFileSync(logFile, line + '\n', { mode: 0o600 }) } catch { /* ignore */ }
    echo(line)
  }
}

export function readStatus(stateDir: string) {
  const lock = readLock(stateDir)
  const running = Boolean(lock && pidAlive(lock.pid))
  const healthFile = join(stateDir, 'health.json')
  const health = existsSync(healthFile) ? readJSON<StewardHealth>(healthFile) : null
  return {
    stateDir,
    running,
    pid: running ? lock!.pid : null,
    health: running ? health : null,
    log: join(stateDir, 'steward.log'),
  }
}

export async function steward(args: string[], signal: AbortSignal, echo: (s: string) => void): Promise<unknown> {
  let stateDir = defaultStateDir()
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--dir') {
      const v = args[++i]
      if (!v) throw new Error('--dir 需要目录路径')
      stateDir = resolve(v)
    } else {
      rest.push(a)
    }
  }

  const sub = rest[0] || ''
  if (sub === 'init') {
    const res = initConfig(stateDir)
    return { ...res, stateDir }
  }
  if (sub === 'status' || sub === '--status') {
    return readStatus(stateDir)
  }
  if (sub === 'stop' || sub === '--stop') {
    const lock = readLock(stateDir)
    if (!lock || !pidAlive(lock.pid)) return { stopped: false, reason: '未在运行' }
    try { process.kill(lock.pid, 'SIGTERM') } catch { /* ignore */ }
    for (let i = 0; i < 40; i++) {
      if (!pidAlive(lock.pid)) break
      await sleep(150)
    }
    if (pidAlive(lock.pid)) {
      try { process.kill(lock.pid, 'SIGKILL') } catch { /* ignore */ }
    }
    return { stopped: true, pid: lock.pid }
  }
  if (sub === '--check' || sub === 'check') {
    const cfg = loadConfig(stateDir)
    const problems: string[] = []
    if (!cfg.ownerOpenIds.length) problems.push('ownerOpenIds 为空')
    if (!existsSync(cfg.workspaceDir)) problems.push(`workspaceDir 不存在：${cfg.workspaceDir}`)
    const check = {
      ok: problems.length === 0,
      stateDir,
      workspaceDir: cfg.workspaceDir,
      model: cfg.model,
      effort: cfg.effort,
      ownerCount: cfg.ownerOpenIds.length,
      groupCount: cfg.groups.length,
      larkBin: cfg.larkBin,
      agyBin: cfg.agyBin,
      problems,
    }
    if (!check.ok) throw new Error('总管配置自检未通过：' + problems.join('；'))
    return check
  }
  if (sub === '--detach') {
    const cur = readStatus(stateDir)
    if (cur.running) return cur
    loadConfig(stateDir)
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const logFile = join(stateDir, 'steward.log')
    const fd = openSync(logFile, 'a', 0o600)
    const child = spawn(process.execPath, [
      ...process.execArgv,
      resolve(import.meta.dirname, '..', 'v4.ts'),
      'steward', '--dir', stateDir,
    ], { cwd: home, detached: true, stdio: ['ignore', fd, fd], windowsHide: true })
    closeSync(fd)
    child.unref()
    for (let i = 0; i < 30; i++) {
      await sleep(150)
      const st = readStatus(stateDir)
      if (st.running && st.pid === child.pid) return st
    }
    throw new Error(`总管后台启动失败，请查看 ${logFile}`)
  }
  if (sub) throw new Error(`未知子命令：${sub}（可用 init | status | stop | --check | --detach）`)

  const cfg = loadConfig(stateDir)
  if (!cfg.ownerOpenIds.length) throw new Error('config.json 缺少 ownerOpenIds，拒绝启动')
  if (!existsSync(cfg.workspaceDir)) throw new Error(`workspaceDir 不存在：${cfg.workspaceDir}`)

  const releaseLock = acquireLock(stateDir)
  const log = makeLogger(stateDir, echo)
  const lark = createLarkClient({ larkBin: cfg.larkBin, botOpenId: cfg.botOpenId }, log)
  const runner = createAgyRunner(cfg.agyBin, log)

  const startedAt = new Date().toISOString()
  let connected = false
  let lastError = ''
  let subHandle: { close: () => void; pid: () => number | null } | null = null

  try {
    const resolvedBot = await lark.identify()
    cfg.botOpenId = resolvedBot
    const router = createRouter({ config: cfg, stateDir, lark, runner, log })
    const healthFile = join(stateDir, 'health.json')
    const writeHealth = () => {
      const snap: StewardHealth = {
        pid: process.pid,
        subscriberPid: subHandle?.pid() ?? null,
        connected,
        botOpenId: cfg.botOpenId,
        model: cfg.model,
        effort: cfg.effort,
        activeRuns: router.activeCount(),
        sessions: router.sessionCount(),
        startedAt,
        updatedAt: new Date().toISOString(),
        lastError,
      }
      writeJSON(healthFile, snap)
    }

    writeHealth()
    subHandle = lark.subscribe(
      ev => router.handleEvent(ev),
      () => {
        connected = true
        lastError = ''
        log('INFO', 'V4 飞书总管已连接', { botOpenId: cfg.botOpenId, model: cfg.model, effort: cfg.effort, groups: cfg.groups.length })
        writeHealth()
      },
      reason => {
        connected = false
        lastError = reason
        writeHealth()
      },
    )

    const healthTimer = setInterval(writeHealth, 10000)
    const cleanupTimer = setInterval(() => router.cleanupMedia(), 60 * 60 * 1000)
    router.cleanupMedia()

    await new Promise<void>(resolve => {
      if (signal.aborted) return resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
    })

    clearInterval(healthTimer)
    clearInterval(cleanupTimer)
    subHandle.close()
    router.shutdown()
    connected = false
    writeHealth()
    log('INFO', 'V4 飞书总管已安全停止')
    return undefined
  } finally {
    releaseLock()
  }
}
