import { setTimeout as sleep } from 'node:timers/promises'
import type { Chrome } from './cdp.ts'
import type { Cookie } from './download.ts'
import { videoKey, videoLink } from './link.ts'
import { guardSource, hasPicture, pageKey, type Cue, type Level, type PageStatus } from './page.ts'

export function reviewIdentity(raw:string) {
  const url = new URL(raw)
  return videoLink(url) ?? url.origin + url.pathname.replace(/\/+$/, '')
}
export function checkReviewUrl(raw:string) {
  const url = URL.parse(raw)
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Error('只能打开本次制作的公开 HTTPS 测评链接')
  return url.href
}

export type Frame = {time:number, data:string, width:number, height:number}
// Seconds between kept pictures: five a second for a short clip, two for anything over two and a half minutes.
export const spacing = (duration:number) => Math.min(0.5, Math.max(0.2, duration / 300))
type Subtitle = {lan:string, name:string, url:string}
// Play counts and watch history belong to real viewers. A review window answers Bilibili's
// play report and watch heartbeat itself, so machine viewing is neither counted nor written
// into the account's history. When Bilibili refuses these reports (412), its player resends
// them thousands of times a second, which fills the connections every window shares.
const reports = ['*://api.bilibili.com/x/click-interface/web/heartbeat*', '*://api.bilibili.com/x/click-interface/click/web/h5*']
const answered = Buffer.from(JSON.stringify({code: 0, message: '0', ttl: 1})).toString('base64')
const call = (name:string, args:unknown[]) =>
  `globalThis[Symbol.for(${JSON.stringify(pageKey)})].${name}(${args.map(a => JSON.stringify(a)).join(',')})`

// One review window in the workshop's headless Chrome. Only this object drives it.
export class ReviewWindow {
  private stops:(()=>void)[] = []
  private identity?:string
  private mainFrame?:string
  private returns = 0
  // Times the site reloaded this same review, such as Bilibili moving to /zh-Hans/ after opening.
  reloads = 0
  private refreshing = false
  private subtitles:Subtitle[] = []
  private loaded = new Map<string, Cue[]>()
  private bodies = new Set<string>()
  private strayed = 0
  gone = false
  private chrome:Chrome
  readonly url:string
  readonly targetId:string
  readonly session:string
  private constructor(chrome:Chrome, url:string, targetId:string, session:string) {
    this.chrome = chrome; this.url = url; this.targetId = targetId; this.session = session
  }

  // Headless windows are never minimized, covered or on another desktop, so each plays on its own.
  static async open(chrome:Chrome, url:string) {
    const {targetId} = await chrome.send('Target.createTarget', {url: 'about:blank', newWindow: true, width: 1280, height: 720})
    let view:ReviewWindow|undefined
    try {
      const {sessionId} = await chrome.send('Target.attachToTarget', {targetId, flatten: true})
      view = new ReviewWindow(chrome, url, targetId, sessionId)
      await view.prepare()
      return view
    } catch (e) {
      if (view) await view.close()
      else await chrome.send('Target.closeTarget', {targetId}).catch(() => {})
      throw e
    }
  }

