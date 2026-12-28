import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { reviewProfile } from './cdp.ts'
import type { Download } from './download.ts'
import type { Level } from './page.ts'

export const frameCount = {minimum: 1, default: 1, maximum: 16} as const
export const frameInterval = {minimum: 0.001, default: 0.1} as const

// One broker per workshop profile. The address depends only on the profile, so make,
// login and every viewer command reach the same one whatever their temporary directory.
// Unix socket paths are short, so it lives in a private per-user directory in /tmp.
export function reviewSocket(profile = reviewProfile()) {
  const tag = createHash('sha256').update(profile).digest('hex').slice(0, 12)
  if (process.platform === 'win32') return '\\\\.\\pipe\\content-rsi-v4-review-' + userInfo().username + '-' + tag
  return join('/tmp', 'Content_RSI_v4-review-' + process.getuid!() + '-' + tag, 'broker.sock')
}

export function prepareDir(dir:string) {
  if (process.platform === 'win32') return
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o077))
    throw new Error('观看代理目录权限异常：' + dir)
}

type Reply = {id:number, ok:boolean, result?:unknown, error?:string, level?:Level}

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
        else p.fail(Object.assign(new Error(reply.error || '观看代理出错'), reply.level ? {level: reply.level} : {}))
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.closed = true
      for (const p of this.pending.values()) p.fail(new Error('观看代理连接已断开'))
      this.pending.clear()
    })
  }
  static open(path:string, timeout = 3000, signal?:AbortSignal) {
    return new Promise<BrokerClient>((ok, fail) => {
      const socket = connect({path, signal})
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
export async function ensureBroker(path:string, profile:string, signal?:AbortSignal) {
  signal?.throwIfAborted()
  try { return await BrokerClient.open(path, 3000, signal) } catch { signal?.throwIfAborted() }
  const dir = join(path, '..')
  prepareDir(dir)
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'broker.ts'), path, profile], {
    detached: true, stdio: 'ignore', env: process.env, windowsHide: true,
  })
  child.unref()
  for (let i = 0; i < 100; i++) {
    await sleep(100, undefined, {signal})
    try { return await BrokerClient.open(path, 3000, signal) } catch { signal?.throwIfAborted() }
  }
  throw new Error('无法启动观看代理')
}

export type Probe = {title?:string, duration:number, frames:number, subtitles?:string[], login?:boolean}
// Before any model is called: open the review in the workshop browser, play a few seconds and
// look at frames across it. Rejects with the reason when the review cannot be watched.
export const probeReview = (url:string, opts:LookOptions = {}) => look<Probe>('probe', url, 240000, opts)
// The probe command: play the whole review from its first second to its end. The window gives up on
// a stalled video by itself, so the limit here only has to be longer than any review.
export const playReview = (url:string, opts:LookOptions = {}) => look<Probe>('play', url, 24 * 3600 * 1000, opts)
// The download command: save a review the browser cannot play, using the site's cookies in the profile.
export const downloadReview = (url:string, opts:LookOptions = {}) => look<Download>('download', url, 3600 * 1000, opts)

// The material library: play the whole review like playReview and leave its pictures in a new folder under dir.
// limit asks for the best quality level up to that many lines. A failure at such a level carries it, and
// login names a better level the site keeps for people logged in.
export type Capture = {folder:string, duration:number, every:number, info:{title?:string, author?:string, description?:string},
  size?:string, level?:Level, login?:string, subtitles:{from:number, to:number, text:string}[]}
export const captureReview = (url:string, dir:string, limit:number, opts:LookOptions = {}) => look<Capture>('capture', url, 24 * 3600 * 1000, opts, {dir, limit})

// The workshop browser itself did not start, which says nothing about the review.
export const browserDown = (problem:string) =>
  /未找到 Google Chrome|无法启动(?:工坊浏览器|观看代理)|资料目录正被另一个 Chrome 使用|工坊浏览器正在关闭/.test(problem)

type LookOptions = {profile?:string, signal?:AbortSignal}
async function look<T>(op:'probe'|'play'|'download'|'capture', url:string, timeout:number, opts:LookOptions, extra:object = {}) {
  const profile = opts.profile ?? reviewProfile()
  const client = await ensureBroker(reviewSocket(profile), profile, opts.signal)
  try { return await client.request<T>(op, {url, ...extra}, timeout) } catch (e) {
    // Every workshop version shares one broker, and a newer look may meet one that started earlier.
    throw (e as Error).message === '未知操作' ? new Error('工坊浏览器后台还是更新前启动的，等没有制作在观看、空闲 5 分钟后再试') : e
  } finally { client.close() }
}

// login needs the profile to itself: an idle broker closes its Chrome and exits, a busy one refuses.
export async function stopBroker(path:string) {
  let client:BrokerClient
  try { client = await BrokerClient.open(path) } catch { return false }
  try { await client.request('quit', {}, 30000) } finally { client.close() }
  for (let i = 0; i < 300; i++) {
    try { (await BrokerClient.open(path, 1000)).close() } catch { return true }
    await sleep(100)
  }
  throw new Error('工坊浏览器没有按时关闭，请稍后重试')
}
