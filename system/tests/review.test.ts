// Review windows in a temporary Chrome profile. A local HTTPS page behaves like a
// pushy video site: it tries to autoplay, pauses other tabs, and moves on to
// another work at the end. The real desktop Chrome and its login are never used.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Chrome, chromeEndpoint } from '../review/cdp.ts'
import { endReview } from '../review/client.ts'
import { viewed } from '../review/record.ts'

const binary = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(existsSync) ?? ''
const skip = (!existsSync(binary) || process.platform === 'win32') && '需要本机 Chrome'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'v4-review-')))
const socket = join(root, 's', 'broker.sock')
const host = 'review.example.test'
let browser:ChildProcess|undefined, server:ReturnType<typeof createServer>|undefined
let endpoint = '', review = '', observer:Chrome
const servers:ChildProcess[] = []

const page = `<!doctype html><meta charset=utf-8><title>测试测评</title><meta name=description content="一段用于验证的测评">
<video id=v src="/clip.mp4" playsinline style="width:320px"><track kind=subtitles srclang=zh src="/clip.vtt" default></video>
<script>
window.volumeEvents = 0
window.heard = 0
v.addEventListener('volumechange', () => volumeEvents++)
const channel = new BroadcastChannel('player')
channel.onmessage = () => { heard++; v.pause() }
addEventListener('storage', () => { heard++; v.pause() })
v.addEventListener('play', () => { channel.postMessage('mine'); localStorage.setItem('player-volume', '0') })
v.addEventListener('playing', () => setTimeout(() => v.pause(), 700), {once: true})
v.addEventListener('ended', () => { location.href = '/other/' })
v.muted = location.search === '?muted'
v.play().catch(() => {})
</script>`
// The user's own tab on the same site, outside this system.
const mine = `<!doctype html><title>我的标签页</title><script>
window.heard = 0
const channel = new BroadcastChannel('player')
channel.onmessage = () => heard++
addEventListener('storage', () => heard++)
window.speak = () => { channel.postMessage('user'); localStorage.setItem('from-user', '1') }
</script>`
const vtt = 'WEBVTT\n\n00:00.000 --> 00:02.000\n第一句\n\n00:06.000 --> 00:09.000\n第二句\n'

before(async () => {
  if (skip) return
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + host, '-days', '2',
    '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem')], {stdio: 'ignore'})
  const clip = join(import.meta.dirname, 'fixtures/review.mp4')
  server = createServer({key: readFileSync(join(root, 'key.pem')), cert: readFileSync(join(root, 'cert.pem'))}, (req, res) => {
    if (req.url === '/clip.mp4') {
      const size = statSync(clip).size
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
      const start = m ? +m[1] : 0, end = m?.[2] ? +m[2] : size - 1
      res.writeHead(m ? 206 : 200, {'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': end - start + 1,
        ...(m ? {'content-range': `bytes ${start}-${end}/${size}`} : {})})
      return createReadStream(clip, {start, end}).pipe(res)
    }
    if (req.url === '/clip.vtt') return res.writeHead(200, {'content-type': 'text/vtt'}).end(vtt)
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}).end(req.url?.startsWith('/review/') ? page
      : req.url?.startsWith('/mine/') ? mine : '<title>其他作品</title>')
  })
  await new Promise<void>(ok => server!.listen(0, '127.0.0.1', ok))
  const port = (server.address() as {port:number}).port
  review = `https://${host}:${port}/review/`
  const profile = join(root, 'profile')
  // Keep the fixture off the speakers without changing the player's media state.
  browser = spawn(binary, ['--headless=new', '--mute-audio', '--user-data-dir=' + profile, '--remote-debugging-port=0', '--no-first-run',
    '--no-default-browser-check', '--use-mock-keychain', '--password-store=basic', '--ignore-certificate-errors',
    '--host-resolver-rules=MAP ' + host + ' 127.0.0.1', 'about:blank'], {stdio: 'ignore'})
  const file = join(profile, 'DevToolsActivePort')
  for (let i = 0; i < 150 && !existsSync(file); i++) await sleep(100)
  const [p, path] = readFileSync(file, 'utf8').trim().split('\n')
  endpoint = 'ws://127.0.0.1:' + p + path
  observer = await Chrome.connect(endpoint, 10000)
})

