// 普通分享页的本机替身。外层页面、iframe 权限和宿主能力照 leap_loopit_share 的 GameFrame 与 createBridgeHost：
// 只提供 auth 和 device，身份固定为匿名，外层网址的参数原样传给游戏。地址由浏览器在本机应答，不访问线上。
export const shareOrigin = 'https://share.loopit.me'
export const project = '0f0f0f0f-0000-4000-8000-000000000001'
export const shareUrl = shareOrigin + '/game/' + project
// 分享页顶部的下载栏占去的高度，游戏区域与工坊验收视口一致。
export const bar = 72

function host({ game, uid }) {
  const url = new URL(game), frame = document.querySelector('iframe')
  for (const [key, value] of new URLSearchParams(location.search)) if (!url.searchParams.has(key)) url.searchParams.append(key, value)
  const answers = {
    // 票据和域名都是假的。.invalid 不会解析，作品误用它也到不了线上。
    'auth.getAuthInfo': { errMsg: 'ok', data: { token: 'guest.' + uid, userId: uid, domainname: 'api.share-guest.invalid', isAnonymous: true } },
    'device.getDeviceInfo': { errMsg: 'ok', data: { os: 'web', env: 'prod', appVersion: '1.0.0', bridgeVersion: '1.0.0' } },
  }
  const post = data => frame.contentWindow?.postMessage(data, url.origin)
  const init = () => post({ __LeapBridge_init: true, parentOrigin: location.origin, capabilities: { version: '1.0.0', bridgeVersion: '1.0.0',
    moduleVersions: { auth: '1.0.0', device: '1.0.0' }, modules: { auth: ['getAuthInfo'], device: ['getDeviceInfo'] } } })
  const started = Date.now(), timer = setInterval(() => { if (Date.now() - started > 5000) clearInterval(timer); else init() }, 100)
  addEventListener('message', event => {
    if (event.source !== frame.contentWindow || event.origin !== url.origin) return
    if (event.data?.__LeapBridge_ready === true) return clearInterval(timer)
    const request = event.data?.__LeapBridge_call === true && event.data.request
    if (!request?.callbackId) return
    const data = answers[request.type + '.' + request.action]
    post({ __LeapBridge_callback: true, response: { type: 'callback', callbackId: request.callbackId, success: !!data,
      ...(data ? { data } : { error: { code: 'UNKNOWN_ACTION', message: request.type + '.' + request.action + ' not implemented' } }) } })
  })
  frame.src = url.href
  init()
}
export const sharePage = options => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>share</title>
<style>body{margin:0;background:#05060a;height:100vh;display:flex;flex-direction:column}header{height:${bar}px}iframe{flex:1;border:0;background:#000}</style>
<header></header><iframe name="game" allow="autoplay; fullscreen; camera; microphone; geolocation; gamepad; accelerometer; gyroscope"></iframe>
<script>(${host})(${JSON.stringify(options)})</script>`

// 线上房间网关的本机替身。平台 Runtime 只给它认识的网关附票据，所以要用线上的域名才测得出来。
// 规则照线上实测：不带票据按游客入座，带分享页的旧游客票据或空票据都拒绝，页面会一直停在“连接中”。
export const gateway = 'colyseus-us.loopit.me'
export async function openGateway(context, endpoint) {
  const local = new URL(endpoint), at = (url, protocol) => { const to = new URL(url); to.protocol = protocol; to.host = local.host; return to.href }
  // 开发服把本机房间地址写进这个模块，换成网关的地址。
  await context.route(/\/src\/room\/useGameRoom\.ts/, async route => {
    const response = await route.fetch(), source = await response.text()
    await route.fulfill({ response, body: source.replaceAll(endpoint, 'wss://' + gateway + local.pathname) })
  })
  await context.route('https://' + gateway + '/**', async route => {
    const request = route.request(), headers = await request.allHeaders()
    const cors = { 'access-control-allow-origin': headers.origin ?? '*', 'access-control-allow-credentials': 'true', 'content-type': 'application/json' }
    if ('identitytoken' in headers) return route.fulfill({ status: 525, headers: cors, body: '{"code":525,"error":"Invalid or expired player token"}' })
    const response = await route.fetch({ url: at(request.url(), 'http:') })
    await route.fulfill({ status: response.status(), headers: cors, body: await response.text() })
  })
  await context.routeWebSocket(url => url.host === gateway, page => {
    const room = new WebSocket(at(page.url(), 'ws:')), waiting = []
    room.binaryType = 'arraybuffer'
    room.onopen = () => { for (const data of waiting.splice(0)) room.send(data) }
    room.onmessage = ({ data }) => page.send(typeof data === 'string' ? data : Buffer.from(data))
    room.onclose = ({ code, reason }) => { void page.close({ code: code === 1006 ? 4999 : code, reason }).catch(() => {}) }
    page.onMessage(data => { if (room.readyState === 1) room.send(data); else if (room.readyState === 0) waiting.push(data) })
    page.onClose(() => room.close())
  })
}

// 游戏页脚本，早于作品运行。平台在构建时写入作品编号，这里补上。本机内购替身会注入已登录身份，分享页没有，挡住它。
// copied 记下玩家用系统的复制（长按菜单或快捷键）取走的文字。分享页没有给 iframe 剪贴板权限，网页自己复制不了。
export function guestFrame(project) {
  if (window.parent === window) return
  window.__ENV__ = { ...window.__ENV__, project_id: project }
  Object.defineProperty(window, '__LoopitRuntime__', { configurable: true, get: () => undefined, set() {} })
  const copied = []
  Object.defineProperty(window, '__lp_copied__', { value: copied })
  document.addEventListener('copy', event => {
    const field = document.activeElement
    const text = event.isTrusted ? (field?.value ?? '').slice(field?.selectionStart, field?.selectionEnd) || String(getSelection()) : ''
    if (text) copied.push(text)
  })
}

// 让只认页面的写法照常用在 iframe 里的游戏上：查找、求值和等待走游戏那一层，触控、截图和关闭走整页。
const whole = new Set(['goto', 'waitForTimeout', 'page', 'name', 'isDetached', 'parentFrame', 'childFrames', 'frameElement'])
const outer = new WeakMap()
export function inside(page) {
  const game = new Proxy(page, { get(target, key) {
    const frame = whole.has(key) ? undefined : target.frame({ name: 'game' })
    const from = frame && typeof frame[key] === 'function' ? frame : target, value = from[key]
    return typeof value === 'function' ? value.bind(from) : value
  } })
  outer.set(game, page)
  return game
}
export const wholePage = page => outer.get(page) ?? page
