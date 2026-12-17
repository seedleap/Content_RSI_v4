// Installed before any page script, and only in the review windows this system opens.
// Every window keeps its own playback intent. Media never reaches the speakers: it is
// muted natively while the page still sees its own mute choice, so the player never
// stores a muted preference in the user's profile and stays out of the system's
// now-playing controls.
function install(key:string) {
  const host = globalThis as any
  const KEY = Symbol.for(key)
  if (host[KEY]) return
  const P = HTMLMediaElement.prototype
  const muted = Object.getOwnPropertyDescriptor(P, 'muted')!
  const rate = Object.getOwnPropertyDescriptor(P, 'playbackRate')!
  const play = P.play, pause = P.pause
  const wish = new WeakMap<Element, boolean>()
  const quiet = new WeakMap<Element, Record<string, number>>()
  const s = {el: null as any, intent: 'paused', rate: 1, external: 0, hidden: 0}
  const native = (el:unknown):el is HTMLMediaElement => el instanceof HTMLMediaElement
  const media = (el:unknown):el is any => native(el) || (el instanceof Element && el.localName === 'bwp-video')
  const own = (el:Element, type:string) => {
    const m = quiet.get(el) ?? {}
    m[type] = (m[type] ?? 0) + 1
    quiet.set(el, m)
  }
  function silence(el:any) {
    if (!native(el)) { try { if (!el.muted) el.muted = true } catch { /* custom players may refuse */ } return }
    if (!wish.has(el)) wish.set(el, muted.get!.call(el))
    if (!muted.get!.call(el)) { own(el, 'volumechange'); muted.set!.call(el, true) }
  }
  Object.defineProperty(P, 'muted', {configurable: true, enumerable: muted.enumerable,
    get(this:HTMLMediaElement) { return wish.has(this) ? wish.get(this) : muted.get!.call(this) },
    set(this:HTMLMediaElement, value:boolean) {
      const before = this.muted
      wish.set(this, !!value)
      silence(this)
      if (before !== !!value) setTimeout(() => this.dispatchEvent(new Event('volumechange')))
    }})
  // Web Audio keeps running on the normal output device so playback keeps real time,
  // but everything the page sends to it passes through a zero gain.
  for (const name of ['AudioContext', 'webkitAudioContext']) {
    const Ctx = host[name]
    if (typeof Ctx !== 'function') continue
    host[name] = new Proxy(Ctx, {construct(target, args, next) {
      const ctx = Reflect.construct(target, args, next)
      try {
        const real = ctx.destination, into = ctx.createGain()
        into.gain.value = 0
        into.connect(real)
        Object.defineProperty(into, 'maxChannelCount', {value: real.maxChannelCount})
        Object.defineProperty(ctx, 'destination', {configurable: true, get: () => into})
      } catch { /* keep the page's context usable */ }
      return ctx
    }})
  }
  const on = (type:string, fn:(el:any, e:Event)=>void, target:EventTarget = window) =>
    target.addEventListener(type, e => { if (media(e.target)) fn(e.target, e) }, true)
  for (const type of ['loadstart', 'loadedmetadata', 'play', 'playing']) on(type, el => silence(el))
  for (const type of ['volumechange', 'ratechange']) on(type, (el, e) => {
    const m = quiet.get(el)
    if (m?.[type]) { m[type]--; e.stopImmediatePropagation() }
  })
  // Another tab, a media key or the page itself must not change this window's playback.
  on('play', el => {
    if (el !== s.el || s.intent !== 'paused') return
    s.external++
    pause.call(el)
  })
  on('pause', el => {
    if (el !== s.el || s.intent !== 'playing' || el.ended) return
    if (document.visibilityState === 'hidden') { s.hidden++; return }
    s.external++
    setTimeout(() => { if (s.intent === 'playing' && el.paused) play.call(el).catch(() => {}) })
  })
  // Stop the page from auto-advancing to another work when the review ends.
  on('ended', (el, e) => {
    if (el !== s.el) return
    s.intent = 'paused'
    e.stopImmediatePropagation()
  })
  document.addEventListener('visibilitychange', () => {
    const el = s.el
    if (el && document.visibilityState === 'visible' && s.intent === 'playing' && el.paused && !el.ended)
      play.call(el).catch(() => {})
  }, true)
  try {
    const session = navigator.mediaSession
    session.setActionHandler = () => {}
    Object.defineProperty(session, 'metadata', {configurable: true, get: () => null, set() {}})
  } catch { /* no media session */ }
  host.open = () => null
  // Cross-tab messages and site storage stay inside this window. Other sessions and the
  // user's own tabs never hear about this playback, and the site's saved settings
  // (volume, quality, autoplay, history position) in the user's profile are left as they were.
  if (typeof host.BroadcastChannel === 'function') host.BroadcastChannel = class extends EventTarget {
    name:string
    onmessage = null
    onmessageerror = null
    constructor(name:string) { super(); this.name = String(name) }
    postMessage() {}
    close() {}
  }
  window.addEventListener('storage', e => e.stopImmediatePropagation(), true)
  try {
    const real = host.localStorage as Storage
    const shadow = new Map<string, string|null>()
    const keys = () => {
      const all = new Set<string>()
      for (let i = 0; i < real.length; i++) { const k = real.key(i); if (k !== null && !shadow.has(k)) all.add(k) }
      for (const [k, v] of shadow) if (v !== null) all.add(k)
      return [...all]
    }
    const store:Record<string, Function> = {
      getItem: (k:unknown) => { const key = String(k); return shadow.has(key) ? shadow.get(key) : real.getItem(key) },
      setItem: (k:unknown, v:unknown) => { shadow.set(String(k), String(v)) },
      removeItem: (k:unknown) => { shadow.set(String(k), null) },
      clear: () => { for (const k of keys()) shadow.set(k, null) },
      key: (i:number) => keys()[i] ?? null,
    }
    const view = new Proxy(real, {
      get: (t, p) => typeof p === 'symbol' ? Reflect.get(t, p, t) : p === 'length' ? keys().length
        : Object.hasOwn(store, p) ? store[p] : store.getItem(p) ?? undefined,
      set: (_t, p, v) => { store.setItem(p, v); return true },
      deleteProperty: (_t, p) => { store.removeItem(p); return true },
      has: (_t, p) => p === 'length' || Object.hasOwn(store, p) || store.getItem(p) !== null,
      ownKeys: () => keys(),
      getOwnPropertyDescriptor: (_t, p) => {
        const value = typeof p === 'string' ? store.getItem(p) : null
        return value === null ? undefined : {value, writable: true, enumerable: true, configurable: true}
      },
    })
    Object.defineProperty(host, 'localStorage', {configurable: true, enumerable: true, get: () => view})
  } catch { /* storage blocked for this site */ }

  function pick() {
    const list = [...document.querySelectorAll<any>('video,bwp-video')].filter(el => el.isConnected)
    let best:any = null, score = -1
    for (const el of list) {
      const r = el.getBoundingClientRect()
      const value = r.width * r.height + (Number.isFinite(el.duration) && el.duration > 0 ? 1e7 : 0)
      if (value > score) { best = el; score = value }
    }
    if (best && best !== s.el) {
      if (s.el && native(s.el) && !s.el.paused) pause.call(s.el)
      s.el = best
      silence(best)
      if (s.intent === 'paused' && !best.paused) best.pause()
    }
    return s.el
  }
  function status() {
    const el = pick()
    if (!el) return null
    return {time: +el.currentTime || 0, duration: Number.isFinite(el.duration) ? el.duration : 0,
      paused: !!el.paused, ended: !!el.ended, ready: el.readyState ?? 0, rate: el.playbackRate ?? 1,
      width: el.videoWidth ?? 0, height: el.videoHeight ?? 0, visible: document.visibilityState === 'visible',
      external: s.external, hidden: s.hidden, href: location.href, title: document.title}
  }
  const api = {
    status,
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
        el.currentTime = target
      })
      return status()
    },
    async start(speed:number) {
      const el = pick()
      if (!el) throw new Error('no video')
      silence(el)
      s.rate = speed
      s.intent = 'playing'
      if (el.playbackRate !== speed) {
        if (native(el)) { own(el, 'ratechange'); rate.set!.call(el, speed) } else el.playbackRate = speed
      }
      if (el.ended) el.currentTime = 0
      await (native(el) ? play.call(el) : el.play())
      return status()
    },
    stop() {
      s.intent = 'paused'
      const el = s.el
      if (el && !el.paused) native(el) ? pause.call(el) : el.pause()
      return status()
    },
    grab(width:number, quality:number) {
      const el = pick()
      if (!native(el) || !(el instanceof HTMLVideoElement) || !el.videoWidth) return {error: 'unavailable'}
      const scale = Math.min(1, width / el.videoWidth)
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

export const pageKey = 'content-rsi-v4.review'
export const guardSource = `(${install.toString()})(${JSON.stringify(pageKey)})`
export type PageStatus = {time:number, duration:number, paused:boolean, ended:boolean, ready:number, rate:number,
  width:number, height:number, visible:boolean, external:number, hidden:number, href:string, title:string}
export type Cue = {from:number, to:number, text:string}