after(async () => {
  for (const child of servers) child.kill()
  observer?.close()
  if (browser && browser.exitCode === null) await new Promise(ok => { browser!.once('exit', ok); browser!.kill() })
  server?.close()
  for (let i = 0; i < 40 && existsSync(socket); i++) await sleep(100)
  rmSync(root, {recursive: true, force: true})
})

type Content = {type:string, text?:string, data?:string}
function viewer(env:Record<string, string> = {}) {
  const session = randomUUID()
  const record = join(root, session + '.jsonl')
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../review/mcp.ts')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, CONTENT_RSI_V4_CHROME: endpoint,
      CONTENT_RSI_V4_REVIEW_URL: review, CONTENT_RSI_V4_REVIEW_SESSION: session, CONTENT_RSI_V4_REVIEW_SOCKET: socket,
      CONTENT_RSI_V4_REVIEW_RECORD: record, CONTENT_RSI_V4_CHROME_LINGER_MS: '1500', ...env},
  })
  servers.push(child)
  let next = 1
  const waiting = new Map<number, (v:any)=>void>()
  createInterface({input: child.stdout!}).on('line', line => {
    const msg = JSON.parse(line)
    waiting.get(msg.id)?.(msg)
    waiting.delete(msg.id)
  })
  const rpc = (method:string, params:object = {}) => new Promise<any>(ok => {
    const id = next++
    waiting.set(id, ok)
    child.stdin!.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n')
  })
  const tool = async (name:string, args:object = {}) => {
    const {result} = await rpc('tools/call', {name, arguments: args})
    const content:Content[] = result.content
    return {error: !!result.isError, text: content.filter(c => c.type === 'text').map(c => c.text).join('\n'),
      images: content.filter(c => c.type === 'image').map(c => c.data!)}
  }
  return {session, record, child, rpc, tool}
}
async function windows() {
  const {targetInfos} = await observer.send('Target.getTargets')
  const pages = targetInfos.filter((t:any) => t.type === 'page' && t.url.startsWith('https://' + host) && !t.url.includes('/mine/'))
  // A target that is closing can still be listed. Skip it once its window is gone.
  const found = await Promise.all(pages.map(async (t:any) => {
    const window = await observer.send('Browser.getWindowForTarget', {targetId: t.targetId}).catch(() => null)
    return window ? [{...t, windowId: window.windowId}] : []
  }))
  return found.flat()
}
// Read the native media state from an isolated world, where the page cannot patch prototypes.
async function inspect(targetId:string) {
  const {sessionId} = await observer.send('Target.attachToTarget', {targetId, flatten: true})
  try {
    const {frameTree} = await observer.send('Page.getFrameTree', {}, sessionId)
    const {executionContextId} = await observer.send('Page.createIsolatedWorld', {frameId: frameTree.frame.id}, sessionId)
    const read = async (expression:string, contextId?:number) => (await observer.send('Runtime.evaluate',
      {expression, returnByValue: true, ...(contextId ? {contextId} : {})}, sessionId)).result.value
    return {
      nativeMuted: await read('document.querySelector("video").muted', executionContextId),
      playbackRate: await read('document.querySelector("video").playbackRate', executionContextId),
      paused: await read('document.querySelector("video").paused', executionContextId),
      pageMuted: await read('document.querySelector("video").muted'),
      nativeOutput: await read(`(() => {
        const ctx = new AudioContext()
        try { return ctx.destination instanceof AudioDestinationNode } finally { ctx.close() }
      })()`),
      volumeEvents: await read('volumeEvents'),
      heard: await read('window.heard'),
      saved: await read('localStorage.getItem("player-volume")', executionContextId),
      seen: await read('localStorage.getItem("player-volume")'),
      href: await read('location.pathname'),
    }
  } finally { await observer.send('Target.detachFromTarget', {sessionId}) }
}
const jpeg = (data:string) => Buffer.from(data, 'base64').subarray(0, 2).toString('hex') === 'ffd8'

