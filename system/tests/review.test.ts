// The workshop's own Chrome on a temporary profile. A local HTTPS page behaves like a
// pushy video site: it tries to autoplay, pauses other windows, and moves on to
// another work at the end. The user's everyday Chrome and its login are never used.
// A wrapper stands in for Chrome: it maps the fixture host, keeps even the login window
// headless and opens a debugging port, so the test can look inside the broker's Chrome.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Chrome, reviewBrowserEnv } from '../review/cdp.ts'
import { downloadReview, ensureBroker, playReview, probeReview, reviewSocket, type BrokerClient } from '../review/client.ts'
import { download } from '../review/download.ts'
import { obtain, work } from '../material/index.ts'
import { idOf, openMaterials } from '../material/store.ts'
import { login } from '../review/login.ts'
import { viewed } from '../review/record.ts'
import { frame, label, watch } from '../review/view.ts'
import { ReviewWindow } from '../review/viewer.ts'

const binary = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(existsSync) ?? ''
const skip = (!existsSync(binary) || process.platform === 'win32') && '需要本机 Chrome'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'v4-review-')))
const profile = join(root, 'profile'), wrapper = join(root, 'chrome')
const socket = reviewSocket(profile)
const host = 'review.example.test'
let server:ReturnType<typeof createServer>|undefined
let site = '', review = '', observer:Awaited<ReturnType<typeof attach>>|undefined, observed = ''
const clients:BrokerClient[] = []
const env = process.env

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
// Like Bilibili's player, report the play. The test maps this host to a closed local port.
v.addEventListener('play', () => fetch('https://api.bilibili.com/x/click-interface/web/heartbeat?w_aid=1', {method: 'POST', credentials: 'include'})
  .then(r => r.json()).then(j => { window.reported = j.code }, () => { window.reported = 'failed' }), {once: true})
