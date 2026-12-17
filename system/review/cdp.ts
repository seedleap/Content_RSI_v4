import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// The desktop Chrome writes this file after remote debugging is enabled at
// chrome://inspect/#remote-debugging. Only the port and socket path are read.
function activePort() {
  const home = homedir()
  const base = process.platform === 'darwin' ? join(home, 'Library/Application Support/Google/Chrome')
    : process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(home, 'AppData/Local'), 'Google/Chrome/User Data')
    : join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'google-chrome')
  try {
    const [port, path] = readFileSync(join(base, 'DevToolsActivePort'), 'utf8').split(/\r?\n/).map(s => s.trim())
    if (/^\d{1,5}$/.test(port) && +port > 0 && +port < 65536 && /^\/devtools\/browser\/[\w-]+$/.test(path))
      return 'ws://127.0.0.1:' + port + path
  } catch { /* fall through to the explicit message below */ }
  return undefined
}

export const setupHint = '请在本机 Chrome 打开 chrome://inspect/#remote-debugging 启用远程调试，Chrome 询问时点“允许”'

function localEndpoint(value:string) {
  const url = URL.parse(value)
  if (!url || url.username || url.password || !['ws:', 'http:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new Error('CONTENT_RSI_V4_CHROME 只能指向本机的 ws:// 或 http:// 调试地址')
  return url
}

// CONTENT_RSI_V4_CHROME accepts a browser WebSocket URL or a local http://host:port endpoint.
export async function chromeEndpoint(signal?:AbortSignal) {
  const value = process.env.CONTENT_RSI_V4_CHROME?.trim()
  if (!value) {
    const found = activePort()
    if (!found) throw new Error('未找到已开启远程调试的桌面 Chrome。' + setupHint)
    return found
  }
  const url = localEndpoint(value)
  if (url.protocol === 'ws:') return url.href
  let ws = ''
  try {
    const response = await fetch(new URL('/json/version', url), {
      redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]),
    })
    ws = String((await response.json() as {webSocketDebuggerUrl?:string}).webSocketDebuggerUrl ?? '')
  } catch (e) {
    throw new Error('无法从 ' + url.origin + ' 读取 Chrome 调试连接。' + setupHint, {cause: e})
  }
  if (!ws.startsWith('ws://')) throw new Error('调试地址没有返回浏览器连接')
  return localEndpoint(ws).href
}

type Handler = (params:any, sessionId?:string) => void
type Pending = {ok:(v:any)=>void, fail:(e:Error)=>void, timer:NodeJS.Timeout}

// A small flat-session CDP client. It only ever attaches to targets this
// process created, so the user's own tabs are never inspected or driven.
export class Chrome {
  private next = 1
  private pending = new Map<number, Pending>()
  private handlers = new Map<string, Set<Handler>>()
  private ws:WebSocket
  closed:Promise<void>
  private constructor(ws:WebSocket) {
    this.ws = ws
    this.closed = new Promise(resolve => ws.addEventListener('close', () => {
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.fail(new Error('与 Chrome 的连接已断开')) }
      this.pending.clear()
      resolve()
    }, {once: true}))
    ws.addEventListener('message', ({data}) => {
      let msg
      try { msg = JSON.parse(String(data)) } catch { return }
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
    })
  }
  // Chrome asks the user before accepting a new remote debugging client, so
  // the handshake or the first command can wait for that answer.
  static async connect(url:string, wait:number) {
    const ws = new WebSocket(url)
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => { ws.close(); fail(new Error('等待 Chrome 允许调试连接超时。' + setupHint)) }, wait)
      ws.addEventListener('open', () => { clearTimeout(timer); ok() }, {once: true})
      ws.addEventListener('error', () => { clearTimeout(timer); fail(new Error('无法连接桌面 Chrome。' + setupHint)) }, {once: true})
    })
    const chrome = new Chrome(ws)
    try {
      await chrome.send('Browser.getVersion', {}, undefined, wait)
    } catch (e) {
      chrome.close()
      throw new Error('Chrome 未允许调试连接。' + setupHint, {cause: e})
    }
    return chrome
  }
  send<T = any>(method:string, params:object = {}, sessionId?:string, timeout = 30000):Promise<T> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('与 Chrome 的连接已断开'))
    const id = this.next++
    return new Promise<T>((ok, fail) => {
      const timer = setTimeout(() => { this.pending.delete(id); fail(new Error('Chrome 响应超时 ' + method)) }, timeout)
      this.pending.set(id, {ok, fail, timer})
      this.ws.send(JSON.stringify(sessionId ? {id, method, params, sessionId} : {id, method, params}))
    })
  }
  on(method:string, fn:Handler, sessionId?:string) {
    const key = sessionId === undefined ? method : method + '@' + sessionId
    const set = this.handlers.get(key) ?? new Set()
    set.add(fn)
    this.handlers.set(key, set)
    return () => { set.delete(fn); if (!set.size) this.handlers.delete(key) }
  }
  get open() { return this.ws.readyState === WebSocket.OPEN }
  close() { try { this.ws.close() } catch { /* already closed */ } }
}
