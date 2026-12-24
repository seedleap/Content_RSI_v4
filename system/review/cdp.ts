import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { cleanEnv } from '../workshop/runtime.ts'

// Strip shell proxy variables for the workshop's own review Chrome so site traffic uses normal
// host routing rather than inheriting an outer session's dedicated proxy.
export function reviewBrowserEnv(source: Record<string, string | undefined> = cleanEnv()) {
  return Object.fromEntries(
    Object.entries(source).filter(([key, value]) =>
      value !== undefined && !/^(?:https?|all)_proxy$/i.test(key),
    ),
  ) as Record<string, string>
}

// The workshop's own browser profile, apart from the user's everyday Chrome. Logins
// made with `login` and the sites' own cookie refreshes are kept here by Chrome itself.
export function reviewProfile() {
  return resolve(process.env.CONTENT_RSI_V4_REVIEW_PROFILE?.trim() || join(import.meta.dirname, '../../.Content_RSI_v4/review-browser'))
}

// Google Chrome rather than Chromium, because review sites need its H.264 and AAC decoders.
export function chromeBinary() {
  const set = process.env.CONTENT_RSI_V4_REVIEW_CHROME?.trim()
  const home = homedir()
  const list = set ? [set] : process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
    : process.platform === 'win32'
      ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].flatMap(d => d ? [join(d, 'Google/Chrome/Application/chrome.exe')] : [])
      : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome']
  const found = list.find(file => isAbsolute(file) && existsSync(file))
  if (!found) throw new Error('未找到 Google Chrome' + (set ? '：' + set : '') + '。请安装桌面版 Chrome，或用 CONTENT_RSI_V4_REVIEW_CHROME 指定可执行文件的绝对路径')
  return found
}

type Handler = (params:any, sessionId?:string) => void
type Pending = {ok:(v:any)=>void, fail:(e:Error)=>void, timer:NodeJS.Timeout}