test('parallel review windows open on first use, respect each player’s audio settings and keep playback independent', {skip}, async () => {
  const a = viewer(), b = viewer({CONTENT_RSI_V4_REVIEW_URL: review + '?muted'})
  for (const v of [a, b]) {
    const init = await v.rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '1'}})
    assert.equal(init.result.protocolVersion, '2025-06-18')
    const names = (await v.rpc('tools/list')).result.tools.map((t:any) => t.name)
    assert.deepEqual(names, ['review_watch', 'review_frame'])
  }
  assert.equal((await windows()).length, 0, '调用观看工具之前不开窗')
  // No open call: the first look at the review opens the window and introduces it once.
  const opened = await Promise.all([a.tool('review_frame'), b.tool('review_frame')])
  for (const o of opened) {
    assert.ok(!o.error, o.text)
    assert.match(o.text, /标题：测试测评/)
    assert.match(o.text, /时长：00:12\.000/)
    assert.match(o.text, /简介：一段用于验证的测评/)
    assert.match(o.text, /当前 00:00\.000 \/ 00:12\.000/)
    assert.ok(o.images.length === 1 && jpeg(o.images[0]))
  }
  const open = await windows()
  assert.equal(open.length, 2)
  assert.notEqual(open[0].windowId, open[1].windowId, '每个会话独立开窗')
  const {targetId: user} = await observer.send('Target.createTarget', {url: review.replace('/review/', '/mine/'), newWindow: true})
  const {sessionId: userSession} = await observer.send('Target.attachToTarget', {targetId: user, flatten: true})
  const inUser = async (expression:string) => (await observer.send('Runtime.evaluate', {expression, returnByValue: true}, userSession)).result.value
  for (let i = 0; i < 50 && await inUser('typeof speak') !== 'function'; i++) await sleep(100)

  // Both play at once while the site pauses itself, and the user's own tab broadcasts.
  const watching = Promise.all([
    a.tool('review_watch', {start: 0, seconds: 3, frames: 3}),
    b.tool('review_watch', {start: 6.5, seconds: 3, frames: 2, rate: 1.5}),
  ])
  await sleep(1200)
  await inUser('speak()')
  const [first, second] = await watching
  assert.ok(!first.error && !second.error, first.text + second.text)
  assert.match(first.text, /已看 00:00\.000–00:0[23]\.\d{3} \/ 00:12\.000/)
  assert.match(second.text, /已看 00:06\.500–00:09\.\d{3} \/ 00:12\.000/)
  assert.match(first.text, /\[00:00\.000\] 第一句/)
  assert.doesNotMatch(first.text + second.text, /标题：|简介：/, '标题和简介只在本回合首次调用时附带')
  assert.match(second.text, /\[00:06\.000\] 第二句/)
  assert.doesNotMatch(first.text, /第二句/)
  assert.equal(first.images.length, 3)
  assert.equal(second.images.length, 2)
  assert.ok([...first.images, ...second.images].every(jpeg))
  assert.equal(new Set(first.images).size, 3, '同一段内的画面应随播放变化')
  assert.match(first.text + second.text, /已按本会话的操作恢复/)

  const watched = await windows()
  assert.deepEqual(watched.map(w => w.url).sort(), [review, review + '?muted'])
  for (const w of watched) {
    const state = await inspect(w.targetId)
    const muted = w.url === review + '?muted'
    assert.equal(state.nativeMuted, muted, '保留播放器自己的静音选择')
    assert.equal(state.pageMuted, state.nativeMuted, '页面看到真实的静音状态')
    assert.equal(state.volumeEvents, Number(muted), '仅播放器主动静音时触发音量事件')
    assert.equal(state.nativeOutput, true, 'Web Audio 直接使用原生输出节点')
    assert.equal(state.heard, 0, '测评窗口收不到其他标签页的消息')
    assert.equal(state.seen, '0', '页面内的存储照常可用')
    assert.equal(state.saved, null, '页面写入不进入用户资料')
  }
  assert.equal(await inUser('heard'), 0, '用户自己的标签页没有被测评窗口打扰')
  assert.equal(await inUser('localStorage.getItem("player-volume")'), null)
  await observer.send('Target.closeTarget', {targetId: user})

  const frame = await a.tool('review_frame', {at: 5})
  assert.ok(!frame.error, frame.text)
  assert.match(frame.text, /当前 00:05\.000 \/ 00:12\.000/)
  assert.equal(frame.images.length, 1)
  assert.ok(jpeg(frame.images[0]))

  // Playing past the end does not let the page move on to another work.
  const end = await b.tool('review_watch', {start: 10, seconds: 10, frames: 1, rate: 2})
  assert.match(end.text, /测评已播完/)
  const target = (await windows()).find(w => w.url.includes('/review/'))
  assert.equal((await inspect(target.targetId)).href, '/review/')

  // A window closed from outside reopens on the next call, at the last position.
  const mineWindow = (await windows()).find(w => w.url === review)
  await observer.send('Target.closeTarget', {targetId: mineWindow.targetId})
  for (let i = 0; i < 50 && (await windows()).length > 1; i++) await sleep(100)
  assert.equal((await windows()).length, 1)
  const reopened = await a.tool('review_frame')
  assert.match(reopened.text, /^当前 00:05\.000/, '重新打开时回到上次位置，不再重复介绍')
  assert.equal((await windows()).length, 2)
  b.child.stdin!.end()
  for (let i = 0; i < 50 && (await windows()).length > 1; i++) await sleep(100)
  assert.equal((await windows()).length, 1, '会话进程退出后自动关闭其窗口')
  assert.equal(await endReview(socket, a.session), true)
  assert.equal((await windows()).length, 0)
  assert.equal(await endReview(socket, a.session), false)
  assert.match((await a.tool('review_frame')).text, /观看已结束/)
  a.child.stdin!.end()
  // The record lists every frame that went back to the session, and the last refusal.
  const lines = readFileSync(a.record, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => [l.tool, l.frames ?? l.error]),
    [['review_frame', 1], ['review_watch', 3], ['review_frame', 1], ['review_frame', 1], ['review_frame', '本次制作的观看已结束']])
  const seen = viewed(a.record)!
  assert.equal(seen.frames, 6)
  assert.equal(seen.duration, 12)
  assert.ok(seen.played > 2 && seen.played <= 3.2, String(seen.played))
  assert.match(seen.error!, /观看已结束/)
  assert.equal(viewed(b.record)!.frames, 1 + 2 + 1)
  for (let i = 0; i < 60 && existsSync(socket); i++) await sleep(100)
  assert.ok(!existsSync(socket), '空闲后代理退出')
})