  private async prepare() {
    const {chrome, session} = this
    void chrome.closed.then(() => this.dispose())
    this.stops.push(
      chrome.on('Target.detachedFromTarget', ({sessionId}) => { if (sessionId === session) this.dispose() }),
      chrome.on('Target.targetDestroyed', ({targetId}) => { if (targetId === this.targetId) this.dispose() }),
      chrome.on('Page.frameNavigated', ({frame}) => { if (!frame.parentId) { this.mainFrame = frame.id; this.check(frame.url, true) } }, session),
      chrome.on('Page.navigatedWithinDocument', ({frameId, url}) => { if (frameId === this.mainFrame) this.check(url, false) }, session),
      chrome.on('Network.responseReceived', ({requestId, response}) => {
        if (/\/x\/player\/(?:wbi\/)?v2\b|subtitle/i.test(String(response?.url))) this.bodies.add(requestId)
      }, session),
      chrome.on('Network.loadingFinished', ({requestId}) => {
        if (this.bodies.delete(requestId)) void this.collect(requestId)
      }, session),
      chrome.on('Fetch.requestPaused', ({requestId, request}) => {
        const origin = request.headers?.Origin ?? request.headers?.origin
        const headers = [{name: 'Content-Type', value: 'application/json; charset=utf-8'}, {name: 'Cache-Control', value: 'no-store'},
          ...(origin ? [{name: 'Access-Control-Allow-Origin', value: origin}, {name: 'Access-Control-Allow-Credentials', value: 'true'}] : [])]
        void chrome.send('Fetch.fulfillRequest', {requestId, responseCode: 200, responseHeaders: headers, body: answered}, session).catch(() => {})
      }, session),
    )
    if (chrome.userAgent) await chrome.send('Emulation.setUserAgentOverride', {userAgent: chrome.userAgent}, session)
    await chrome.send('Page.enable', {}, session)
    await chrome.send('Network.enable', {}, session)
    await chrome.send('Fetch.enable', {patterns: reports.map(urlPattern => ({urlPattern, requestStage: 'Request'}))}, session)
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', {source: guardSource}, session)
    await chrome.send('Page.navigate', {url: this.url}, session)
  }

  // The first committed document sets the review's identity, so a site's own
  // redirect is accepted. Later moves to other content are taken back.
  private check(url:string, reload:boolean) {
    if (!/^https?:/.test(url)) return
    let id:string
    try { id = reviewIdentity(url) } catch { return }
    if (!this.identity) { this.identity = id; return }
    if (id === this.identity) {
      // 主动刷新仍在同一次等待内，不能让 broker 再重做一整次。
      if (reload && !this.refreshing) this.reloads++
      if (reload) this.refreshing = false
      return
    }
    this.strayed++
    if (++this.returns <= 3) void this.chrome.send('Page.navigate', {url: this.url}, this.session).catch(() => {})
  }

  dispose() {
    if (this.gone) return
    this.gone = true
    for (const stop of this.stops.splice(0)) stop()
  }

