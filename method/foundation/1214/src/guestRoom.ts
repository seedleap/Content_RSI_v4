// 没登录的玩家在网页里进房。
// 平台 Runtime 接管了 fetch，给发往房间服务的每个请求附上宿主给的身份票据，拿不到票据就不发请求。
// 普通分享页给匿名玩家的是旧游客票据，房间网关不认，带上就一直进不去，不带则按游客入座。
// 匿名玩家本来就该以游客进房，所以这几个请求改走 XMLHttpRequest，不附票据。
// 登录玩家和官网访客的票据网关认得，宿主不标匿名，进房照旧交给 Runtime。
import { isNativeRoomHost, readPlayerToken } from './room/managedSession'

const host = /^colyseus[a-z-]*\.(?:loopit\.me|loopit\.com|loopit\.com\.cn|sddev\.org)$/
// 选区和唤起房间不看身份，也就不用等宿主先取到票据。只有进房要分清是不是匿名。
const prepare = /^\/api\/(?:regions|games\/[^/]+\/launch)$/
const enter = /^\/g\/[^/]+\/matchmake\//

/** 给玩家看的网页，如分享页和官网。App、发布预览和直接打开的本机页面都不算。 */
export function inWebPage(): boolean {
  return typeof window !== 'undefined' && window.parent !== window && !isNativeRoomHost() &&
    ![...new URLSearchParams(window.location.search).keys()].some(key => key.includes('loopit_preview'))
}

function send(request: Request, body: string | null): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest(), { signal } = request
    const stop = () => { xhr.abort(); reject(signal.reason ?? new DOMException('Request cancelled', 'AbortError')) }
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    xhr.open(request.method, request.url)
    xhr.withCredentials = request.credentials === 'include'
    request.headers.forEach((value, name) => xhr.setRequestHeader(name, value))
    xhr.onloadend = () => signal.removeEventListener('abort', stop)
    xhr.onerror = () => reject(new TypeError('Failed to fetch'))
    xhr.onload = () => {
      const headers = new Headers()
      for (const line of xhr.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
        const at = line.indexOf(':')
        if (at > 0) headers.append(line.slice(0, at), line.slice(at + 1).trim())
      }
      resolve(new Response([204, 205, 304].includes(xhr.status) ? null : xhr.responseText, { status: xhr.status, headers }))
    }
    xhr.send(body)
  })
}

/** 只改匿名网页玩家的房间请求，其余原样交回 platform。 */
export function guestFetch(platform: typeof fetch): typeof fetch {
  return (input, init) => {
    let url: URL
    try { url = new URL(input instanceof Request ? input.url : input, window.location.href) } catch { return platform(input, init) }
    const entering = enter.test(url.pathname)
    if (url.protocol !== 'https:' || !host.test(url.hostname) || !(entering || prepare.test(url.pathname)) || !inWebPage()) return platform(input, init)
    return (async () => {
      if (entering && await readPlayerToken()) return platform(input, init)
      const request = new Request(input, init)
      return send(request, request.method === 'GET' ? null : await request.text())
    })()
  }
}

if (typeof window !== 'undefined' && window.parent !== window) window.fetch = guestFetch(window.fetch.bind(window))