v.addEventListener('playing', () => setTimeout(() => v.pause(), 700), {once: true})
v.addEventListener('ended', () => { location.href = '/other/' })
v.muted = location.search === '?muted'
// A player that remembers the speed its user chose last time.
if (location.search === '?fast') v.playbackRate = 2
v.play().catch(() => {})
</script>`
// Another window on the same site in the same workshop browser, such as another production's.
const mine = `<!doctype html><title>其他窗口</title><script>
window.heard = 0
const channel = new BroadcastChannel('player')
channel.onmessage = () => heard++
addEventListener('storage', () => heard++)
window.speak = () => { channel.postMessage('user'); localStorage.setItem('from-user', '1') }
</script>`
// Reloads itself once a moment after opening, as Bilibili moves to /zh-Hans/.
const reloading = page.replace('<script>', `<script>
if (!sessionStorage.reloaded) { sessionStorage.reloaded = 1; setTimeout(() => location.reload(), 1500) }`)
// Pages for playing a whole review: short-video loops, and scripts that would fake or break a full playback.
const whole:Record<string, string> = {
  loop: '',
  rewind: "v.addEventListener('timeupdate', () => { if (v.currentTime > 11.6) v.currentTime = 0 })",
  skip: "setTimeout(() => { v.currentTime += 5 }, 3000)",
  finish: "setTimeout(() => { v.currentTime = v.duration }, 3000)",
  speed: "setTimeout(() => { v.playbackRate = 4 }, 3000)",
  back: "setTimeout(() => { v.currentTime = 0.5 }, 4000)",
  // Claims twice its real length, like a stream cut off halfway.
  short: '',
}
const wholePage = (name:string) => `<!doctype html><title>短视频</title><video id=v src="/clip.mp4" playsinline ${name === 'loop' ? 'loop' : ''}></video>
<script>${name === 'short' ? "Object.defineProperty(v, 'duration', {get: () => 24})" : ''}
v.addEventListener('play', () => { ${whole[name]} }, {once: true})</script>`
// TikTok shows its logo as a small looping clip while the review itself is still loading.
const splash = `<!doctype html><title>开屏动画</title><video src="/black.mp4" muted loop style="width:50px;height:50px"></video>
<script>setTimeout(() => { document.body.innerHTML = '<video src="/clip.mp4" playsinline style="width:320px"></video>' }, 2000)</script>`
// A short-video site whose player never reports a finished seek, though the video plays on well.
const seekless = `<!doctype html><title>跳不动的短视频</title><video src="/clip.mp4" playsinline style="width:320px"></video>
<script>addEventListener('seeked', e => e.stopImmediatePropagation(), true)</script>`
let blankLoads = 0
// Douyin's player: it opens on its smart setting and lists its levels a moment later. A level opens
// the file named after it. Those marked with a login do nothing for a guest but show a login window.
const leveled = (auto:string, levels:Record<string, string>) => `<!doctype html><title>有清晰度的短视频</title>
<video id=v src="/size/${auto}.mp4" playsinline style="width:320px"></video><div class=xgplayer-playclarity-setting></div>
<script>setTimeout(() => {
  const menu = document.querySelector('.xgplayer-playclarity-setting')
  for (const [name, file] of ${JSON.stringify([...Object.entries(levels), ['智能', auto]])}) {
    const item = menu.appendChild(document.createElement('div'))
    item.className = 'item'
    item.innerHTML = '<span>' + name + '</span>' + (file ? '' : '<span class=loginV2>登录即享</span>')
    // After a change the player takes a pause for a stall and nudges the video on.
    item.onclick = () => { fetch('/picked/' + encodeURIComponent(name)); if (!file) return document.body.append('请登录')
      v.src = '/size/' + file + '.mp4'
      v.addEventListener('playing', () => setTimeout(() => { v.currentTime += 1.5 }, 1500), {once: true}) }
  }
}, 700)</script>`
const leveledPages:Record<string, string> = {
  '7000000000000000005': leveled('360', {'高清 1080P': '', '高清 720P': '720', '标清 540P': '360'}),
  // 1080P never opens for one, and opens without a picture for the other.
  '7000000000000000006': leveled('360', {'高清 1080P': 'missing', '高清 720P': '720'}),
  '7000000000000000007': leveled('360', {'高清 1080P': 'dark', '高清 720P': '720'}),
  // Nothing above the site's own choice works, or is needed.
  '7000000000000000008': leveled('360', {'高清 1080P': 'missing', '高清 720P': 'missing'}),
  '7000000000000000009': leveled('1080', {'超清 4K': '', '高清 720P': '720'}),
  // Its player loads the file again halfway through and goes back to where it was.
  '7000000000000000013': leveled('360', {'高清 720P': '720'}) + `<script>v.addEventListener('timeupdate', function again() {
    if (v.currentTime < 3.5) return
    const at = v.currentTime
    v.removeEventListener('timeupdate', again)
    v.src = v.src + '?again'
    v.addEventListener('loadedmetadata', () => setTimeout(() => { v.currentTime = at }, 300), {once: true})
  })</script>`,
  // Labelled 1080P, yet smaller than what already plays. The best that really comes is kept.
  '7000000000000000014': leveled('720', {'高清 1080P': 'same', '高清 720P': '720'}),
  // Labelled 720P, yet no larger than what already plays.
  '7000000000000000011': leveled('360', {'高清 720P': 'same'}),
  // The site's opening animation covers the page, larger than the review, and goes away by itself.
  '7000000000000000010': leveled('360', {'高清 720P': '720'}).replace('<video id=v', '<video id=opening src="https://lf-douyin-pc-web.douyinstatic.com/size/1080.mp4" autoplay muted style="position:fixed;inset:0;width:100vw;height:100vh"></video><script>setTimeout(() => opening.remove(), 4000)</script><video id=v'),
}
// A long video streams in pieces under one address. Two seconds are loaded when the level is picked,
// and only what follows comes in the new size.
const streamed = `<!doctype html><title>分段的长视频</title><video id=v playsinline style="width:320px"></video>
<div class=xgplayer-playclarity-setting><div class=item>高清 720P</div><div class="item selected">智能</div></div>
<script>
const [high, smart] = document.querySelectorAll('.item'), media = new MediaSource()
high.onclick = () => { fetch('/picked/' + encodeURIComponent('分段 720P')); smart.classList.remove('selected'); high.classList.add('selected') }
v.src = URL.createObjectURL(media)
media.onsourceopen = async () => {
  const buffer = media.addSourceBuffer('video/mp4; codecs="avc1.42c01f"')
  const add = async (name, at) => { const data = await (await fetch('/size/' + name + '.mp4')).arrayBuffer(); buffer.timestampOffset = at
    buffer.appendBuffer(data); await new Promise(ok => buffer.onupdateend = ok) }
  media.duration = 5
  await add('start', 0)
  await new Promise(ok => v.addEventListener('timeupdate', () => v.currentTime > 0.3 && ok()))
  await add(high.classList.contains('selected') ? 'rest-720' : 'rest-360', 2)
  media.endOfStream()
}
</script>`
// The clips the pages above name, by file name. The test that uses them makes them.
const sized = new Map<string, Buffer>()
const picked:string[] = []
// Stands in for yt-dlp: notes how it was called, then saves a clip, refuses or hangs.
const ytdlp = `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), jar = args[args.indexOf('--cookies') + 1], url = args.at(-1)
const kind = url.split('/')[3]
fs.writeFileSync(${JSON.stringify(join(root, 'ytdlp-'))} + kind + '.json', JSON.stringify({args, jar, mode: fs.statSync(jar).mode & 0o777, cookies: fs.readFileSync(jar, 'utf8')}))
if (kind === 'save') {
  fs.copyFileSync(${JSON.stringify(join(import.meta.dirname, 'fixtures/review.mp4'))}, 'Site-1.mp4')
  console.log(JSON.stringify({title: '下载的测评', duration: 12, uploader: '某 UP 主', description: '第一行\\n第二行', filepath: process.cwd() + '/Site-1.mp4'}))
} else if (kind === 'refuse') {
  console.error('ERROR: [Site] 1: Sign in to confirm; please report this issue on  https://example.org/issues')
  process.exitCode = 1
} else if (kind === 'stall') setInterval(() => {}, 1000)
`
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
    if (req.url === '/black.mp4') return res.writeHead(200, {'content-type': 'video/mp4'}).end(readFileSync(join(import.meta.dirname, 'fixtures/black.mp4')))
    if (req.url?.startsWith('/picked/')) { picked.push(decodeURIComponent(req.url.slice(8))); return res.writeHead(204).end() }
    if (req.url?.startsWith('/size/')) {
      const data = sized.get(req.url.slice(6).split('?')[0])
      if (!data) return res.writeHead(404).end()
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? ''), from = m ? +m[1] : 0, to = m?.[2] ? +m[2] : data.length - 1
      return res.writeHead(m ? 206 : 200, {'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': to - from + 1,
        'access-control-allow-origin': '*', ...(m ? {'content-range': `bytes ${from}-${to}/${data.length}`} : {})}).end(data.subarray(from, to + 1))
    }
    const remote = req.url === '/cross-black/' ? 'black' : req.url === '/cross-video/' ? 'clip' : undefined
    if (remote) return res.writeHead(200, {'content-type': 'text/html'}).end(
      `<video src="https://media.example.test:${port}/${remote}.mp4" playsinline></video>`)
    // The third video was taken down, and its address leads to another one.
    if (req.url === '/video/7000000000000000003') return res.writeHead(302, {location: '/video/7000000000000000001'}).end()
    if (req.url === '/save/') res.setHeader('set-cookie', 'sid=guest; Path=/; Secure; HttpOnly')
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}).end(req.url?.startsWith('/review/') ? page
      : req.url?.startsWith('/splash/') ? splash
      : req.url === '/video/7000000000000000004' ? '<title>短视频</title><video></video><p>你要观看的视频不存在</p><dialog open>登录</dialog>'
      : req.url === '/video/7000000000000000012' ? streamed
      : req.url === '/video/7000000000000000021' ? (++blankLoads === 1 ? '<button>登录</button>' : seekless + '<dialog open>请登录后观看</dialog>')
      : req.url === '/video/7000000000000000022' ? '<title>验证码中间页</title>'
      : req.url === '/video/7000000000000000023' ? '<p>请登录后观看</p>'
      : req.url === '/video/7000000000000000024' ? '<p>该视频为私密视频</p>'
      : leveledPages[req.url?.split('/')[2] ?? ''] ? leveledPages[req.url!.split('/')[2]]
      : req.url?.startsWith('/video/') ? seekless
      : req.url?.startsWith('/mine/') ? mine
      : req.url?.startsWith('/reload/') ? reloading
      : req.url?.startsWith('/whole/') ? wholePage(req.url.split('/')[2])
      : req.url?.startsWith('/black/') ? '<!doctype html><title>黑屏</title><video src="/black.mp4" playsinline></video>'
      : '<title>其他作品</title>')
  })
  await new Promise<void>(ok => server!.listen(0, '127.0.0.1', ok))
  const port = (server.address() as {port:number}).port
  site = `https://${host}:${port}`
  review = site + '/review/'
  // Only this temporary test profile should use fake credential stores.
  writeFileSync(wrapper, `#!/bin/sh
for arg do
  case "$arg" in --use-mock-keychain|--password-store=basic) exit 2 ;; esac
done
exec ${JSON.stringify(binary)} --headless=new --ignore-certificate-errors --use-mock-keychain --password-store=basic ` +
    `"--host-resolver-rules=MAP ${host}:443 127.0.0.1:${port}, MAP www.douyin.com:443 127.0.0.1:${port}, MAP lf-douyin-pc-web.douyinstatic.com:443 127.0.0.1:${port}, MAP ${host} 127.0.0.1, MAP media.example.test 127.0.0.1, MAP api.bilibili.com 127.0.0.1" ` +
    `--remote-debugging-port=0 "$@"\n`, {mode: 0o700})
  writeFileSync(join(root, 'yt-dlp'), ytdlp, {mode: 0o700})
  // Brokers started from this process by probe and login use the same Chrome.
  process.env = {...env, PATH: root + ':' + env.PATH, CONTENT_RSI_V4_REVIEW_CHROME: wrapper, CONTENT_RSI_V4_REVIEW_LINGER_MS: '1500'}
})