// A small flat-session CDP client. In use it drives only the workshop's own Chrome,
// started by launch() and spoken to over a private pipe, so no other process can join.
export class Chrome {
  private next = 1
  private pending = new Map<number, Pending>()
  private handlers = new Map<string, Set<Handler>>()
  private live = true
  private write:(text:string)=>void
  private end:()=>Promise<void>
  private lost:()=>void = () => {}
  closed:Promise<void>
  // Set when the browser runs headless: windows then present an ordinary Chrome user agent.
  userAgent?:string
  private constructor(write:(text:string)=>void, end:()=>Promise<void>) {
    this.write = write
    this.end = end
    this.closed = new Promise<void>(resolve => { this.lost = () => {
      if (!this.live) return
      this.live = false
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.fail(new Error('工坊浏览器已关闭')) }
      this.pending.clear()
      resolve()
    } })
  }
  private receive(text:string) {
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (msg.id) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.fail(new Error('Chrome: ' + String(msg.error.message ?? 'error').slice(0, 200)))
      else p.ok(msg.result)
    } else if (msg.method) {
      for (const key of [msg.method, msg.method + '@' + (msg.sessionId ?? '')])
        for (const fn of this.handlers.get(key) ?? []) {
          try { fn(msg.params, msg.sessionId) } catch { /* a listener never breaks the connection */ }
        }
    }
  }

  // Start Chrome on the workshop profile. Only one Chrome can hold a profile, and a second
  // one started with a debugging pipe exits with code 21 instead of handing over to the first.
  static async launch(profile:string, opts:{headless:boolean, url?:string, timeout?:number}) {
    const binary = chromeBinary()
    mkdirSync(profile, {recursive: true, mode: 0o700})
    const args = ['--remote-debugging-pipe', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      // Pages see an ordinary browser, as they did in the user's own Chrome before.
      '--disable-blink-features=AutomationControlled',
      // Headless needs no screen, focus or desktop. Sound is cut at the browser, so players keep their own setting.
      // Headless still stacks every window on one 800x600 virtual screen and marks a covered
      // window hidden. Chrome then holds back a hidden page's media load, and the review in a
      // covered window never got past its title. Covered windows stay visible instead.
      ...(opts.headless ? ['--headless=new', '--mute-audio', '--disable-backgrounding-occluded-windows'] : []),
      opts.url ?? 'about:blank']
    const child = spawn(binary, args, {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: reviewBrowserEnv(), windowsHide: true})
    const exited = new Promise<number|null>(ok => {
      child.once('exit', code => ok(code))
      child.once('error', () => ok(null))
    })
    const pipe = child.stdio[3] as NodeJS.WritableStream, out = child.stdio[4] as NodeJS.ReadableStream
    const chrome = new Chrome(text => pipe.write(text + '\0'), async () => {
      if (child.exitCode === null && child.signalCode === null) {
        await chrome.send('Browser.close', {}, undefined, 5000).catch(() => {})
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
        await exited
        clearTimeout(timer)
      }
    })
    pipe.on('error', () => {})
    let buffer = ''
    out.setEncoding('utf8')
    out.on('data', (chunk:string) => {
      buffer += chunk
      for (let i; (i = buffer.indexOf('\0')) >= 0;) {
        const text = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        chrome.receive(text)
      }
    })
    out.on('error', () => {})
    void exited.then(() => chrome.lost())
    const started = await Promise.race([
      chrome.send<{userAgent:string}>('Browser.getVersion', {}, undefined, opts.timeout ?? 30000).catch((e:Error) => e),
      exited.then(code => code),
    ])
    if (started instanceof Error || typeof started !== 'object' || !started) {
      child.kill('SIGKILL')
      const code = started instanceof Error ? await exited : started
      throw new Error(code === 21 ? '工坊浏览器的资料目录正被另一个 Chrome 使用（可能是登录窗口），请关闭后重试'
        : '无法启动工坊浏览器' + (code === null ? '' : '（Chrome 退出码 ' + code + '）') + '：' + binary)
    }
    if (opts.headless && /HeadlessChrome\//.test(started.userAgent)) chrome.userAgent = started.userAgent.replace('HeadlessChrome/', 'Chrome/')
    return chrome
  }

  // Tests attach an observer to the Chrome a launch started with an extra debugging port.
  static async connect(url:string, timeout = 10000) {
    const ws = new WebSocket(url)
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => { ws.close(); fail(new Error('连接 Chrome 超时')) }, timeout)
      ws.addEventListener('open', () => { clearTimeout(timer); ok() }, {once: true})
      ws.addEventListener('error', () => { clearTimeout(timer); fail(new Error('无法连接 Chrome')) }, {once: true})
    })
    const chrome = new Chrome(text => ws.send(text), async () => { try { ws.close() } catch { /* already closed */ } })
    ws.addEventListener('message', ({data}) => chrome.receive(String(data)))
    ws.addEventListener('close', () => chrome.lost(), {once: true})
    return chrome
  }

  send<T = any>(method:string, params:object = {}, sessionId?:string, timeout = 30000):Promise<T> {
    if (!this.live) return Promise.reject(new Error('工坊浏览器已关闭'))
    const id = this.next++
    return new Promise<T>((ok, fail) => {
      const timer = setTimeout(() => { this.pending.delete(id); fail(new Error('Chrome 响应超时 ' + method)) }, timeout)
      this.pending.set(id, {ok, fail, timer})
      try { this.write(JSON.stringify(sessionId ? {id, method, params, sessionId} : {id, method, params})) }
      catch (e) { clearTimeout(timer); this.pending.delete(id); fail(e as Error) }
    })
  }
  on(method:string, fn:Handler, sessionId?:string) {
    const key = sessionId === undefined ? method : method + '@' + sessionId
    const set = this.handlers.get(key) ?? new Set()
    set.add(fn)
    this.handlers.set(key, set)
    return () => { set.delete(fn); if (!set.size) this.handlers.delete(key) }
  }
  get open() { return this.live }
  // A launched Chrome shuts down cleanly, so its cookies and site storage are saved.
  async close() { await this.end() }
}