test('review_watch samples 12 frames by default and accepts up to 16', {skip}, async t => {
  const v = viewer()
  t.after(() => { v.child.stdin!.end() })
  const {tools} = (await v.rpc('tools/list')).result
  const frames = tools.find((tool:any) => tool.name === 'review_watch').inputSchema.properties.frames
  assert.equal(frames.default, 12)
  assert.equal(frames.maximum, 16)

  for (const [args, count] of [[{}, 12], [{frames: 16}, 16], [{frames: 8}, 8], [{frames: 0}, 0]] as const) {
    const segment = await v.tool('review_watch', {start: 0, seconds: 4, rate: 2, ...args})
    assert.ok(!segment.error, segment.text)
    assert.equal(segment.images.length, count, segment.text)
    assert.ok(segment.images.every(jpeg))
  }
})

test('review_watch plays at quarter speed and labels each image in milliseconds', {skip}, async t => {
  const v = viewer()
  t.after(() => { v.child.stdin!.end() })
  const {tools} = (await v.rpc('tools/list')).result
  const props = tools.find((tool:any) => tool.name === 'review_watch').inputSchema.properties
  assert.equal(props.rate.minimum, 0.25)
  const segment = await v.tool('review_watch', {start: 1.125, seconds: 1, frames: 4, rate: 0.25})
  assert.ok(!segment.error, segment.text)
  assert.match(segment.text, /已看 00:01\.125–/)
  assert.equal(segment.images.length, 4)
  assert.equal(segment.text.match(/画面 00:\d\d\.\d{3}/g)?.length, 4)
  const state = await inspect((await windows())[0].targetId)
  assert.equal(state.playbackRate, 0.25)
  assert.equal(state.paused, true)
})

