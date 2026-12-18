// One background process per workshop profile runs the workshop's own headless Chrome.
// Only one Chrome can hold a profile, so every production shares it: a login, or a
// site refreshing its cookies, reaches all of them at once and Chrome saves it. Each
// writing turn gets its own window. There is no session limit. A window opens on the
// first look at the review and closes when idle or when the turn ends. Chrome starts
// on demand, needs no approval, and closes when nothing has used it for a while.
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Chrome } from './cdp.ts'
import { frameCount, frameInterval, prepareDir, watchFrames, watchRate } from './client.ts'
import { checkReviewUrl, ReviewWindow } from './viewer.ts'

const ms = (name:string, fallback:number) => {
  const value = Number(process.env[name] ?? fallback)
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}
const LINGER = ms('CONTENT_RSI_V4_REVIEW_LINGER_MS', 5 * 60 * 1000)
const IDLE = ms('CONTENT_RSI_V4_REVIEW_IDLE_MS', 10 * 60 * 1000)
const clamp = (v:unknown, lo:number, hi:number, fallback:number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback
const optional = (v:unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

// Some sites reload the same review just after it opens: Bilibili moves to /zh-Hans/ a few
// seconds in. A look cut short by such a reload is taken once more on the reloaded page.
// The reload's commit can arrive just after the failed call, so it gets a moment to show up.
async function steady<T>(view:ReviewWindow, look:()=>Promise<T>) {
  const reloads = view.reloads
  try { return await look() } catch (e) {
    if (!view.gone && view.reloads === reloads) await sleep(500)
    if (view.gone || view.reloads === reloads) throw e
    return look()
  }
}

type Session = {
  token:string, url:string, clients:Set<Socket>, ended?:boolean, view?:ReviewWindow, opening?:Promise<ReviewWindow>,
  queue:Promise<unknown>, idle?:NodeJS.Timeout, position?:number,
}
type Request = {id:number, op:string, [key:string]:unknown}

export class Broker {
  private chrome?:Chrome
  private launching?:Promise<Chrome>
  private sessions = new Map<string, Session>()
  private clients = new Set<Socket>()
  private exitTimer?:NodeJS.Timeout
  private bound = new WeakMap<Socket, Session>()
  private closing = false
  private dir:string
  private profile:string
  private onExit:()=>void
  constructor(dir:string, profile:string, onExit:()=>void) { this.dir = dir; this.profile = profile; this.onExit = onExit }

  log(text:string) {
    try {
      const file = join(this.dir, 'broker.log')
      if (existsSync(file) && statSync(file).size > 256 * 1024) rmSync(file)
      appendFileSync(file, new Date().toISOString() + ' ' + text.replace(/\s+/g, ' ').slice(0, 400) + '\n', {mode: 0o600})
    } catch { /* logging is best effort */ }
  }

  private browser() {
    if (this.chrome?.open) return Promise.resolve(this.chrome)
    this.launching ??= (async () => {
      try {
        const chrome = await Chrome.launch(this.profile, {headless: true})
        this.chrome = chrome
        this.log('chrome started')
        void chrome.closed.then(() => {
          if (this.chrome === chrome) this.chrome = undefined
          this.log('chrome exited')
          for (const s of this.sessions.values()) s.view?.dispose()
          this.schedule()
        })
        return chrome
      } finally { this.launching = undefined }
    })()
    return this.launching
  }

  private async view(s:Session) {
    if (s.ended) throw new Error('本次制作的观看已结束')
    if (s.view && !s.view.gone) return s.view
    s.opening ??= (async () => {
      try {
        const chrome = await this.browser()
        const view:ReviewWindow = await ReviewWindow.open(chrome, s.url, () => {
          if (s.view === view) s.view = undefined
          this.schedule()
        })
        s.view = view
        this.log('window opened')
        return view
      } finally { s.opening = undefined }
    })()
    return s.opening
  }

  private async closeView(s:Session, why:string) {
    clearTimeout(s.idle)
    const view = s.view
    if (!view) return false
    s.view = undefined
    s.position = await view.page<{time:number}>('status').then(r => r?.time, () => undefined) ?? s.position
    await view.close()
    this.log('window closed: ' + why)
    this.schedule()
    return true
  }

  // Operations on one window run in order. Different sessions never wait for each other.
  private run<T>(s:Session, fn:()=>Promise<T>) {
    clearTimeout(s.idle)
    const next = s.queue.then(fn, fn)
    s.queue = next.catch(() => {}).then(() => {
      if (s.view && !s.view.gone) s.idle = setTimeout(() => void this.closeView(s, 'idle'), IDLE)
    })
    return next
  }

  private async handle(socket:Socket, req:Request):Promise<unknown> {
    if (req.op === 'ping') return {pid: process.pid}
    if (this.closing) throw new Error('工坊浏览器正在关闭，请稍后重试')
    // login needs the profile to itself. Only a broker no production is using steps aside.
    if (req.op === 'quit') {
      const busy = [...this.sessions.values()].filter(s => s.clients.size).length
      if (busy) throw new Error('有 ' + busy + ' 个制作会话正在使用工坊浏览器，请等它们结束后再登录')
      setImmediate(() => void this.shutdown())
      return {quit: true}
    }
    if (req.op === 'end') {
      const s = this.sessions.get(String(req.session))
      if (!s) return {closed: false}
      s.ended = true
      const closed = await this.run(s, () => this.closeView(s, 'session ended'))
      if (!s.clients.size) this.sessions.delete(s.token)
      return {closed}
    }
    if (req.op === 'hello') {
      const token = String(req.session)
      if (!/^[0-9a-f-]{36}$/i.test(token)) throw new Error('会话标识无效')
      const url = checkReviewUrl(String(req.url))
      const s = this.sessions.get(token) ?? {token, url, clients: new Set<Socket>(), queue: Promise.resolve()}
      if (s.url !== url) throw new Error('会话与测评链接不一致')
      this.sessions.set(token, s)
      s.clients.add(socket)
      this.bound.set(socket, s)
      return {ok: true}
    }
    const s = this.bound.get(socket)
    if (!s) throw new Error('请先登记会话')
    // Without a start, a look continues where this session last looked, or at the beginning.
    if (req.op === 'watch') return this.run(s, async () => {
      const view = await this.view(s)
      const start = optional(req.start) ?? s.position ?? 0
      const result = await steady(view, () => view.watch({
        start,
        seconds: clamp(req.seconds, 1, 180, 60),
        frames: Math.round(clamp(req.frames, watchFrames.minimum, watchFrames.maximum, watchFrames.default)),
        rate: clamp(req.rate, watchRate.minimum, watchRate.maximum, watchRate.default),
        width: Math.round(clamp(req.width, 240, 1280, 640)),
      }))
      s.position = result.to
      return {...result, info: req.info ? await view.info().catch(() => undefined) : undefined}
    })
    if (req.op === 'probe') return this.run(s, async () => {
      const view = await this.view(s)
      return steady(view, () => view.probe(Math.round(clamp(req.ready, 1000, 120000, 60000))))
    })
    if (req.op === 'frame') return this.run(s, async () => {
      const {count = frameCount.default, interval = frameInterval.default} = req
      if (typeof count !== 'number' || !Number.isInteger(count) || count < frameCount.minimum || count > frameCount.maximum)
        throw new Error('count 必须是 1 到 ' + frameCount.maximum + ' 之间的整数')
      if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < frameInterval.minimum)
        throw new Error('interval 必须至少为 ' + frameInterval.minimum + ' 秒')
      const view = await this.view(s)
      const at = optional(req.at) ?? s.position ?? 0
      const result = await steady(view, () => view.stills({at, count, interval, width: Math.round(clamp(req.width, 240, 1600, 1280))}))
      s.position = result.status.time
      return {...result, info: req.info ? await view.info().catch(() => undefined) : undefined}
    })
    throw new Error('未知操作')
  }

  accept(socket:Socket) {
    clearTimeout(this.exitTimer)
    this.clients.add(socket)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      if (buffer.length > 1024 * 1024) return socket.destroy()
      for (let i; (i = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        let req:Request
        try { req = JSON.parse(line) } catch { continue }
        void this.handle(socket, req).then(
          result => ({id: req.id, ok: true, result}),
          (e:Error) => ({id: req.id, ok: false, error: String(e?.message ?? e).slice(0, 500)}),
        ).then(reply => { if (!socket.destroyed) socket.write(JSON.stringify(reply) + '\n') })
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.clients.delete(socket)
      const s = this.bound.get(socket)
      if (s) {
        s.clients.delete(socket)
        // Abort an in-flight probe immediately when its CLI disconnects. Other windows stay open.
        if (!s.clients.size) {
          this.sessions.delete(s.token)
          s.ended = true
          clearTimeout(s.idle)
          if (s.view) void s.view.close()
          else if (s.opening) void s.opening.then(view => view.close()).catch(() => {})
        }
      }
      this.schedule()
    })
  }

  private schedule(delay = this.chrome ? LINGER : Math.min(LINGER, 60000)) {
    clearTimeout(this.exitTimer)
    const busy = this.clients.size || [...this.sessions.values()].some(s => s.view || s.opening)
    if (busy) return
    this.exitTimer = setTimeout(() => this.shutdown(), delay)
    this.exitTimer.unref?.()
  }

  async shutdown() {
    if (this.closing) return
    this.closing = true
    for (const s of this.sessions.values()) await this.closeView(s, 'shutdown').catch(() => {})
    await this.launching?.catch(() => {})
    await this.chrome?.close()
    this.log('exit')
    this.onExit()
  }
  // The launcher polls for the new socket for up to ten seconds. Even with
  // zero linger, keep the listener alive until that first client can connect.
  start() { this.schedule(15000) }
}

async function main(socket:string, profile:string) {
  if (!socket || !profile) throw new Error('usage: broker.ts <socket> <profile>')
  const dir = dirname(socket)
  prepareDir(dir)
  const lock = join(dir, 'broker.pid')
  const take = () => { writeFileSync(lock, String(process.pid), {flag: 'wx', mode: 0o600}); return true }
  try { take() } catch {
    const pid = Number(readFileSync(lock, 'utf8'))
    let alive = false
    try { process.kill(pid, 0); alive = Number.isSafeInteger(pid) && pid > 1 } catch { /* stale */ }
    if (alive) return
    rmSync(lock, {force: true})
    try { take() } catch { return }
  }
  const cleanup = () => {
    try { if (readFileSync(lock, 'utf8') === String(process.pid)) { rmSync(socket, {force: true}); rmSync(lock, {force: true}) } } catch { /* gone */ }
  }
  if (process.platform !== 'win32') rmSync(socket, {force: true})
  const server = createServer(s => broker.accept(s))
  const broker = new Broker(dir, profile, () => { server.close(); cleanup(); process.exit(0) })
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, () => void broker.shutdown())
  process.on('uncaughtException', e => { broker.log('error ' + e.message) })
  process.on('unhandledRejection', e => { broker.log('error ' + String((e as Error)?.message ?? e)) })
  process.title = 'Content_RSI_v4 review browser'
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(socket, ok) })
  broker.log('listening')
  broker.start()
}

if (process.argv[1] && import.meta.filename === process.argv[1]) void main(process.argv[2], process.argv[3]).catch(() => process.exit(1))
