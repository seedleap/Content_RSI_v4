// The blind player's phone: one headless Chrome page at 390 × 844 portrait with touch, the same
// device the acceptance replay uses. Screenshots are in CSS pixels, so a point on the image is
// the point a finger touches. Touches are real CDP touch events, one or two fingers at a time.
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright'
import { cleanEnv } from '../workshop/runtime.ts'

export const screen = {width: 390, height: 844}
const device = {locale: 'zh-CN', viewport: screen, isMobile: true, hasTouch: true}

export type Finger = {
  action:'tap'|'hold'|'drag', x:number, y:number, to_x?:number, to_y?:number, ms?:number, move_ms?:number, delay_ms?:number
}
type Point = {id:number, x:number, y:number}
type Track = {id:number, start:number, end:number, move:number, from:Point, to:Point}

const durations = {tap: 80, hold: 800, drag: 600}
const longest = 10000
function within(value:unknown, low:number, high:number, name:string, fallback?:number) {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high)
    throw new Error(name + ' 应在 ' + low + ' 到 ' + high + ' 之间')
  return value
}
// Coordinates on the edge are kept on the screen.
const spot = (id:number, x:unknown, y:unknown, name:string):Point => ({id,
  x: Math.min(screen.width - 1, Math.round(within(x, 0, screen.width, name + '横坐标'))),
  y: Math.min(screen.height - 1, Math.round(within(y, 0, screen.height, name + '纵坐标')))})

export function track(f:Finger, index:number):Track {
  const name = index ? '第二根手指的' : ''
  if (!f || !['tap', 'hold', 'drag'].includes(f.action)) throw new Error(name + 'action 只能是 tap、hold 或 drag')
  const from = spot(index + 1, f.x, f.y, name)
  const drag = f.action === 'drag'
  const to = drag ? spot(index + 1, f.to_x, f.to_y, name + '终点') : from
  const ms = within(f.ms, 16, longest, name + 'ms', durations[f.action])
  const start = index ? within(f.delay_ms, 0, longest, 'delay_ms', 0) : 0
  const move = drag ? within(f.move_ms, 16, ms, name + 'move_ms', Math.min(300, ms)) : 0
  return {id: index + 1, start, end: start + ms, move, from, to}
}

// Each finger goes down, moves and lifts on its own clock. Chrome treats the listed
// points as the ones that changed, so a second finger can land and lift while the first holds.
export async function perform(cdp:CDPSession, tracks:Track[]) {
  const send = (type:'touchStart'|'touchMove'|'touchEnd'|'touchCancel', touchPoints:Point[]) =>
    cdp.send('Input.dispatchTouchEvent', {type, touchPoints})
  const at = (t:Track, ms:number):Point => {
    const k = t.move ? Math.min(1, Math.max(0, (ms - t.start) / t.move)) : 0
    return {id: t.id, x: Math.round(t.from.x + (t.to.x - t.from.x) * k), y: Math.round(t.from.y + (t.to.y - t.from.y) * k)}
  }
  const down = new Map<number, Point>(), done = new Set<number>()
  const begin = performance.now()
  try {
    while (done.size < tracks.length) {
      const now = performance.now() - begin
      for (const t of tracks) if (!down.has(t.id) && !done.has(t.id) && now >= t.start) {
        const p = at(t, t.start)
        await send('touchStart', [p])
        down.set(t.id, p)
      }
      const moved:Point[] = []
      for (const t of tracks) {
        const last = down.get(t.id)
        if (!last) continue
        const p = at(t, Math.min(now, t.end))
        if (p.x !== last.x || p.y !== last.y) { moved.push(p); down.set(t.id, p) }
      }
      if (moved.length) await send('touchMove', moved)
      for (const t of tracks) {
        const last = down.get(t.id)
        if (!last || now < t.end) continue
        await send('touchEnd', [last])
        down.delete(t.id)
        done.add(t.id)
      }
      if (done.size < tracks.length) await sleep(16)
    }
  } finally {
    if (down.size) await send('touchCancel', []).catch(() => {})
  }
}

export class Phone {
  private browser?:Browser
  private context?:BrowserContext
  private page?:Page
  private cdp?:CDPSession
  private openedAt = 0
  private url:string
  private channel:string
  constructor(url:string, channel = process.env.CONTENT_RSI_V4_BROWSER || 'chrome') {
    this.url = url
    this.channel = channel
  }
  // Seconds since the game was last opened, as a player would count them.
  get since() { return (Date.now() - this.openedAt) / 1000 }

  async open(fresh = false) {
    if (!this.url) throw new Error('试玩工具未配置本次游戏')
    this.browser ??= await chromium.launch({channel: this.channel, env: cleanEnv()})
    if (fresh || !this.page || this.page.isClosed()) {
      await this.context?.close().catch(() => {})
      this.context = await this.browser.newContext(device)
      this.page = await this.context.newPage()
      this.cdp = await this.context.newCDPSession(this.page)
    }
    this.openedAt = Date.now()
    // A slow first load is shown as it is. Only a page that cannot be reached is an error.
    await this.page.goto(this.url, {waitUntil: 'load', timeout: 60000}).catch(error => {
      if ((error as Error)?.name !== 'TimeoutError') throw error
    })
  }
  private async ready() {
    if (!this.page || this.page.isClosed()) await this.open(true)
    return this.page!
  }
  async look() {
    const page = await this.ready()
    return page.screenshot({type: 'jpeg', quality: 80, scale: 'css', timeout: 20000})
  }
  async touch(fingers:Finger[]) {
    const tracks = fingers.map(track)
    await this.ready()
    await perform(this.cdp!, tracks)
    return tracks.length
  }
  async close() {
    await this.browser?.close().catch(() => {})
    this.browser = undefined
  }
}
