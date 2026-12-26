// 匿名网页玩家的房间请求不带票据，其他人和其他请求都原样交给平台。身份、宿主和网络用替身，不访问线上。
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { base, pinnedFiles } from '../workshop/foundation.ts'
import { readFileSync } from 'node:fs'

const host = {native:false, token:undefined as string|undefined, asked:0}
type Sent = {method:string, url:string, headers:Record<string, string>, body:string|null, credentials:boolean}
const sent:Sent[] = [], platform:string[] = []
let reply = {status:200, headers:'content-type: application/json\r\nretry-after: 2\r\n', body:'{"name":"game"}', hold:false}
class FakeXhr {
  status = 0; responseText = ''; withCredentials = false; onload?:() => void; onerror?:() => void; onloadend?:() => void
  request = {headers:{} as Record<string, string>} as Sent
  aborted = false
  open(method:string, url:string) { Object.assign(this.request, {method, url}) }
  setRequestHeader(name:string, value:string) { this.request.headers[name.toLowerCase()] = value }
  getAllResponseHeaders() { return reply.headers }
  abort() { this.aborted = true }
  send(body:string|null) {
    sent.push({...this.request, body, credentials:this.withCredentials})
    if (reply.hold) return
    queueMicrotask(() => { this.status = reply.status; this.responseText = reply.body; this.onload?.(); this.onloadend?.() })
  }
}
const page = {location:{href:'https://cdn.example/game/index.html', search:''}, parent:{} as unknown}
Object.assign(globalThis, {__guestHost:host, window:page, XMLHttpRequest:FakeXhr})
const platformFetch = (async (input:RequestInfo|URL) => { platform.push(String(input instanceof Request ? input.url : input)); return new Response('platform') }) as typeof fetch
Object.assign(page, {fetch:platformFetch})
registerHooks({resolve(specifier, context, next) {
  if (specifier !== './room/managedSession') return next(specifier, context)
  return {shortCircuit:true, url:'data:text/javascript,' + encodeURIComponent(`const h = globalThis.__guestHost
    export const isNativeRoomHost = () => h.native, readPlayerToken = async () => { h.asked++; return h.token }`)}
}})
const {guestFetch, inWebPage} = await import(pathToFileURL(join(base, 'src/guestRoom.ts')).href) as {guestFetch(platform:typeof fetch):typeof fetch, inWebPage():boolean}
const send = guestFetch(platformFetch)
const gateway = 'https://colyseus-us.loopit.me/g/c-1/matchmake/', enter = gateway + 'joinOrCreate/game'
const join1 = {method:'POST', headers:{'content-type':'application/json'}, body:'{"name":""}', credentials:'include'} as const
const reset = () => { sent.length = platform.length = 0; host.asked = 0; host.native = false; host.token = undefined; page.parent = {}; page.location.search = '' }

test('an anonymous web player enters rooms without any identity header', async () => {
  reset()
  for (const url of [enter, gateway + 'joinById/ab_1', gateway + 'reconnect/ab_1']) {
    const response = await send(url, join1)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {name:'game'})
    assert.equal(response.headers.get('retry-after'), '2')
  }
  assert.deepEqual(platform, [])
  assert.deepEqual(sent[0], {method:'POST', url:enter, headers:{'content-type':'application/json'}, body:'{"name":""}', credentials:true})
  // 网关的拒绝原样交给 SDK，由它报失败并重试。
  reply = {...reply, status:525, body:'{"code":525,"error":"no"}'}
  assert.equal((await send(enter, join1)).status, 525)
  reply = {...reply, status:200, body:'{"name":"game"}'}
})

test('choosing a region and waking the room do not wait for an identity', async () => {
  reset()
  host.token = 'signed-in'
  await send('https://colyseus.loopit.me/api/regions')
  await send('https://colyseus.loopit.me/api/games/c-1/launch?region=us-east-1', {method:'POST', headers:{'x-loopit-release-id':'r1'}})
  assert.deepEqual(sent.map(r => [r.method, r.headers, r.credentials]), [['GET', {}, false], ['POST', {'x-loopit-release-id':'r1'}, false]])
  assert.deepEqual([platform.length, host.asked], [0, 0])
})

test('recognized players, the app, previews and every other request stay with the platform', async () => {
  reset()
  host.token = 'recognized'
  await send(enter, join1)
  assert.deepEqual([platform.length, sent.length], [1, 0])
  const elsewhere:[() => void, string][] = [
    [() => { host.native = true }, enter],
    [() => { page.parent = page }, enter],
    [() => { page.location.search = '?loopit_preview=draft&loopit_preview_host=x' }, enter],
    [() => { page.location.search = '?__loopit_preview=cover' }, enter],
    [() => {}, 'https://api.loopit.me/api/v1/game_state/profiles'],
    [() => {}, 'https://colyseus-us.loopit.me.example.org/g/c-1/matchmake/joinOrCreate/game'],
    [() => {}, 'http://127.0.0.1:2567/g/local/matchmake/joinOrCreate/game'],
    [() => {}, 'https://colyseus-us.loopit.me/health'],
  ]
  for (const [arrange, url] of elsewhere) {
    reset()
    arrange()
    await send(url, join1)
    assert.deepEqual([platform.length, sent.length], [1, 0], url)
  }
  reset()
  assert.equal(inWebPage(), true)
})

test('a cancelled entry stops the request and keeps the caller’s reason', async () => {
  reset()
  reply.hold = true
  const controller = new AbortController(), reason = new Error('left the game')
  const pending = send(enter, {...join1, signal:controller.signal})
  while (!sent.length) await new Promise(done => setTimeout(done, 1))
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  await assert.rejects(send(enter, {...join1, signal:AbortSignal.abort(reason)}), error => error === reason)
  reply.hold = false
})

test('the fix is part of every game and cannot be dropped by accident', () => {
  assert.ok(pinnedFiles.includes('src/guestRoom.ts') && pinnedFiles.includes('src/useSession.ts'))
  assert.match(readFileSync(join(base, 'src/useSession.ts'), 'utf8'), /^import '\.\/guestRoom'$/m)
  assert.notEqual((page as unknown as {fetch:typeof fetch}).fetch, platformFetch, '加载后应已接管网页里的 fetch')
})
