// One background process keeps one remote debugging connection to the desktop
// Chrome, because Chrome asks the user to approve every new connection. Each
// production session gets its own window through it. There is no session limit.
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { Chrome, chromeEndpoint } from './cdp.ts'
import { frameCount, frameInterval, prepareDir, watchFrames, watchRate } from './client.ts'
import { checkReviewUrl, ReviewWindow } from './viewer.ts'

const ms = (name:string, fallback:number) => {
  const value = Number(process.env[name] ?? fallback)
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}
const LINGER = ms('CONTENT_RSI_V4_CHROME_LINGER_MS', 2 * 60 * 60 * 1000)
const IDLE = ms('CONTENT_RSI_V4_REVIEW_IDLE_MS', 10 * 60 * 1000)
const WAIT = ms('CONTENT_RSI_V4_CHROME_WAIT_MS', 3 * 60 * 1000)
const clamp = (v:unknown, lo:number, hi:number, fallback:number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback
const optional = (v:unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

type Session = {
  token:string, url:string, clients:Set<Socket>, ended?:boolean, view?:ReviewWindow, opening?:Promise<ReviewWindow>,
  queue:Promise<unknown>, idle?:NodeJS.Timeout, position?:number, slot?:number,
}
type Request = {id:number, op:string, [key:string]:unknown}

export class Broker {
  private chrome?:Chrome
  private connecting?:Promise<Chrome>
  private sessions = new Map<string, Session>()
  private clients = new Set<Socket>()
  private exitTimer?:NodeJS.Timeout
  private bound = new WeakMap<Socket, Session>()
  private dir:string
  private onExit:()=>void
  constructor(dir:string, onExit:()=>void) { this.dir = dir; this.onExit = onExit }

  log(text:string) {
    try {
      const file = join(this.dir, 'broker.log')
      if (existsSync(file) && statSync(file).size > 256 * 1024) rmSync(file)
      appendFileSync(file, new Date().toISOString() + ' ' + text.replace(/\s+/g, ' ').slice(0, 400) + '\n', {mode: 0o600})
    } catch { /* logging is best effort */ }
  }

  private connect() {
    if (this.chrome?.open) return Promise.resolve(this.chrome)
    this.connecting ??= (async () => {
      try {
        const chrome = await Chrome.connect(await chromeEndpoint(), WAIT)
        this.chrome = chrome
        this.log('connected')
        void chrome.closed.then(() => {
          if (this.chrome === chrome) this.chrome = undefined
          this.log('disconnected')
          for (const s of this.sessions.values()) s.view?.dispose()
          this.schedule()
        })
        await this.sweep(chrome)
        return chrome
      } finally { this.connecting = undefined }
    })()
    return this.connecting
  }

  // Windows left by a crashed broker are closed on the next connection.
  private registry() { return join(this.dir, 'windows.json') }
  private remember() {
    const ids = [...this.sessions.values()].flatMap(s => s.view && !s.view.gone ? [s.view.targetId] : [])
    try { writeFileSync(this.registry(), JSON.stringify(ids), {mode: 0o600}) } catch { /* best effort */ }
  }
  private async sweep(chrome:Chrome) {
    let ids:unknown = []
    try { ids = JSON.parse(readFileSync(this.registry(), 'utf8')) } catch { /* nothing recorded */ }
    const live = new Set([...this.sessions.values()].flatMap(s => s.view ? [s.view.targetId] : []))
    for (const id of Array.isArray(ids) ? ids : [])
      if (typeof id === 'string' && !live.has(id)) await chrome.send('Target.closeTarget', {targetId: id}).catch(() => {})
    this.remember()
  }

  private async view(s:Session) {
    if (s.ended) throw new Error('本次制作的观看已结束')
    if (s.view && !s.view.gone) return {view: s.view, fresh: false}
    if (!s.opening) {
      // Reserve a screen slot before any await, so windows opened together never stack exactly.
      const used = new Set([...this.sessions.values()].flatMap(o => o !== s && (o.opening || o.view) ? [o.slot] : []))
      s.slot = 0
      while (used.has(s.slot) && s.slot < 11) s.slot++
    }
    s.opening ??= (async () => {
      try {
        const chrome = await this.connect()
        const view:ReviewWindow = await ReviewWindow.open(chrome, s.url, s.slot ?? 0, () => {
          if (s.view === view) s.view = undefined
          this.remember()
          this.schedule()
        })
        s.view = view
        this.remember()
        this.log('window opened')
        return view
      } finally { s.opening = undefined }
    })()
    return {view: await s.opening, fresh: true}
  }

  private async closeView(s:Session, why:string) {
    clearTimeout(s.idle)
    const view = s.view
    if (!view) return false
    s.view = undefined
    s.position = await view.page<{time:number}>('status').then(r => r?.time, () => undefined) ?? s.position
    await view.close()
    this.remember()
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
    if (req.op === 'open') return this.run(s, async () => {
      const {view, fresh} = await this.view(s)
      let status = await view.ready()
      const start = optional(req.start) ?? (fresh ? s.position ?? 0 : undefined)
      if (start !== undefined) status = await view.page('seek', start)
      const info = await view.info()
      const frame = await view.frame(960)
      return {info, status, frame}
    })
    if (req.op === 'watch') return this.run(s, async () => {
      const {view, fresh} = await this.view(s)
      const result = await view.watch({
        start: optional(req.start) ?? (fresh ? s.position ?? 0 : undefined),
        seconds: clamp(req.seconds, 1, 180, 60),
        frames: Math.round(clamp(req.frames, watchFrames.minimum, watchFrames.maximum, watchFrames.default)),
        rate: clamp(req.rate, watchRate.minimum, watchRate.maximum, watchRate.default),
        width: Math.round(clamp(req.width, 240, 1280, 640)),
      })
      s.position = result.to
      return result
    })
    if (req.op === 'frame') return this.run(s, async () => {
      const {count = frameCount.default, interval = frameInterval.default} = req
      if (typeof count !== 'number' || !Number.isInteger(count) || count < frameCount.minimum || count > frameCount.maximum)
        throw new Error('count 必须是 1 到 ' + frameCount.maximum + ' 之间的整数')
      if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < frameInterval.minimum)
        throw new Error('interval 必须至少为 ' + frameInterval.minimum + ' 秒')
      const {view, fresh} = await this.view(s)
      const at = optional(req.at) ?? (fresh ? s.position : undefined)
      const result = await view.stills({at, count, interval, width: Math.round(clamp(req.width, 240, 1600, 1280))})
      s.position = result.status.time
      return result
    })
    if (req.op === 'close') return this.run(s, async () => ({closed: await this.closeView(s, 'closed by session')}))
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
        // The production session is gone. Close its window even if it never said so.
        if (!s.clients.size) {
          this.sessions.delete(s.token)
          void this.run(s, () => this.closeView(s, 'session disconnected'))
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
    for (const s of this.sessions.values()) await this.closeView(s, 'shutdown').catch(() => {})
    this.chrome?.close()
    this.log('exit')
    this.onExit()
  }
  // The launcher polls for the new socket for up to ten seconds. Even with
  // zero linger, keep the listener alive until that first client can connect.
  start() { this.schedule(15000) }
}

async function main(socket:string) {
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
  const broker = new Broker(dir, () => { server.close(); cleanup(); process.exit(0) })
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, () => void broker.shutdown())
  process.on('uncaughtException', e => { broker.log('error ' + e.message) })
  process.on('unhandledRejection', e => { broker.log('error ' + String((e as Error)?.message ?? e)) })
  process.title = 'Content_RSI_v4 review browser'
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(socket, ok) })
  broker.log('listening')
  broker.start()
}

if (process.argv[1] && import.meta.filename === process.argv[1]) void main(process.argv[2]).catch(() => process.exit(1))