after(async () => {
  process.env = env
  for (const client of clients) client.close()
  observer?.close()
  server?.close()
  if (process.platform!=='win32') {
    for (let i = 0; i < 60 && existsSync(socket); i++) await sleep(100)
    rmSync(dirname(socket), {recursive: true, force: true})
  }
  rmSync(root, {recursive: true, force: true})
})

// A bare CDP socket on the debugging port the wrapper opens, for looking inside the broker's Chrome.
async function attach(url:string) {
  const ws = new WebSocket(url), waiting = new Map<number, {ok:(v:any)=>void, fail:(e:Error)=>void}>()
  let next = 1
  await new Promise<void>((ok, fail) => {
    ws.addEventListener('open', () => ok(), {once: true})
    ws.addEventListener('error', () => fail(new Error('无法连接 Chrome')), {once: true})
  })
  ws.addEventListener('message', ({data}) => {
    const msg = JSON.parse(String(data)), p = waiting.get(msg.id)
    waiting.delete(msg.id)
    if (msg.error) p?.fail(new Error(msg.error.message))
    else p?.ok(msg.result)
  })
  ws.addEventListener('close', () => { for (const p of waiting.values()) p.fail(new Error('Chrome 已关闭')) }, {once: true})
  return {
    get open() { return ws.readyState === WebSocket.OPEN },
    send: (method:string, params:object = {}, sessionId?:string) => new Promise<any>((ok, fail) => {
      if (ws.readyState !== WebSocket.OPEN) return fail(new Error('Chrome 已关闭'))
      waiting.set(next, {ok, fail})
      ws.send(JSON.stringify({id: next++, method, params, sessionId}))
    }),
    close: () => ws.close(),
  }
}
// The broker's current Chrome, found by the port file it writes into the profile.
async function observe() {
  for (let i = 0; i < 100; i++) {
    try {
      const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n')
      const url = 'ws://127.0.0.1:' + port + path
      if (observer?.open && observed === url) return observer
      observer?.close()
      observer = await attach(url)
      observed = url
      return observer
    } catch { await sleep(100) }
  }
  throw new Error('工坊浏览器没有启动')
}

// One connection that stays open over several looks, so the test can look inside its window
// between them. The command itself connects anew for every call.
type Look = {start?:number, seconds?:number, at?:number, count?:number, interval?:number}
function viewer(url = review) {
  const record = join(root, randomUUID() + '.jsonl')
  let client:Promise<BrokerClient>|undefined
  const tool = async (name:'watch'|'frame', args:Look = {}) => {
    try {
      const c = await (client ??= ensureBroker(socket, profile))
      if (!clients.includes(c)) clients.push(c)
      const seen = await (name === 'watch' ? watch : frame)(c, {url, record}, args)
      return {error: false, text: [seen.text, ...seen.frames.map(label)].join('\n'), images: seen.frames.map(f => f.data)}
    } catch (e) { return {error: true, text: (e as Error).message, images: []} }
  }
  return {record, tool, close: async () => (await client)?.close()}
}
// The command as a session runs it: its own process, in the session's working directory.
function command(args:string[], extra:Record<string, string> = {}) {
  const cwd = mkdtempSync(join(root, 'work-')), record = join(cwd, 'record.jsonl')
  mkdirSync(join(cwd, '.tmp'))
  return new Promise<{cwd:string, record:string, code:number, stdout:string, stderr:string}>(ok => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../review/view.ts'), ...args], {cwd, env: {
      PATH: env.PATH ?? '', HOME: root, TMPDIR: root, CONTENT_RSI_V4_REVIEW_CHROME: wrapper, CONTENT_RSI_V4_REVIEW_PROFILE: profile,
      CONTENT_RSI_V4_REVIEW_URL: review, CONTENT_RSI_V4_REVIEW_SOCKET: socket,
      CONTENT_RSI_V4_REVIEW_RECORD: record, CONTENT_RSI_V4_REVIEW_LINGER_MS: '1500', ...extra,
    }}, (e, stdout, stderr) => ok({cwd, record, code: e ? Number(e.code) : 0, stdout, stderr}))
  })
}
async function windows() {
  const observer = await observe()
  const {targetInfos} = await observer.send('Target.getTargets')
  const pages = targetInfos.filter((t:any) => t.type === 'page' && t.url.startsWith('https://' + host) && !t.url.includes('/mine/'))
  // A target that is closing can still be listed. Skip it once its window is gone.
  const found = await Promise.all(pages.map(async (t:any) => {
    const window = await observer.send('Browser.getWindowForTarget', {targetId: t.targetId}).catch(() => null)
    return window ? [{...t, windowId: window.windowId}] : []
  }))
  return found.flat()
}
// Windows close with their connection, shortly after the call that used them returns.
async function settle(count:number) {
  for (let i = 0; i < 50 && (await windows()).length !== count; i++) await sleep(100)
  return (await windows()).length
}
// Read the native media state from an isolated world, where the page cannot patch prototypes.
async function inspect(targetId:string) {
  const observer = await observe()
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
      userAgent: await read('navigator.userAgent'),
      webdriver: await read('navigator.webdriver'),
      heard: await read('window.heard'),
      reported: await read('window.reported'),
      visibility: await read('document.visibilityState'),
      navigation: await read('performance.getEntriesByType("navigation")[0]?.type'),
      saved: await read('localStorage.getItem("player-volume")', executionContextId),
      seen: await read('localStorage.getItem("player-volume")'),
      href: await read('location.pathname'),
    }
  } finally { await observer.send('Target.detachFromTarget', {sessionId}) }
}
const jpeg = (data:string) => Buffer.from(data, 'base64').subarray(0, 2).toString('hex') === 'ffd8'

