// One background process per workshop profile runs the workshop's own headless Chrome.
// Only one Chrome can hold a profile, so every production shares it: a login, or a
// site refreshing its cookies, reaches all of them at once and Chrome saves it. Each
// connection gets its own window: its first look at the review opens it, and it closes
// with the connection. There is no limit on connections.
// Chrome starts on demand, needs no approval, and closes when unused for a while.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Chrome } from './cdp.ts'
import { frameCount, frameInterval, prepareDir } from './client.ts'
import { download } from './download.ts'
import { checkReviewUrl, ReviewWindow } from './viewer.ts'

const ms = (name:string, fallback:number) => {
  const value = Number(process.env[name] ?? fallback)
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}
const LINGER = ms('CONTENT_RSI_V4_REVIEW_LINGER_MS', 5 * 60 * 1000)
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

type Request = {id:number, op:string, url?:unknown, [key:string]:unknown}

class Broker {
  private chrome?:Chrome
  private launching?:Promise<Chrome>
  private clients = new Map<Socket, Promise<ReviewWindow>|undefined>()
  private exitTimer?:NodeJS.Timeout
  private closing = false
  private downloads = new Map<AbortController, Promise<unknown>>()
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
          this.schedule()
        })
        return chrome
      } finally { this.launching = undefined }
    })()
    return this.launching
  }

  private window(socket:Socket, url:string) {
    let view = this.clients.get(socket)
    if (!view) {
      view = this.browser().then(chrome => ReviewWindow.open(chrome, url))
      this.clients.set(socket, view)
    }
    return view
  }

  private async handle(socket:Socket, req:Request):Promise<unknown> {
    if (this.closing) throw new Error('工坊浏览器正在关闭，请稍后重试')
    // login needs the profile to itself. Only a broker no production is using steps aside.
    if (req.op === 'quit') {
      const busy = [...this.clients.values()].filter(Boolean).length
      if (busy) throw new Error('有 ' + busy + ' 个制作会话正在使用工坊浏览器，请等它们结束后再登录')
      setImmediate(() => void this.shutdown())
      return {quit: true}
    }
    if (req.op === 'download') return this.save(socket, checkReviewUrl(String(req.url)))
    const look = this.look(req)
    const view = await this.window(socket, checkReviewUrl(String(req.url)))
    return steady(view, () => look(view))
  }

  // Videos land beside the profile. A caller that goes away ends its download.
  private async save(socket:Socket, url:string) {
    const stop = new AbortController()
    socket.once('close', () => stop.abort())
    const cookies = await (await this.window(socket, url)).cookies()
    const saving = download(url, cookies, join(dirname(this.profile), 'downloads'), stop.signal)
    this.downloads.set(stop, saving)
    try { return await saving } finally { this.downloads.delete(stop) }
  }

  // Requests are checked before a window opens for them.
  private look(req:Request):(view:ReviewWindow)=>Promise<unknown> {
    const about = async (view:ReviewWindow) => ({info: await view.info().catch(() => undefined)})
    if (req.op === 'probe') return view => view.probe()
    if (req.op === 'play') return view => view.playThrough()
    if (req.op === 'capture') {
      const dir = String(req.dir)
      if (!isAbsolute(dir) || !statSync(dir, {throwIfNoEntry: false})?.isDirectory()) throw new Error('存放画面的目录无效')
      // Pictures go straight to disk, named by their time in milliseconds. A look taken again starts a new folder.
      return async view => {
        const folder = mkdtempSync(join(dir, 'look-'))
        try {
          return {folder, ...await view.capture(f => writeFileSync(
            join(folder, String(Math.round(f.time * 1000)).padStart(8, '0') + '.jpg'), Buffer.from(f.data, 'base64'), {mode: 0o600}),
          optional(req.limit))}
        } catch (e) {
          await view.snapshot().then(shot => writeFileSync(join(dir, 'failure.jpg'), shot, {mode: 0o600})).catch(() => {})
          // The caller may try again one level down.
          throw Object.assign(e as Error, {level: view.level})
        }
      }
    }
    if (req.op === 'watch') return async view => ({...await view.watch({
      start: optional(req.start) ?? 0,
      seconds: clamp(req.seconds, 1, 180, 60),
      frames: 12,
      width: 640,
    }), ...await about(view)})
    if (req.op === 'frame') {
      const {count = frameCount.default, interval = frameInterval.default} = req
      if (typeof count !== 'number' || !Number.isInteger(count) || count < frameCount.minimum || count > frameCount.maximum)
        throw new Error('count 必须是 1 到 ' + frameCount.maximum + ' 之间的整数')
      if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < frameInterval.minimum)
        throw new Error('interval 必须至少为 ' + frameInterval.minimum + ' 秒')
      return async view => ({...await view.stills({at: optional(req.at) ?? 0, count, interval, width: 1280}), ...await about(view)})
    }
    throw new Error('未知操作')
  }

  accept(socket:Socket) {
    clearTimeout(this.exitTimer)
    this.clients.set(socket, undefined)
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
          (e:Error & {level?:unknown}) => ({id: req.id, ok: false, error: String(e?.message ?? e).slice(0, 500), ...(e?.level ? {level: e.level} : {})}),
        ).then(reply => { if (!socket.destroyed) socket.write(JSON.stringify(reply) + '\n') })
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      const view = this.clients.get(socket)
      this.clients.delete(socket)
      // This also ends a look still in flight, such as a cancelled probe. Other windows stay open.
      void view?.then(v => v.close()).catch(() => {})
      this.schedule()
    })
  }

  private schedule(delay = this.chrome ? LINGER : Math.min(LINGER, 60000)) {
    clearTimeout(this.exitTimer)
    if (this.clients.size) return
    this.exitTimer = setTimeout(() => this.shutdown(), delay)
    this.exitTimer.unref?.()
  }

  async shutdown() {
    if (this.closing) return
    this.closing = true
    // Each download removes its cookie file as it ends.
    for (const stop of this.downloads.keys()) stop.abort()
    await Promise.allSettled(this.downloads.values())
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
