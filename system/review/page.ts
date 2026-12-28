// Installed before any page script, and only in the review windows this system opens.
// Each window controls playback independently, even next to other productions' windows
// in the same workshop browser. Chrome mutes the whole browser, so players keep their own setting.
function install(key:string) {
  const host = globalThis as any
  const KEY = Symbol.for(key)
  if (host[KEY]) return
  const P = HTMLMediaElement.prototype
  const rate = Object.getOwnPropertyDescriptor(P, 'playbackRate')!
  const place = Object.getOwnPropertyDescriptor(P, 'currentTime')!
  const play = P.play, pause = P.pause
  const pendingRateChanges = new WeakMap<Element, number>()
  const s = {el: null as any, intent: 'paused', external: 0}
  const native = (el:unknown):el is HTMLMediaElement => el instanceof HTMLMediaElement
  const media = (el:unknown):el is any => native(el) || (el instanceof Element && el.localName === 'bwp-video')
  const on = (type:string, fn:(el:any, e:Event)=>void, target:EventTarget = window) =>
    target.addEventListener(type, e => { if (media(e.target)) fn(e.target, e) }, true)
  // Keep tool-selected speeds out of the player's saved preferences.
  on('ratechange', (el, e) => {
    const pending = pendingRateChanges.get(el) ?? 0
    if (pending) {
      pendingRateChanges.set(el, pending - 1)
      e.stopImmediatePropagation()
    }
  })
  // Another window or the page itself must not change this window's playback.
  on('play', el => {
    if (el !== s.el || s.intent !== 'paused') return
    s.external++
    pause.call(el)
  })
  on('pause', el => {
    if (el !== s.el || s.intent !== 'playing' || el.ended) return
    s.external++
    setTimeout(() => { if (s.intent === 'playing' && el.paused) play.call(el).catch(() => {}) })
  })
  // Stop the page from auto-advancing to another work when the review ends.
  on('ended', (el, e) => {
    if (el !== s.el) return
    s.intent = 'paused'
    e.stopImmediatePropagation()
  })
  try {
    const session = navigator.mediaSession
    session.setActionHandler = () => {}
    Object.defineProperty(session, 'metadata', {configurable: true, get: () => null, set() {}})
  } catch { /* no media session */ }
  host.open = () => null
  // Cross-window messages stay inside this window, so parallel productions never pause each
  // other. Site storage itself is saved as usual: the workshop profile keeps the sites'
  // login refresh data there, and player settings stay away from the user's own Chrome.
  if (typeof host.BroadcastChannel === 'function') host.BroadcastChannel = class extends EventTarget {
    name:string
    onmessage = null
    onmessageerror = null
    constructor(name:string) { super(); this.name = String(name) }
    postMessage() {}
    close() {}
  }
  window.addEventListener('storage', e => e.stopImmediatePropagation(), true)

  function pick() {
    const list = [...document.querySelectorAll<any>('video,bwp-video')].filter(el => el.isConnected)
    let best:any = null, score = -1
    for (const el of list) {
      const r = el.getBoundingClientRect()
      // An icon-sized clip is a loading animation, such as TikTok's 50x50 logo, not the review.
      if (r.width > 0 && r.width < 100 && r.height < 100) continue
      // Douyin opens with a full-screen animation from its own static host, larger than the review itself.
      if (/^https?:\/\/[^/]*\bdouyinstatic\.com\//.test(el.currentSrc ?? '')) continue
      const value = r.width * r.height + (Number.isFinite(el.duration) && el.duration > 0 ? 1e7 : 0)
      if (value > score) { best = el; score = value }
    }
    if (best && best !== s.el) {
      if (s.el && native(s.el) && !s.el.paused) pause.call(s.el)
      s.el = best
      if (s.intent === 'paused' && !best.paused) best.pause()
    }
    return s.el
  }
  function status() {
    const el = pick()
    if (!el) return null
    return {time: +el.currentTime || 0, clock: performance.now() / 1000, duration: Number.isFinite(el.duration) ? el.duration : 0,
      paused: !!el.paused, ended: !!el.ended, ready: el.readyState ?? 0,
      external: s.external, hidden: document.visibilityState === 'hidden', title: document.title}
  }
  // Douyin's own quality menu. A level marked with a login is only offered to someone logged in.
  const menu = () => [...document.querySelectorAll<HTMLElement>('.xgplayer-playclarity-setting .item')].flatMap(el => {
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    const p = Number(/(\d{3,4}) ?P/i.exec(text)?.[1] ?? (/(\d) ?K/i.exec(text)?.[1] === '2' ? 1440 : /4 ?K/i.test(text) ? 2160 : 0))
    return p ? [{el, name: /^.*?(?:\d ?[PK])/i.exec(text)![0], p, locked: /登录|会员|VIP/i.test(text), chosen: el.classList.contains('selected')}] : []
  })
  // Our own moves go past hold().
  const move = (el:any, time:number) => { if (native(el)) place.set!.call(el, time); else el.currentTime = time }
  const api = {
    status,
    levels() {
      const el = pick()
      return {now: Math.min(el?.videoWidth ?? 0, el?.videoHeight ?? 0), file: String(el?.currentSrc ?? ''), ready: el?.readyState ?? 0, failed: !!el?.error,
        list: menu().map(({el: _, ...level}) => level)}
    },
    // From here on the page cannot skip this video ahead. After we change the level, Douyin's player takes
    // the quiet moment for a stall and nudges it on by a second. It may still find its place after a reload.
    hold() {
      const el = pick()
      if (native(el)) Object.defineProperty(el, 'currentTime', {configurable: true, get: () => place.get!.call(el), set: (time:number) => {
        const now = place.get!.call(el)
        if (time > now && time < now + 3) s.external++
        else place.set!.call(el, time)
      }})
    },
    choose(p:number) { menu().find(level => level.p === p && !level.locked)?.el.click() },
    meta() {
      const data = host.__INITIAL_STATE__?.videoData
      const text = (v:unknown, n:number) => typeof v === 'string' ? v.slice(0, n) : undefined
      if (data && typeof data === 'object') return {
        title: text(data.title, 300), author: text(data.owner?.name, 100), description: text(data.desc, 3000),
        duration: Number(data.duration) || undefined,
        parts: Array.isArray(data.pages) ? data.pages.slice(0, 50).map((p:any) => ({page: p.page, title: text(p.part, 200), duration: p.duration})) : undefined,
      }
      const metaText = (name:string) => document.querySelector<HTMLMetaElement>(`meta[name="${name}"],meta[property="${name}"]`)?.content
      return {title: text(metaText('og:title') || document.title, 300), description: text(metaText('description') || metaText('og:description'), 3000)}
    },
    cues() {
      const el = pick()
      if (!native(el)) return []
      for (const track of el.textTracks) {
        if (!['subtitles', 'captions'].includes(track.kind)) continue
        if (track.mode === 'disabled') track.mode = 'hidden'
        return [...(track.cues ?? [])].slice(0, 5000).map(c => ({from: c.startTime, to: c.endTime, text: (c as VTTCue).text ?? ''}))
      }
      return []
    },
    async seek(time:number) {
      const el = pick()
      if (!el) throw new Error('no video')
      const target = Math.max(0, Math.min(time, Number.isFinite(el.duration) ? el.duration - 0.001 : time))
      if (!el.seeking && Math.abs(el.currentTime - target) < 0.0005) return status()
      await new Promise<void>((done, fail) => {
        const seeked = () => { clearTimeout(timer); done() }
        const timer = setTimeout(() => {
          el.removeEventListener('seeked', seeked)
          fail(new Error('视频定位超时'))
        }, 15000)
        el.addEventListener('seeked', seeked, {once: true})
        move(el, target)
      })
      return status()
    },
    async start() {
      const el = pick()
      if (!el) throw new Error('no video')
      s.intent = 'playing'
      // The site may remember a speed of its own. A look always plays at normal speed.
      if (el.playbackRate !== 1) {
        if (native(el)) {
          pendingRateChanges.set(el, (pendingRateChanges.get(el) ?? 0) + 1)
          rate.set!.call(el, 1)
        } else el.playbackRate = 1
      }
      if (el.ended) move(el, 0)
      await (native(el) ? play.call(el) : el.play())
      return status()
    },
    stop() {
      s.intent = 'paused'
      const el = s.el
      if (el && !el.paused) native(el) ? pause.call(el) : el.pause()
      return status()
    },
    grab(width:number, quality:number, height:number) {
      const el = pick()
      if (!native(el) || !(el instanceof HTMLVideoElement) || !el.videoWidth) return {error: 'unavailable'}
      const scale = Math.min(1, width / el.videoWidth, height ? height / el.videoHeight : 1)
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(el.videoWidth * scale))
      canvas.height = Math.max(1, Math.round(el.videoHeight * scale))
      try {
        const time = el.currentTime
        canvas.getContext('2d')!.drawImage(el, 0, 0, canvas.width, canvas.height)
        return {data: canvas.toDataURL('image/jpeg', quality).split(',')[1], width: canvas.width, height: canvas.height, time}
      } catch { return {error: 'protected'} }
    },
    rect() {
      const el = pick()
      if (!el) return null
      el.scrollIntoView({block: 'center', inline: 'center'})
      const r = el.getBoundingClientRect()
      return {x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height, time: +el.currentTime || 0}
    },
  }
  Object.defineProperty(host, KEY, {value: api})
}

// Check only the probe's final JPEGs, including screenshots from cross-origin players.
// Runs in an isolated world so page scripts never receive the captured pixels.
export async function hasPicture(images:string[]) {
  const ctx = new OffscreenCanvas(16, 9).getContext('2d', {willReadFrequently: true})!
  for (const data of images) {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/jpeg'}))
    try { ctx.drawImage(bitmap, 0, 0, 16, 9) } finally { bitmap.close() }
    const px = ctx.getImageData(0, 0, 16, 9).data
    const values:number[] = []
    for (let i = 0; i < px.length; i += 4) values.push(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2])
    const mean = values.reduce((a, b) => a + b, 0) / values.length
    const spread = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length)
    if (spread >= 2) return true
  }
  return false
}

export const pageKey = 'content-rsi-v4.review'
export const guardSource = `(${install.toString()})(${JSON.stringify(pageKey)})`
// clock is the page's own clock in seconds, read together with time.
export type PageStatus = {time:number, clock:number, duration:number, paused:boolean, ended:boolean, ready:number,
  external:number, hidden:boolean, title:string}
// p is the nominal short side: 720 for 720P.
export type Level = {name:string, p:number, locked:boolean, chosen?:boolean}
export type Cue = {from:number, to:number, text:string}