test('parallel productions share the headless workshop Chrome, each in its own window with independent playback', {skip}, async () => {
  const a = viewer(), b = viewer(review + '?muted')
  assert.ok(!existsSync(socket), '调用观看工具之前不启动浏览器')
  // No open call: the first look at the review starts Chrome and opens the window. Every look introduces it.
  const opened = await Promise.all([a.tool('frame'), b.tool('frame')])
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
  assert.notEqual(open[0].windowId, open[1].windowId, '每个连接独立开窗')
  const observer = await observe()
  const {targetId: user} = await observer.send('Target.createTarget', {url: review.replace('/review/', '/mine/'), newWindow: true})
  const {sessionId: userSession} = await observer.send('Target.attachToTarget', {targetId: user, flatten: true})
  const inUser = async (expression:string) => (await observer.send('Runtime.evaluate', {expression, returnByValue: true}, userSession)).result.value
  for (let i = 0; i < 50 && await inUser('typeof speak') !== 'function'; i++) await sleep(100)

  // Both play at once while the site pauses itself, and another window on the site broadcasts.
  const watching = Promise.all([
    a.tool('watch', {start: 0, seconds: 3}),
    b.tool('watch', {start: 6.5, seconds: 3}),
  ])
  await sleep(1200)
  await inUser('speak()')
  const [first, second] = await watching
  assert.ok(!first.error && !second.error, first.text + second.text)
  assert.match(first.text, /已看 00:00\.000–00:0[23]\.\d{3} \/ 00:12\.000/)
  assert.match(second.text, /已看 00:06\.500–00:09\.\d{3} \/ 00:12\.000/)
  assert.match(first.text, /\[00:00\.000\] 第一句/)
  assert.match(second.text, /\[00:06\.000\] 第二句/)
  assert.doesNotMatch(first.text, /第二句/)
  assert.equal(first.images.length, 12)
  assert.equal(second.images.length, 12)
  assert.ok([...first.images, ...second.images].every(jpeg))
  assert.ok(new Set(first.images).size > 6, '同一段内的画面应随播放变化')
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
    assert.equal(state.heard, 0, '测评窗口收不到其他窗口的消息')
    assert.equal(state.seen, '0', '页面内的存储照常可用')
    assert.equal(state.saved, '0', '站点存储保存在工坊资料，网站的登录续期得以保留')
    assert.equal(state.reported, 0, '播放上报由窗口自行应答，不发往网站')
    assert.doesNotMatch(state.userAgent, /Headless/, '页面看到普通 Chrome')
    assert.equal(state.webdriver, false)
  }
  assert.equal(await inUser('heard'), 0, '其他窗口没有被测评窗口打扰')
  await observer.send('Target.closeTarget', {targetId: user})

  const frame = await a.tool('frame', {at: 5})
  assert.ok(!frame.error, frame.text)
  assert.match(frame.text, /当前 00:05\.000 \/ 00:12\.000/)
  assert.equal(frame.images.length, 1)
  assert.ok(jpeg(frame.images[0]))

  // Playing past the end does not let the page move on to another work.
  const end = await b.tool('watch', {start: 10, seconds: 10})
  assert.match(end.text, /测评已播完/)
  const target = (await windows()).find(w => w.url.includes('/review/'))
  assert.equal((await inspect(target.targetId)).href, '/review/')

  // Closing one connection closes its window only. A window lost from outside ends its connection's looks.
  await b.close()
  assert.equal(await settle(1), 1, '观看连接断开后自动关闭其窗口')
  await observer.send('Target.closeTarget', {targetId: (await windows())[0].targetId})
  assert.equal(await settle(0), 0)
  assert.match((await a.tool('frame')).text, /测评窗口已关闭/)
  await a.close()
  // The record lists every frame that went back to the session.
  const lines = readFileSync(a.record, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => [l.tool, l.frames]),
    [['review_frame', 1], ['review_watch', 12], ['review_frame', 1]])
  const seen = viewed(a.record)!
  assert.equal(seen.frames, 14)
  assert.equal(seen.duration, 12)
  assert.ok(seen.played > 2 && seen.played <= 3.2, String(seen.played))
  assert.equal(viewed(b.record)!.frames, 1 + 12 + 12)
  for (let i = 0; i < 80 && existsSync(socket); i++) await sleep(100)
  assert.ok(!existsSync(socket), '空闲后代理退出')
  assert.ok(!existsSync(join(profile, 'SingletonLock')), 'Chrome 随代理正常关闭，释放资料目录')
})

// Headless stacks every window on one small virtual screen. Covered windows must stay
// visible, or Chrome holds back their video and the review never gets past its title.
test('four productions at once each keep a visible window and their video loads', {skip}, async t => {
  const views = Array.from({length: 4}, () => viewer())
  t.after(() => { for (const v of views) void v.close() })
  for (const v of views) {
    const r = await v.tool('watch', {start: 0, seconds: 1})
    assert.ok(!r.error, r.text)
    assert.equal(r.images.length, 12)
  }
  const open = await windows()
  assert.equal(open.length, 4)
  for (const w of open) assert.equal((await inspect(w.targetId)).visibility, 'visible', '叠放的窗口仍可见')
})

