// board 子命令入口：前台启动、后台常驻（--detach / --status / --stop）与局域网地址展示。
import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { readJSON, writeJSON } from '../workshop/files.ts'
import type { Report } from '../workshop/runtime.ts'
import { startBoardServer } from './server.ts'

type BoardRecord = { pid: number; port: number; host: string; urls: string[]; startedAt: string; log: string }

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return true }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}

function recordPath(library: string) {
  return join(library, '.board.json')
}

function readRecord(library: string): BoardRecord | undefined {
  const file = recordPath(library)
  if (!existsSync(file)) return undefined
  try {
    const rec = readJSON<BoardRecord>(file)
    return alive(rec.pid) ? rec : undefined
  } catch {
    return undefined
  }
}

export async function board(library: string, args: string[], signal: AbortSignal, log: Report): Promise<object | undefined> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      detach: { type: 'boolean' },
      status: { type: 'boolean' },
      stop: { type: 'boolean' },
    },
  })
  if (positionals.length) throw new Error('board 不接受位置参数，可用 --port、--host、--detach、--status、--stop')
  const modeCount = [values.detach, values.status, values.stop].filter(Boolean).length
  if (modeCount > 1) throw new Error('--detach、--status 和 --stop 只能选一个')

  if (values.status) {
    const rec = readRecord(library)
    return rec ? { running: true, ...rec } : { running: false }
  }

  if (values.stop) {
    const rec = readRecord(library)
    if (!rec) {
      rmSync(recordPath(library), { force: true })
      return { stopped: false, message: '看板没有在后台运行' }
    }
    try { process.kill(rec.pid, 'SIGTERM') } catch { /* already gone */ }
    for (let i = 0; i < 40 && alive(rec.pid); i++) await sleep(100)
    rmSync(recordPath(library), { force: true })
    return { stopped: true, pid: rec.pid }
  }

  const host = values.host ?? '0.0.0.0'
  const port = values.port === undefined ? 4780 : Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port 需要 0 至 65535 的整数')

  if (values.detach) {
    const running = readRecord(library)
    if (running) return { running: true, alreadyRunning: true, ...running }
    const logFile = join(library, '.board.log')
    const out = openSync(logFile, 'a', 0o600)
    let child
    try {
      child = spawn(
        process.execPath,
        [...process.execArgv, process.argv[1], 'board', '--host', host, '--port', String(port)],
        { detached: true, stdio: ['ignore', out, out], windowsHide: true, env: process.env },
      )
    } finally {
      closeSync(out)
    }
    let exited: number | undefined
    child.once('exit', (code) => { exited = code ?? 1 })
    child.once('error', () => { exited = 1 })
    for (const end = Date.now() + 10_000; exited === undefined && Date.now() < end;) {
      const rec = readRecord(library)
      if (rec && rec.pid === child.pid) {
        child.unref()
        return { running: true, ...rec }
      }
      await sleep(80)
    }
    throw new Error('看板后台启动失败，请查看 ' + logFile)
  }

  const running = await startBoardServer({ library, host, port })
  const rec: BoardRecord = {
    pid: process.pid,
    port: running.port,
    host,
    urls: running.urls,
    startedAt: new Date().toISOString(),
    log: join(library, '.board.log'),
  }
  if (existsSync(library)) writeJSON(recordPath(library), rec)
  log('V4 看板已启动：' + running.urls.join('  |  '))
  log('按 Ctrl+C 停止')

  await new Promise<void>(resolve => {
    if (signal.aborted) return resolve()
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
  await running.close()
  if (readRecord(library)?.pid === process.pid) rmSync(recordPath(library), { force: true })
  return undefined
}
