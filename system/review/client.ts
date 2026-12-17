import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const watchFrames = {minimum: 0, default: 12, maximum: 16} as const
export const watchRate = {minimum: 0.25, default: 1, maximum: 2} as const
export const frameCount = {minimum: 1, default: 1, maximum: 16} as const
export const frameInterval = {minimum: 0.001, default: 0.1} as const

// Each protocol change gets its own broker. Older brokers keep serving the sessions
// that started them, and new sessions share one that opens windows on demand.
export function reviewSocket() {
  if (process.platform === 'win32') return '\\\\.\\pipe\\content-rsi-v4-review-v4-' + userInfo().username
  let base = tmpdir()
  try { base = realpathSync(base) } catch { /* use as is */ }
  const path = join(base, 'Content_RSI_v4-review-v4', 'broker.sock')
  if (path.length <= 100) return path
  // Unix socket paths are short. Fall back to a per-user private directory in /tmp.
  const tag = createHash('sha256').update(path).digest('hex').slice(0, 10)
  return join('/tmp', 'Content_RSI_v4-review-' + process.getuid!() + '-' + tag, 'broker.sock')
}

export function prepareDir(dir:string) {
  if (process.platform === 'win32') return
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o077))
    throw new Error('观看代理目录权限异常：' + dir)
}

type Reply = {id:number, ok:boolean, result?:unknown, error?:string}

export class BrokerClient {
  private next = 1
  private pending = new Map<number, {ok:(v:any)=>void, fail:(e:Error)=>void}>()
  closed = false
  private socket:Socket
  private constructor(socket:Socket) {
    this.socket = socket
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      for (let i; (i = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        let reply:Reply
        try { reply = JSON.parse(line) } catch { continue }
        const p = this.pending.get(reply.id)
        if (!p) continue
        this.pending.delete(reply.id)
        if (reply.ok) p.ok(reply.result)
        else p.fail(new Error(reply.error || '观看代理出错'))
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.closed = true
      for (const p of this.pending.values()) p.fail(new Error('观看代理连接已断开'))
      this.pending.clear()
    })
  }
  static open(path:string, timeout = 3000) {
    return new Promise<BrokerClient>((ok, fail) => {
      const socket = connect(path)
      const timer = setTimeout(() => { socket.destroy(); fail(new Error('观看代理无响应')) }, timeout)
      socket.once('connect', () => { clearTimeout(timer); ok(new BrokerClient(socket)) })
      socket.once('error', e => { clearTimeout(timer); fail(e) })
    })
  }
  request<T = any>(op:string, args:object = {}, timeout = 60000):Promise<T> {
    if (this.closed) return Promise.reject(new Error('观看代理连接已断开'))
    const id = this.next++
    return new Promise<T>((ok, fail) => {
      const timer = setTimeout(() => { this.pending.delete(id); fail(new Error('观看代理操作超时')) }, timeout)
      this.pending.set(id, {ok: v => { clearTimeout(timer); ok(v) }, fail: e => { clearTimeout(timer); fail(e) }})
      this.socket.write(JSON.stringify({...args, id, op}) + '\n')
    })
  }
  close() { this.socket.end() }
}

// Start the shared broker on first use. A concurrent start keeps exactly one.
export async function ensureBroker(path:string) {
  try { return await BrokerClient.open(path) } catch { /* start it below */ }
  const dir = join(path, '..')
  prepareDir(dir)
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'broker.ts'), path], {
    detached: true, stdio: 'ignore', env: process.env, windowsHide: true,
  })
  child.unref()
  for (let i = 0; i < 100; i++) {
    await sleep(100)
    try { return await BrokerClient.open(path) } catch { /* not listening yet */ }
  }
  throw new Error('无法启动观看代理')
}

// Called after every writing turn: close this session's window if one is left.
export async function endReview(path:string, session:string) {
  if (process.platform !== 'win32' && !existsSync(path)) return false
  let client:BrokerClient|undefined
  try {
    client = await BrokerClient.open(path)
    return (await client.request<{closed:boolean}>('end', {session}, 15000)).closed
  } catch { return false }
  finally { client?.close() }
}