test('a review that reloads itself right after opening is still watched and probed', {skip}, async t => {
  const url = site + '/reload/'
  const v = viewer(url)
  t.after(() => v.close())
  const r = await v.tool('watch', {start: 0, seconds: 3})
  assert.ok(!r.error, r.text)
  assert.match(r.text, /已看 00:00\.000–00:0[23]\.\d{3}/)
  assert.equal(r.images.length, 12)
  const [w] = (await windows()).filter(w => w.url.includes('/reload/'))
  assert.equal((await inspect(w.targetId)).navigation, 'reload', '页面在观看途中自行刷新过')
  const seen = await probeReview(url, {profile})
  assert.equal(seen.frames, 4)
})

test('the viewer command prints what it saw and leaves labelled pictures in .tmp', {skip}, async () => {
  const [segment, still] = await Promise.all([command(['watch', '1.125', '2']), command(['frame', '5', '2', '0.5'])])
  for (const [seen, count, tool] of [[segment, 12, 'review_watch'], [still, 2, 'review_frame']] as const) {
    assert.equal(seen.code, 0, seen.stderr)
    assert.match(seen.stdout, /标题：测试测评\n时长：00:12\.000/)
    const files = [...seen.stdout.matchAll(/^画面 00:\d\d\.\d{3}\n(\.tmp\/frames-\w+\/\d+\.jpg)$/gm)].map(m => m[1])
    assert.equal(files.length, count, seen.stdout)
    for (const file of files) assert.ok(jpeg(readFileSync(join(seen.cwd, file)).toString('base64')))
    assert.deepEqual(readFileSync(seen.record, 'utf8').trim().split('\n').map(l => JSON.parse(l)).map(l => [l.tool, l.frames]), [[tool, count]])
  }
  assert.match(segment.stdout, /已看 00:01\.125–00:0[23]\.\d{3} \/ 00:12\.000/)
  assert.match(still.stdout, /画面 00:05\.000\n.*\n画面 00:05\.500/)
  assert.equal(await settle(0), 0, '命令结束即关闭窗口')
  assert.match((await command(['open'])).stderr, /观看工具出错：用法：watch .* 或 frame/)
})

test('a look plays at normal speed whatever the site remembers, and pauses afterwards', {skip}, async t => {
  const v = viewer(review + '?fast')
  t.after(() => v.close())
  const segment = await v.tool('watch', {start: 1.125, seconds: 1})
  assert.ok(!segment.error, segment.text)
  assert.match(segment.text, /已看 00:01\.125–/)
  assert.equal(segment.text.match(/画面 00:\d\d\.\d{3}/g)?.length, 12)
  const state = await inspect((await windows())[0].targetId)
  assert.equal(state.playbackRate, 1)
  assert.equal(state.paused, true)
})

test('frames come from a paused video on its own timeline and stop at the end', {skip}, async t => {
  const v = viewer()
  t.after(() => v.close())
  const times = (s:string) => [...s.matchAll(/画面 (\d+:\d\d\.\d{3})/g)].map(m => m[1])
  const burst = await v.tool('frame', {at: 1.125, count: 8, interval: 0.1})
  assert.ok(!burst.error, burst.text)
  assert.deepEqual(times(burst.text), Array.from({length: 8}, (_, i) => '00:01.' + (125 + i * 100)))
  assert.equal(burst.images.length, 8)
  assert.ok(burst.images.every(jpeg))
  assert.equal(new Set(burst.images).size, 8, '测试视频为每秒十帧，间隔 100 毫秒应取得不同画面')
  assert.equal((await inspect((await windows())[0].targetId)).paused, true)
  const next = await v.tool('frame', {at: 1.825, count: 2, interval: 0.025})
  assert.deepEqual(times(next.text), ['00:01.825', '00:01.850'])
  const tail = await v.tool('frame', {at: 11.875, count: 8})
  assert.deepEqual(times(tail.text), ['00:11.875', '00:11.975'])
  assert.equal(tail.images.length, 2)
  assert.match(tail.text, /片尾/)
  assert.deepEqual(times((await v.tool('frame')).text), ['00:00.000'], '省略起始秒时从头开始')
  for (const args of [{count: 0}, {count: 1.5}, {count: 17}, {interval: 0}])
    assert.ok((await v.tool('frame', args)).error)
})

// Before any model is called, make plays a few seconds and looks at frames across the review.
test('a probe plays the review and checks its pictures, and stops on a black or missing video', {skip}, async () => {
  const seen = await probeReview(review, {profile})
  assert.equal(seen.title, '测试测评')
  assert.equal(seen.duration, 12)
  assert.equal(seen.frames, 4)
  assert.equal(seen.login, undefined, '只有 B 站核对登录')
  await assert.rejects(probeReview(site + '/black/', {profile}), /画面全黑或没有内容/)
  assert.equal((await probeReview(site + '/splash/', {profile})).duration, 12, '开屏动画不算测评')
  assert.equal(await settle(0), 0, '试看结束即关闭窗口')
  const chrome = await Chrome.launch(join(root, 'bare-profile'), {headless: true})
  try {
    const view = await ReviewWindow.open(chrome, site + '/other/')
    await assert.rejects(view.ready(2000), /没有出现可播放的视频：其他作品/)
  } finally { await chrome.close() }
})

test('probe inspects screenshots when cross-origin video cannot be read via canvas', {skip}, async () => {
  const [good, black] = await Promise.allSettled([
    probeReview(site + '/cross-video/', {profile}),
    probeReview(site + '/cross-black/', {profile}),
  ])
  assert.equal(good.status, 'fulfilled')
  assert.equal(good.value.frames, 4)
  assert.equal(black.status, 'rejected')
  assert.match(black.reason.message, /画面全黑或没有内容/)
})