  private async collect(requestId:string) {
    try {
      const {body, base64Encoded} = await this.chrome.send('Network.getResponseBody', {requestId}, this.session)
      const data = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body)
      const list = data?.data?.subtitle?.subtitles
      if (Array.isArray(list)) {
        this.subtitles = list.filter((s:any) => typeof s?.subtitle_url === 'string' && s.subtitle_url)
          .map((s:any) => ({lan: String(s.lan ?? ''), name: String(s.lan_doc ?? s.lan ?? ''), url: new URL(s.subtitle_url, 'https://www.bilibili.com/').href}))
      }
      if (Array.isArray(data?.body)) {
        const cues = toCues(data.body)
        if (cues.length) this.loaded.set('captured', cues)
      }
    } catch { /* subtitles are optional */ }
  }

  async page<T>(name:string, ...args:unknown[]):Promise<T> {
    if (this.gone) throw new Error('测评窗口已关闭')
    const r = await this.chrome.send('Runtime.evaluate', {expression: call(name, args), returnByValue: true,
      awaitPromise: true, userGesture: true}, this.session, 60000)
    if (r.exceptionDetails) throw new Error('页面操作失败：' + String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split('\n')[0].slice(0, 160))
    return r.result.value as T
  }

  // A look covers one document of the review. A move elsewhere or a reload ends it.
  private mark() { return {strayed: this.strayed, reloads: this.reloads} }
  private assertOnReview(since = this.mark()) {
    if (this.gone) throw new Error('测评窗口已关闭')
    if (this.returns > 3) throw new Error('测评页面多次跳转到其他内容，已停止观看')
    if (this.strayed !== since.strayed) throw new Error('测评页面曾跳转到其他内容，已返回原测评，请重新观看此段')
    if (this.reloads !== since.reloads) throw new Error('测评页面在观看途中自行刷新，请重新观看此段')
  }

  // Wait for the review's own video to report its length.
  async ready(timeout = 60000) {
    const end = Date.now() + timeout
    let last:PageStatus|null = null
    while (Date.now() < end) {
      this.assertOnReview()
      last = await this.page<PageStatus|null>('status').catch(() => null)
      if (last && last.duration > 0 && last.ready >= 1) return last
      await sleep(500)
    }
    if (last?.hidden) throw new Error('测评窗口被浏览器判为不可见，视频没有加载')
    // The page's title often says why, such as a removed or region-locked video.
    const title = last?.title ?? await this.chrome.send('Runtime.evaluate', {expression: 'document.title', returnByValue: true},
      this.session, 5000).then(r => r.result?.value, () => undefined)
    throw new Error('测评页面没有出现可播放的视频' + (typeof title === 'string' && title ? '：' + title.slice(0, 60) : ''))
  }

  async frame(width:number, quality = 0.72, height = 0):Promise<Frame> {
    const got = await this.page<{data?:string, width:number, height:number, time:number}>('grab', width, quality, height)
    if (got?.data) return {time: got.time, data: got.data, width: got.width, height: got.height}
    const r = await this.page<{x:number, y:number, width:number, height:number, time:number}|null>('rect')
    if (!r || r.width < 2 || r.height < 2) throw new Error('页面没有可截取的视频画面')
    const scale = Math.min(1, width / r.width, height ? height / r.height : 1)
    const shot = await this.chrome.send('Page.captureScreenshot', {format: 'jpeg', quality: Math.round(quality * 100),
      captureBeyondViewport: true, clip: {x: r.x, y: r.y, width: r.width, height: r.height, scale}}, this.session)
    return {time: r.time, data: shot.data, width: Math.round(r.width * scale), height: Math.round(r.height * scale)}
  }

  async stills(opts:{at:number, count:number, interval:number, width:number}) {
    const since = this.mark()
    let status = await this.ready()
    if (!status.paused) status = await this.page<PageStatus>('stop')
    const frames:Frame[] = []
    for (let i = 0; i < opts.count; i++) {
      // Seek from the original start so rounding in the player never accumulates.
      const target = opts.at + i * opts.interval
      if (i > 0 && target >= status.duration) break
      status = await this.page<PageStatus>('seek', target)
      this.assertOnReview(since)
      frames.push(await this.frame(opts.width, 0.8))
      this.assertOnReview(since)
    }
    return {status, frames}
  }

  async cues(from:number, to:number) {
    let cues = [...this.loaded.values()][0]
    if (!cues && this.subtitles.length) {
      const pick = this.subtitles.find(s => /^(ai-)?zh/i.test(s.lan)) ?? this.subtitles[0]
      const data = await this.chrome.send('Runtime.evaluate', {expression:
        `fetch(${JSON.stringify(pick.url)},{credentials:'omit'}).then(r=>r.ok?r.json():null).catch(()=>null)`,
        returnByValue: true, awaitPromise: true}, this.session, 20000).then(r => r.result?.value).catch(() => null)
      cues = toCues(data?.body)
      if (cues.length) this.loaded.set(pick.lan, cues)
    }
    if (!cues?.length) cues = await this.page<Cue[]>('cues').catch(() => [])
    return {language: cues?.length ? ([...this.loaded.keys()][0] ?? 'track') : undefined,
      lines: (cues ?? []).filter(c => c.to >= from && c.from <= to).slice(0, 400)}
  }

  async info() {
    const meta = await this.page<Record<string, unknown>>('meta')
    await this.cues(0, 0)
    return {...meta, subtitles: this.subtitles.map(s => s.name).slice(0, 10)}
  }

  async watch(opts:{start:number, seconds:number, frames:number, width:number}) {
    const since = this.mark()
    this.assertOnReview(since)
    await this.ready()
    let status = await this.page<PageStatus>('seek', opts.start)
    const from = status.time, to = Math.min(status.duration || Infinity, from + opts.seconds)
    const marks = Array.from({length: opts.frames}, (_, i) => from + (to - from) * (i + 0.5) / opts.frames)
    const frames:Frame[] = []
    const deadline = Date.now() + (to - from) * 1500 + 20000
    const notes:string[] = []
    let stalled = 0
    try {
      status = await this.page<PageStatus>('start')
      for (;;) {
        this.assertOnReview(since)
        while (marks.length && status.time >= marks[0] - 0.05) {
          marks.shift()
          frames.push(await this.frame(opts.width))
        }
        // A segment that reaches the end keeps playing until the video reports it ended.
        const tail = status.duration > 0 && to >= status.duration - 0.05
        if (status.ended || (!tail && status.time >= to - 0.05) || Date.now() > deadline) break
        await sleep(Math.max(50, Math.min(250, ((marks[0] ?? to) - status.time) * 1000)))
        const next = await this.page<PageStatus>('status')
        stalled = next.time > status.time ? 0 : stalled + 1
        status = next
      }
    } finally {
      if (!this.gone) status = await this.page<PageStatus>('stop').catch(() => status)
    }
    if (!frames.length) frames.push(await this.frame(opts.width))
    if (status.time < to - 0.5 && !status.ended && status.time < status.duration - 0.1) notes.push('本段未播完，可能在缓冲')
    if (stalled > 8) notes.push('播放曾停滞')
    if (status.external) notes.push('页面或系统共 ' + status.external + ' 次尝试改动播放，已按本会话的操作恢复')
    const ended = status.ended || (status.duration > 0 && status.time >= status.duration - 0.1)
    return {from, to: status.time, duration: status.duration, ended, frames,
      subtitles: await this.cues(from, status.time), notes}
  }

  // A short look before any model is called: the review must play on and show real pictures.
  // Three seconds from a fifth of the way in, then stills at half and four fifths.
  async probe() {
    const {duration} = await this.ready()
    const watched = await this.watch({start: duration * 0.2, seconds: 3, frames: 2, width: 320})
    if (watched.to - watched.from < Math.min(1, (duration - watched.from) / 2))
      throw new Error('测评视频无法连续播放' + (watched.notes.length ? '：' + watched.notes.join('；') : ''))
    const {frames} = await this.stills({at: duration * 0.5, count: 2, interval: duration * 0.3, width: 320})
    const all = [...watched.frames, ...frames]
    await this.assertPicture(all)
    return this.seen(duration, all.length)
  }

  // The probe command's look: the whole review at normal speed, from its first second to its end.
  async playThrough() {
    const count = 8, frames:Frame[] = []
    const {duration} = await this.playOut({width: 320, poll: 200, keep: f => { frames.push(f) },
      due: duration => frames.length < count ? duration * (frames.length + 0.5) / count : Infinity})
    if (!frames.length) frames.push(await this.frame(320))
    await this.assertPicture(frames)
    return this.seen(duration, frames.length)
  }

  // The quality level this window switched to. Unset while the site's own choice plays.
  level?:Level
  // Douyin starts on its smart setting, usually 540P, though its menu offers more. Take the best level
  // this visitor may pick, up to limit, and go by the picture that comes, not by the label: a level can
  // bring a smaller file than the one already playing. One that needs a login is only reported.
  private async sharpen(limit:number) {
    type Seen = {now:number, file:string, ready:number, failed:boolean, list:Level[]}
    const look = () => this.page<Seen>('levels')
    let start = await look()
    // The menu may be drawn a moment after the video is ready. Other sites have none to wait for.
    for (let i = 0; i < 15 && !start.list.length && /^douyin-/.test(videoKey(this.identity ?? '') ?? ''); i++) {
      await sleep(200)
      start = await look()
    }
    const levels = start.list.filter(l => l.p <= limit).sort((a, b) => b.p - a.p), open = levels.filter(l => !l.locked)
    const locked = levels.find(l => l.locked && l.p > start.now)
    const wanted = open.filter(l => l.p > start.now), end = Date.now() + 60000
    // Picks a level and waits for the player to come to rest. A short video opens another file. A long one
    // streams in pieces under one address, or turns to a file of its own two or three seconds later.
    const settle = async (level:Level) => {
      const before = (await look()).file, by = Math.min(end, Date.now() + 30000)
      await this.page('choose', level.p)
      for (let last = '', since = Date.now();; await sleep(200)) {
        const now = await look(), state = now.file + now.now + (now.ready >= 3)
        if (state !== last) { last = state; since = Date.now() }
        const taken = now.ready >= 3 && (now.file !== before || (now.file.startsWith('blob:') && now.list.some(l => l.p === level.p && l.chosen)))
        if (taken && Date.now() - since >= (now.now > start.now ? 600 : 3000)) return now
        if (now.failed || Date.now() >= by) throw new Error('清晰度没有切换到' + level.name)
      }
    }
    if (wanted.length) await this.page('hold')
    let now = start
    // A failure is reported at the last level that did come to rest, or at the first one tried, and the
    // caller goes on one below it in a new window. So a second pick this page ignored gets its own chance.
    this.level = wanted[0]
    for (const level of wanted) {
      now = await settle(level)
      this.level = level
      const other = open.find(l => l.p !== level.p)
      // A stream sometimes takes the pick without acting on it. Another level and back makes it act.
      if (now.now <= start.now && now.file.startsWith('blob:') && other) { await settle(other); now = await settle(level) }
      // Pieces still to come may be the new level, so a stream is left at it.
      if (now.now > start.now || now.file.startsWith('blob:')) break
    }
    const back = now.now < start.now && open.find(l => l.p <= start.now)
    if (back) { await settle(back); this.level = back }
    return locked
  }

  // The material library's look: the same full playback, keeping a dense run of pictures. It
  // does not rely on the page to seek, which is what short-video sites most often fail at.
  // Without a limit it takes the page as it comes and keeps lighter pictures, the way that asks least of it.
  async capture(keep:(f:Frame)=>void, limit = 0) {
    const asked = videoKey(this.url)
    let last = -Infinity, every = 0
    // The same minute ready() allows, unless the page itself says why there is no video. A login
    // window often covers that line, so neither the title nor a screenshot shows it.
    const start = Date.now(), end = start + 60000
    let refreshed = false
    for (;;) {
      try { await this.ready(Math.min(5000, end - Date.now())); break } catch (e) {
        if (this.gone || !(e instanceof Error) || !e.message.startsWith('测评页面没有出现可播放的视频')) throw e
        const said = await this.notice()
        if (said) throw new Error('网页提示：' + said)
        if (Date.now() >= end) throw e
        // 抖音偶尔首屏空白。只刷新原视频一次，仍共用这一分钟。
        const shown = this.identity && videoKey(this.identity)
        if (!refreshed && !this.reloads && Date.now() - start >= 10000 && shown?.startsWith('douyin-') && (!asked || shown === asked)) {
          refreshed = true
          this.refreshing = true
          await this.chrome.send('Page.reload', {}, this.session, end - Date.now())
        }
      }
    }
    // A removed video can send its address on to something else that plays just as well.
    const shown = this.identity && videoKey(this.identity)
    if (asked && shown !== asked) throw new Error('页面打开的不是这条视频：' + (this.identity ?? '未知地址').slice(0, 120))
    this.level = undefined
    const locked = limit ? await this.sharpen(limit) : undefined
    const sizes = new Map<string, number>()
    let side = 0
    const {duration} = await this.playOut({width: limit ? 1920 : 1280, height: limit ? 1920 : 1280, poll: 40, patient: true,
      keep: f => { if (f.time > last) { keep(f); last = f.time; side = Math.min(f.width, f.height)
        const size = f.width + '×' + f.height; sizes.set(size, (sizes.get(size) ?? 0) + 1) } },
      due: duration => last + (every ||= spacing(duration))})
    const {subtitles: _, ...info} = await this.info().catch(() => ({subtitles: []})) as Record<string, unknown>
    const size = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0]
    return {info, duration, every, size, level: this.level, login: locked && side < locked.p ? locked.name : undefined, subtitles: (await this.cues(0, duration)).lines}
  }

  private async notice() {
    const r = await this.chrome.send('Runtime.evaluate', {returnByValue: true, expression:
      `document.body?.innerText.match(/^(?:你要观看的视频不存在|该视频已删除|该视频为私密视频|仅作者可见|目前无法观看视频|视频无法播放|请?登录后(?:才能)?观看|请(?:拖动滑块[，,]?)?完成(?:安全)?验证|拖动滑块完成验证)$/m)?.[0]
        ?? (/^(?:验证码中间页|安全验证)$/.test(document.title) ? '需要安全验证' : undefined)`}, this.session, 5000).catch(() => null)
    return r?.result?.value as string|undefined
  }

  // What the page looked like when a look failed, such as a login wall or a removed video.
  async snapshot() {
    const {data} = await this.chrome.send('Page.captureScreenshot', {format: 'jpeg', quality: 60}, this.session, 10000)
    return Buffer.from(data, 'base64')
  }

  // Only real playback counts. The video may fall behind the page's clock while it buffers, but
  // it never runs ahead of it. A short video on loop has reached its end when it starts over.
  // due gives the time of the next picture to keep.
  private async playOut(opts:{width:number, height?:number, poll:number, patient?:boolean, keep:(f:Frame)=>void, due:(duration:number)=>number}) {
    const since = this.mark()
    const opened = await this.ready(), {duration} = opened
    const at = (t:number) => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0')
    // The page may have played a moment before it was paused. That start is close enough.
    let before = opened.paused && opened.time <= 0.5 ? await this.page<PageStatus>('status') : await this.page<PageStatus>('seek', 0)
    // The first picture of a large video can take a second to draw. Taken before it plays, it is not late.
    if (before.time >= opts.due(duration)) await this.frame(opts.width, 0.72, opts.height).then(opts.keep, () => {})
    // How far the video is ahead of the clock. The lowest value so far is the baseline.
    const initial = before.time - before.clock
    let lowest = initial, moved = before.clock
    try {
      // The site may pause just as playback starts. The guard resumes it, so only the promise was lost.
      let status = await this.page<PageStatus|null>('start').catch(e => {
        if (!/AbortError/.test(String(e?.message))) throw e
        return this.page<PageStatus|null>('status')
      })
      for (;;) {
        this.assertOnReview(since)
        if (!status) throw new Error('播放到 ' + at(before.time) + ' 时视频从页面消失')
        const ahead = status.time - status.clock
        if (ahead - lowest > 1) throw new Error('视频没有连续播放：在 ' + at(before.time) + ' 之后跳过了内容或快放')
        // Halfway through, the player may load a file again and then return to where it was.
        if (opts.patient && status.time < before.time - 0.3 && (status.ready < 3 || status.time > before.time - 5) && status.clock - moved <= 45
          && before.time + status.clock - before.clock < duration - 0.5) {
          await sleep(opts.poll)
          status = await this.page<PageStatus|null>('status')
          continue
        }
        if (status.time < before.time - 0.3) {
          if (before.time + status.clock - before.clock >= duration - 0.5) break
          throw new Error('视频没有连续播放：播放到 ' + at(before.time) + ' 时跳回 ' + at(status.time))
        }
        if (status.ended) {
          if (status.time < duration - 1) throw new Error('视频没有播完：全长 ' + at(duration) + '，在 ' + at(status.time) + ' 提前结束')
          break
        }
        // A file loaded again starts out paused.
        if (opts.patient && status.paused && status.ready >= 3) await this.page('start').catch(() => {})
        lowest = Math.min(lowest, ahead)
        // Pictures are dated by the video's own time, so waiting for data costs a patient look nothing but time.
        if (status.time > before.time) moved = status.clock
        if (opts.patient ? status.clock - moved > 45 || initial - ahead > Math.max(60, duration) : initial - ahead > 30)
          throw new Error('视频没有连续播放：' + (opts.patient ? '一直在缓冲' : '累计卡顿超过 30 秒') + '，停在 ' + at(status.time))
        if (status.time >= opts.due(duration)) opts.keep(await this.frame(opts.width, 0.72, opts.height))
        before = status
        await sleep(opts.poll)
        status = await this.page<PageStatus|null>('status')
      }
    } finally {
      if (!this.gone) await this.page('stop').catch(() => {})
    }
    this.assertOnReview(since)
    return {duration}
  }

  private async assertPicture(frames:Frame[]) {
    const {executionContextId} = await this.chrome.send('Page.createIsolatedWorld', {frameId: this.mainFrame}, this.session)
    const check = await this.chrome.send('Runtime.evaluate', {
      contextId: executionContextId, expression: `(${hasPicture})(${JSON.stringify(frames.map(f => f.data))})`,
      awaitPromise: true, returnByValue: true,
    }, this.session)
    if (typeof check.result?.value !== 'boolean') throw new Error('无法检查测评视频画面，请重试')
    if (!check.result.value) throw new Error('测评视频画面全黑或没有内容，可能无法解码')
  }

  private async seen(duration:number, frames:number) {
    const info:{title?:unknown, subtitles?:string[]}|undefined = await this.info().catch(() => undefined)
    return {title: typeof info?.title === 'string' ? info.title : undefined, duration, frames,
      subtitles: info?.subtitles, login: await this.login()}
  }

  // Bilibili only: whether the workshop browser is logged in, from the site's own account API.
  async login() {
    const r = await this.chrome.send('Runtime.evaluate', {expression: `/(^|\\.)bilibili\\.com$/.test(location.hostname)
      ? fetch('https://api.bilibili.com/x/web-interface/nav', {credentials: 'include'}).then(r => r.json())
        .then(j => j?.data?.isLogin === true, () => null) : null`, returnByValue: true, awaitPromise: true}, this.session, 15000).catch(() => null)
    const value = r?.result?.value
    return typeof value === 'boolean' ? value : undefined
  }

  // The site's cookies in this profile, guest or logged in. The page gets a moment to load,
  // so a short link has reached its site and a first visit has its guest cookies.
  async cookies() {
    let href = this.url
    for (const end = Date.now() + 15000; Date.now() < end && !this.gone; await sleep(500)) {
      const page = await this.chrome.send('Runtime.evaluate', {expression: '[location.href, document.readyState]', returnByValue: true},
        this.session, 5000).then(r => r.result?.value, () => undefined)
      if (!Array.isArray(page) || !/^https:/.test(page[0])) continue
      href = page[0]
      if (page[1] === 'complete') break
    }
    return (await this.chrome.send<{cookies:Cookie[]}>('Network.getCookies', {urls: [this.url, href]}, this.session)).cookies
  }

  async close() {
    const {targetId} = this
    this.dispose()
    await this.chrome.send('Target.closeTarget', {targetId}).catch(() => {})
  }
}

function toCues(body:unknown):Cue[] {
  if (!Array.isArray(body)) return []
  return body.slice(0, 5000).filter(c => c && typeof c.content === 'string' && Number.isFinite(+c.from) && Number.isFinite(+c.to))
    .map(c => ({from: +c.from, to: +c.to, text: String(c.content).slice(0, 300)}))
}