test('review_frame captures a paused sequence on the video timeline and stops at the end', {skip}, async t => {
  const v = viewer()
  t.after(() => { v.child.stdin!.end() })
  const {tools} = (await v.rpc('tools/list')).result
  const props = tools.find((tool:any) => tool.name === 'review_frame').inputSchema.properties
  assert.equal(props.count.default, 1)
  assert.equal(props.interval.default, 0.1)
  const times = (s:string) => [...s.matchAll(/画面 (\d+:\d\d\.\d{3})/g)].map(m => m[1])
  const burst = await v.tool('review_frame', {at: 1.125, count: 8, interval: 0.1})
  assert.ok(!burst.error, burst.text)
  assert.deepEqual(times(burst.text), Array.from({length: 8}, (_, i) => '00:01.' + (125 + i * 100)))
  assert.equal(burst.images.length, 8)
  assert.ok(burst.images.every(jpeg))
  assert.equal(new Set(burst.images).size, 8, '测试视频为每秒十帧，间隔 100 毫秒应取得不同画面')
  assert.equal((await inspect((await windows())[0].targetId)).paused, true)
  const next = await v.tool('review_frame', {count: 2, interval: 0.025})
  assert.deepEqual(times(next.text), ['00:01.825', '00:01.850'])
  const tail = await v.tool('review_frame', {at: 11.875, count: 8})
  assert.deepEqual(times(tail.text), ['00:11.875', '00:11.975'])
  assert.equal(tail.images.length, 2)
  assert.match(tail.text, /片尾/)
  assert.deepEqual(times((await v.tool('review_frame')).text), ['00:11.975'])
  for (const args of [{count: 0}, {count: 1.5}, {count: props.count.maximum + 1}, {interval: 0}])
    assert.ok((await v.tool('review_frame', args)).error)
})

test('zero linger still accepts the first client and reports an unreachable Chrome', {skip}, async () => {
  const v = viewer({CONTENT_RSI_V4_CHROME: 'ws://127.0.0.1:9/devtools/browser/none', CONTENT_RSI_V4_CHROME_LINGER_MS: '0',
    CONTENT_RSI_V4_REVIEW_SOCKET: join(root, 'u', 'broker.sock')})
  const r = await v.tool('review_watch')
  assert.ok(r.error)
  assert.match(r.text, /chrome:\/\/inspect\/#remote-debugging/)
  assert.equal(r.images.length, 0)
  v.child.stdin!.end()
  // No frame reached the session, and the record says why.
  const seen = viewed(v.record)!
  assert.equal(seen.calls, 1)
  assert.equal(seen.frames, 0)
  assert.match(seen.error!, /chrome:\/\/inspect\/#remote-debugging/)
})

test('Chrome discovery only accepts a local debugging connection', async t => {
  const env = process.env
  process.env = {...env, CONTENT_RSI_V4_CHROME: 'http://localhost:9222'}
  t.after(() => { process.env = env })
  let webSocketDebuggerUrl = 'ws://example.org/devtools/browser/not-local'
  t.mock.method(globalThis, 'fetch', async (url:URL, init:RequestInit) => {
    assert.equal(url.href, 'http://localhost:9222/json/version')
    assert.equal(init.redirect, 'error')
    return Response.json({webSocketDebuggerUrl})
  })
  await assert.rejects(chromeEndpoint(), /只能指向本机/)
  webSocketDebuggerUrl = 'ws://127.0.0.1:9222/devtools/browser/local'
  assert.equal(await chromeEndpoint(), webSocketDebuggerUrl)
  // Nothing listening: say where to turn debugging on, not just that a fetch failed.
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed') })
  await assert.rejects(chromeEndpoint(), /无法从 http:\/\/localhost:9222 读取 Chrome 调试连接.*chrome:\/\/inspect\/#remote-debugging/)
})