// The probe command plays the whole review. Everything runs at once, so it takes one length of the clip.
test('a full playback passes only when the video really plays from start to end, once around a loop', {skip}, async () => {
  const games = join(root, 'games')
  mkdirSync(games)
  // The command as the user runs it, on a link without a port as the CLI requires.
  const cli = (path:string) => new Promise<{code:number, stdout:string, stderr:string}>(ok => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../cli.ts'), 'probe', 'https://' + host + path], {cwd: root, env: {
      PATH: root, HOME: root, TMPDIR: root, CONTENT_RSI_V4_GAMES_DIR: games, CONTENT_RSI_V4_REVIEW_CHROME: wrapper,
      CONTENT_RSI_V4_REVIEW_PROFILE: profile, CONTENT_RSI_V4_REVIEW_LINGER_MS: '1500',
    }}, (e, stdout, stderr) => ok({code: e ? Number(e.code) : 0, stdout, stderr}))
  })
  const play = (path:string) => playReview(site + path, {profile})
  const started = Date.now()
  const passing = Promise.all([play('/review/'), play('/whole/loop/'), play('/whole/rewind/'), play('/cross-video/')]
    .map(p => p.then(seen => ({seen, took: Date.now() - started}))))
  const [passed, good, bad] = await Promise.all([passing, cli('/whole/loop/'), cli('/whole/skip/'),
    assert.rejects(play('/whole/finish/'), /没有连续播放：在 0:0[23] 之后跳过了内容或快放/),
    assert.rejects(play('/whole/speed/'), /没有连续播放：.*跳过了内容或快放/),
    assert.rejects(play('/whole/back/'), /没有连续播放：播放到 0:0[34] 时跳回 0:00/),
    assert.rejects(play('/whole/short/'), /没有播完：全长 0:24，在 0:1[12] 提前结束/),
    assert.rejects(play('/black/'), /画面全黑或没有内容/),
  ])
  for (const {seen, took} of passed) {
    assert.equal(seen.duration, 12)
    assert.equal(seen.frames, 8)
    assert.ok(took > 11000, '实际播放了整段：' + took)
  }
  assert.equal(good.code, 0, good.stderr)
  assert.deepEqual(JSON.parse(good.stdout), {playable: true, title: '短视频', duration: 12, frames: 8})
  assert.equal(bad.code, 1)
  const failed = JSON.parse(bad.stdout)
  assert.equal(failed.playable, false)
  assert.match(failed.problem, /跳过了内容或快放/)
  assert.deepEqual(readdirSync(games), [], '不建档')
  assert.equal(await settle(0), 0, '播完即关闭窗口')
})

test('Douyin refreshes a blank player once, accepts playback behind login and stops on explicit blocks', {skip}, async () => {
  const store = openMaterials(join(root, 'blank')), signal = new AbortController().signal
  const [good, ...blocked] = await Promise.all([21,22,23,24].map(n =>
    obtain(store, 'https://www.douyin.com/video/70000000000000000' + n, signal, profile)))
  assert.deepEqual([blankLoads,good.state,good.tries.length], [2,'ready',1])
  assert.deepEqual(blocked.map(m => m.problem), ['网页提示：需要安全验证','网页提示：请登录后观看','网页提示：该视频为私密视频'])
  for (const m of blocked) assert.deepEqual([m.state,m.nextAt,m.tries.length], ['failed',undefined,1])
})

// The material library never asks the page to seek, so a video that only fails to seek still comes in whole.
test('the material library keeps a whole video as dated pictures and only what passed its checks', {skip}, async t => {
  const store = openMaterials(join(root, 'materials')), log:string[] = []
  const put = (input:string) => { store.save({id: idOf(input), input, addedAt: '2026-12-28T00:00:00Z', state: 'waiting', tries: [], left: 2}); return idOf(input) }
  const read = (id:string) => store.list().find(m => m.id === id)!
  const douyin = 'https://www.douyin.com/video/700000000000000000'
  const good = [put(douyin + '1'), put(site + '/review/'), put(site + '/whole/loop/'), put(site + '/cross-video/')]
  const saved = put(site + '/save/')
  const moved = put(douyin + '3'), absent = put(douyin + '4'), skipping = put(site + '/whole/skip/'), black = put(site + '/black/')
  assert.equal(good[0], 'douyin-7000000000000000001')
  // Failed ones are due again in five minutes. Stop once every one has its first result.
  const stop = new AbortController()
  t.after(() => stop.abort())
  const [, quick] = await Promise.all([
    work(store, 12, stop.signal, line => { log.push(line); if (log.filter(l => !l.startsWith('开始')).length === 9) stop.abort() }, {profile}),
    probeReview(douyin + '1', {profile}).then(() => '', e => e.message),
  ])
  assert.match(quick, /视频定位超时/, '同一条视频在现有的开工检查里会失败')
  for (const id of good) {
    const m = read(id), names = readdirSync(join(store.of(id), 'frames')).sort()
    assert.equal(m.state, 'ready', m.problem)
    assert.equal(m.duration, 12)
    assert.equal(names.length, m.check!.frames)
    assert.ok(names.length > 35, '每秒约五张：' + names.length)
    assert.match(names[0], /^0000\d{4}\.jpg$/)
    assert.ok(m.check!.last > 10.5 && m.check!.gap < 2, JSON.stringify(m.check))
  }
  assert.equal(read(good[0]).title, '跳不动的短视频')
  // A site yt-dlp can read gives the video file itself, and the pictures come from that.
  assert.deepEqual([read(saved).state, read(saved).title, read(saved).check!.frames], ['ready', '下载的测评', 60])
  assert.deepEqual([read(saved).author, read(saved).description], ['某 UP 主', '第一行\n第二行'], '下载的也带简介')
  assert.equal(statSync(store.video(saved)!).size, statSync(join(import.meta.dirname, 'fixtures/review.mp4')).size)
  assert.equal(store.video(good[1]), undefined, '下载不了的改为顺播，没有原片')
  assert.equal(existsSync(join(root, 'ytdlp-video.json')), false, '抖音不试下载')
  assert.deepEqual(read(good[1]).description, '一段用于验证的测评')
  for (const [id, problem] of [[moved, /不是这条视频/], [skipping, /跳过了内容或快放/], [black, /大半是黑屏/]] as const) {
    const m = read(id)
    assert.equal(m.state, 'waiting')
    assert.match(m.problem!, problem)
    assert.equal(m.left, 1)
    // Counted from its own failure, which can come long before the last video is done.
    assert.ok(Math.abs(m.nextAt! - Date.parse(m.tries[0].at) - m.tries[0].seconds * 1000 - 5 * 60000) < 2000)
    assert.equal(existsSync(join(store.of(id), 'frames')), false, '没通过的不留画面')
  }
  assert.equal(read(absent).state, 'failed', '网页说不存在的不再重试')
  assert.equal(read(absent).problem, '网页提示：你要观看的视频不存在')
  assert.ok(existsSync(join(store.of(skipping), 'failure.jpg')), '留下失败时的页面')
  assert.equal(readdirSync(store.of(skipping)).some(name => name.startsWith('.work-')), false)
  // The last automatic try is used up.
  store.save({...read(skipping), left: 0})
  for (const id of [moved, black]) store.save({...read(id), state: 'failed'})
  await work(store, 4, new AbortController().signal, () => {}, {profile, now: true})
  assert.equal(read(skipping).state, 'failed')
  assert.equal(read(skipping).tries.length, 2)
  assert.match(readFileSync(store.page, 'utf8'), /可用 5，准备中 0，拿不到 4/)
})

// Quality is taken where it is offered and never costs a video that would otherwise come in.
test('Douyin materials take the best level offered and step down when it will not do', {skip}, async () => {
  const clip = join(import.meta.dirname, 'fixtures/review.mp4')
  for (const [name, size, more] of [['360', '640:360', ''], ['same', '640:360', ''], ['720', '1280:720', ''], ['1080', '1920:1080', ''], ['dark', '1920:1080', ',geq=lum=0:cb=128:cr=128']])
    execFileSync('ffmpeg', ['-v', 'error', '-t', '5', '-i', clip, '-vf', 'scale=' + size + more, '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', join(root, 'size-' + name + '.mp4')])
  for (const [name, size, length] of [['start', '640:360', '2'], ['rest-360', '640:360', '3'], ['rest-720', '1280:720', '3']])
    execFileSync('ffmpeg', ['-v', 'error', '-t', length, '-i', clip, '-vf', 'scale=' + size, '-an', '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast',
      '-pix_fmt', 'yuv420p', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', join(root, 'size-' + name + '.mp4')])
  for (const name of readdirSync(root).filter(n => n.startsWith('size-'))) sized.set(name.slice(5), readFileSync(join(root, name)))
  const store = openMaterials(join(root, 'levels')), url = (n:number) => 'https://www.douyin.com/video/70000000000000000' + String(n).padStart(2, '0')
  const log:string[] = [], ids = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(n => {
    const id = idOf(url(n))
    store.save({id, input: url(n), addedAt: '2026-12-28T00:00:00Z', state: 'waiting', tries: [], left: 2})
    return id
  })
  await work(store, 10, new AbortController().signal, line => log.push(line), {profile})
  const got = ids.map(id => { const m = store.get(id)!; return [m.state, m.size, m.login, m.tries.length, m.tries[0].lowered?.map(l => l.replace(/：.*/, ''))] })
  assert.deepEqual(got, [
    ['ready', '1280×720', '高清 1080P', 1, undefined],
    ['ready', '1280×720', undefined, 1, ['高清 1080P']],
    ['ready', '1280×720', undefined, 1, ['高清 1080P']],
    ['ready', '640×360', undefined, 1, ['高清 1080P', '高清 720P']],
    ['ready', '1920×1080', undefined, 1, undefined],
    ['ready', '1280×720', undefined, 1, undefined],
    ['ready', '640×360', undefined, 1, undefined],
    ['ready', '1280×720', undefined, 1, undefined],
    ['ready', '1280×720', undefined, 1, undefined],
    ['ready', '1280×720', undefined, 1, undefined],
  ])
  assert.deepEqual(ids.map(id => store.get(id)!.level), ['高清 720P', '高清 720P', '高清 720P', undefined, undefined, '高清 720P', '高清 720P', '高清 720P', '高清 720P', '高清 720P'])
  for (const id of ids) assert.ok(store.get(id)!.check!.gap < 1, '播放器自己往前跳的不算：' + JSON.stringify(store.get(id)!.check))
  assert.match(store.get(ids[2])!.tries[0].lowered![0], /大半是黑屏/)
  assert.deepEqual(picked.sort(), ['高清 1080P', '高清 1080P', '高清 1080P', '高清 1080P', '高清 720P', '高清 720P', '高清 720P', '高清 720P', '高清 720P', '高清 720P', '高清 720P', '高清 720P', '分段 720P'].sort(), '不点要登录的，也不往低了选')
  assert.ok(log.some(l => /1280×720，登录后可取高清 1080P/.test(l)), log.join())
  assert.equal(await settle(0), 0, '降级时用过的窗口都关掉')
})

// The dispatcher's way round a review that will not play. Only the broker ever holds the cookies.
test('download saves the review with the workshop browser\'s own cookies and leaves none behind', {skip}, async () => {
  const games = join(root, 'download-games')
  mkdirSync(games)
  const cli = (path:string) => new Promise<{code:number, stdout:string, stderr:string}>(ok => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../cli.ts'), 'download', 'https://' + host + path], {cwd: root, env: {
      PATH: root, HOME: root, TMPDIR: root, CONTENT_RSI_V4_GAMES_DIR: games, CONTENT_RSI_V4_REVIEW_CHROME: wrapper,
      CONTENT_RSI_V4_REVIEW_PROFILE: profile, CONTENT_RSI_V4_REVIEW_LINGER_MS: '1500',
    }}, (e, stdout, stderr) => ok({code: e ? Number(e.code) : 0, stdout, stderr}))
  })
  const called = (kind:string) => JSON.parse(readFileSync(join(root, 'ytdlp-' + kind + '.json'), 'utf8'))
  const controller = new AbortController()
  const stalled = assert.rejects(downloadReview(site + '/stall/', {profile, signal: controller.signal}), /观看代理连接已断开/)
  const [saved, refused] = await Promise.all([cli('/save/'), cli('/refuse/')])
  assert.equal(saved.code, 0, saved.stderr)
  const file = join(root, 'downloads/Site-1.mp4')
  assert.deepEqual(JSON.parse(saved.stdout), {downloaded: true, file, title: '下载的测评', duration: 12, author: '某 UP 主', description: '第一行\n第二行'})
  assert.deepEqual(readFileSync(file), readFileSync(join(import.meta.dirname, 'fixtures/review.mp4')))
  const {args, jar, mode, cookies} = called('save')
  assert.deepEqual(args.slice(-2), ['--', 'https://' + host + '/save/'])
  assert.equal(mode, 0o600)
  assert.ok(cookies.includes(`#HttpOnly_${host}\tFALSE\t/\tTRUE\t0\tsid\tguest\n`), cookies)
  assert.doesNotMatch(saved.stdout + saved.stderr, /guest/)
  assert.equal(refused.code, 1)
  assert.deepEqual(JSON.parse(refused.stdout), {downloaded: false, problem: 'yt-dlp 退出 1 ERROR: [Site] 1: Sign in to confirm'})
  assert.deepEqual(readdirSync(games), [], '不建档')

  // A caller that goes away ends the download, its window and its cookie file.
  for (let i = 0; i < 100 && !existsSync(join(root, 'ytdlp-stall.json')); i++) await sleep(100)
  const held = called('stall').jar
  assert.ok(existsSync(held))
  controller.abort()
  await stalled
  for (let i = 0; i < 50 && existsSync(held); i++) await sleep(100)
  for (const used of [jar, called('refuse').jar, held]) assert.ok(!existsSync(dirname(used)), used)
  assert.equal(await settle(0), 0)

  const path = process.env.PATH
  process.env.PATH = join(root, 'nothing')
  try { await assert.rejects(download(review, [], join(root, 'downloads'), new AbortController().signal), /没有找到 yt-dlp/) }
  finally { process.env.PATH = path }
})

test('cancelling a stalled probe promptly closes just that window', {skip}, async t => {
  const watcher = viewer()
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    await watcher.close()
  })
  assert.equal((await watcher.tool('frame')).images.length, 1)
  const waiting = probeReview(site + '/other/', {profile, signal: controller.signal})
  const closed = assert.rejects(waiting, /观看代理连接已断开|已取消|abort/i)
  assert.equal(await settle(2), 2)
  controller.abort()
  assert.equal(await settle(1), 1)
  await closed
  assert.equal((await watcher.tool('frame', {at: 1})).images.length, 1)
})

// login is the only manual step. It needs the profile to itself, so a broker in use refuses
// and an idle one steps aside. The login then serves headless productions.
test('login takes over the workshop profile only when no production is watching and keeps the login', {skip}, async () => {
  const signal = new AbortController().signal, logs:string[] = []
  const v = viewer()
  assert.ok(!(await v.tool('frame')).error)
  await assert.rejects(login(site + '/mine/', signal, () => {}, profile), /有 1 个制作会话正在使用工坊浏览器/)
  await v.close()
  await sleep(200)
  const done = login(site + '/mine/', signal, s => logs.push(s), profile)
  for (let i = 0; i < 100 && !logs.some(l => /请在打开的工坊浏览器窗口中登录/.test(l)); i++) await sleep(100)
  assert.ok(logs.includes('已关闭空闲的工坊浏览器'), logs.join('\n'))
  const expires = Date.now() / 1000 + 86400
  await (await observe()).send('Storage.setCookies', {cookies: ['SESSDATA', 'DedeUserID'].map(name =>
    ({name, value: 'fixture', domain: '.bilibili.com', path: '/', secure: true, expires}))})
  assert.deepEqual(await done, {profile, bilibili: true})
  assert.ok(logs.includes('B 站登录成功'))
  assert.ok(!existsSync(join(profile, 'SingletonLock')))

  // The cookies are in the profile for the next headless Chrome. One Chrome per profile at a time.
  const chrome = await Chrome.launch(profile, {headless: true})
  const {cookies} = await chrome.send('Storage.getCookies')
  assert.deepEqual(cookies.filter((c:any) => c.domain === '.bilibili.com').map((c:any) => c.name).sort(), ['DedeUserID', 'SESSDATA'])
  await assert.rejects(Chrome.launch(profile, {headless: true}), /资料目录正被另一个 Chrome 使用/)
  await chrome.close()

  // Already logged in: the window stays until the person closes it.
  logs.length = 0
  const again = login(site + '/mine/', signal, s => logs.push(s), profile)
  for (let i = 0; i < 100 && !logs.length; i++) await sleep(100)
  assert.match(logs[0], /B 站已登录/)
  const observer = await observe()
  for (const t of (await observer.send('Target.getTargets')).targetInfos)
    if (t.type === 'page') await observer.send('Target.closeTarget', {targetId: t.targetId})
  assert.deepEqual(await again, {profile, bilibili: true})
})

test('reviewBrowserEnv strips proxy variables while keeping standard environment', () => {
  const env = reviewBrowserEnv({
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    HTTP_PROXY: 'http://127.0.0.1:18081',
    HTTPS_PROXY: 'http://127.0.0.1:18081',
    http_proxy: 'http://127.0.0.1:18081',
    https_proxy: 'http://127.0.0.1:18081',
    ALL_PROXY: 'socks5://127.0.0.1:18081',
    NO_PROXY: 'localhost,127.0.0.1',
  })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/tmp/home')
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1')
  assert.equal(env.HTTP_PROXY, undefined)
  assert.equal(env.HTTPS_PROXY, undefined)
  assert.equal(env.http_proxy, undefined)
  assert.equal(env.https_proxy, undefined)
  assert.equal(env.ALL_PROXY, undefined)
})

test('a missing Chrome is reported to the session and recorded', {skip}, async () => {
  const other = join(root, 'other-profile')
  const v = await command(['watch'], {CONTENT_RSI_V4_REVIEW_CHROME: join(root, 'no-chrome'), CONTENT_RSI_V4_REVIEW_LINGER_MS: '0',
    CONTENT_RSI_V4_REVIEW_PROFILE: other, CONTENT_RSI_V4_REVIEW_SOCKET: reviewSocket(other)})
  assert.equal(v.code, 1)
  assert.match(v.stderr, /观看工具出错：未找到 Google Chrome.*CONTENT_RSI_V4_REVIEW_CHROME/)
  // No frame reached the session, and the record says why.
  const seen = viewed(v.record)!
  assert.equal(seen.calls, 1)
  assert.equal(seen.frames, 0)
  assert.match(seen.error!, /未找到 Google Chrome/)
  for (let i = 0; i < 40 && existsSync(reviewSocket(other)); i++) await sleep(100)
  rmSync(dirname(reviewSocket(other)), {recursive: true, force: true})
})
