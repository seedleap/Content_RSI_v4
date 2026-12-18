// The blind player's phone through its real MCP server and a headless Chrome. A local page
// reports every touch event and visit back to the test server, so the test sees exactly what
// a game would receive: real touch events, two fingers on their own clocks, a kept or a
// cleared player. The session itself only ever gets screenshots.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { track } from '../blind/phone.ts'
import { notePlay, played } from '../blind/record.ts'

const binary = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(existsSync) ?? ''
const skip = (!existsSync(binary) || process.platform === 'win32') && '需要本机 Chrome'

const page = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<body style="margin:0;height:100vh;touch-action:none;background:#234">
<button id=b style="position:absolute;left:150px;top:400px;width:90px;height:60px;touch-action:manipulation">0</button>
<script>
let seq = 0
const send = (kind, extra) => fetch('/log', {method: 'POST', body: JSON.stringify({seq: seq++, kind, ...extra})})
const visits = (+localStorage.getItem('visits') || 0) + 1
localStorage.setItem('visits', visits)
send('load', {visits})
for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) document.addEventListener(type, e => send(type, {
  touches: [...e.touches].map(t => t.identifier).sort(), changed: [...e.changedTouches].map(t => [t.identifier, Math.round(t.clientX), Math.round(t.clientY)]),
}), {passive: true})
b.onclick = () => { b.textContent = +b.textContent + 1; send('click', {count: +b.textContent}) }
</script>`

function jpegSize(buf:Buffer) {
  assert.equal(buf.readUInt16BE(0), 0xffd8, '应为 JPEG')
  for (let i = 2; i < buf.length;) {
    if (buf[i] !== 0xff) { i++; continue }
    const marker = buf[i + 1], length = buf.readUInt16BE(i + 2)
    if (marker >= 0xc0 && marker <= 0xc3) return {width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5)}
    i += 2 + length
  }
  throw new Error('JPEG 缺少尺寸')
}

test('finger plans stay on the portrait screen and refuse what a finger cannot do', () => {
  assert.deepEqual(track({action: 'tap', x: 390, y: 844}, 0), {id: 1, start: 0, end: 80, move: 0, from: {id: 1, x: 389, y: 843}, to: {id: 1, x: 389, y: 843}})
  const drag = track({action: 'drag', x: 10, y: 10, to_x: 100, to_y: 20, ms: 2000, delay_ms: 300}, 1)
  assert.deepEqual([drag.start, drag.end, drag.move, drag.to.x], [300, 2300, 300, 100])
  assert.equal(track({action: 'hold', x: 1, y: 1, delay_ms: 500}, 0).start, 0, '第一根手指不延迟')
  for (const bad of [{action: 'pinch', x: 1, y: 1}, {action: 'tap', x: -1, y: 1}, {action: 'tap', x: 1, y: 900},
    {action: 'drag', x: 1, y: 1}, {action: 'hold', x: 1, y: 1, ms: 20000}, {action: 'drag', x: 1, y: 1, to_x: 2, to_y: 2, ms: 100, move_ms: 200}])
    assert.throws(() => track(bad as never, 0))
})

test('the blind player sees the phone screen and plays it with one or two real fingers', {skip, timeout: 120000}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'v4-blind-phone-')))
  const events:any[] = []
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/log') {
      let body = ''
      req.on('data', c => body += c).on('end', () => { events.push(JSON.parse(body)); res.end() })
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(page)
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  const url = 'http://127.0.0.1:' + (server.address() as {port:number}).port + '/'
  const record = join(root, 'play.jsonl'), session = randomUUID()
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../blind/mcp.ts')], {
    env: {PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', CONTENT_RSI_V4_BLIND_URL: url,
      CONTENT_RSI_V4_BLIND_RECORD: record, CONTENT_RSI_V4_BLIND_SESSION: session,
      ...(process.env.CONTENT_RSI_V4_BROWSER ? {CONTENT_RSI_V4_BROWSER: process.env.CONTENT_RSI_V4_BROWSER} : {})},
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const exited = new Promise(ok => child.once('exit', ok))
  t.after(async () => {
    child.kill()
    server.close()
    rmSync(root, {recursive: true, force: true})
  })
  const waiting = new Map<number, (msg:any) => void>()
  createInterface({input: child.stdout!}).on('line', line => {
    const msg = JSON.parse(line)
    waiting.get(msg.id)?.(msg)
  })
  let next = 1
  const rpc = (method:string, params:object = {}) => new Promise<any>(ok => {
    const id = next++
    waiting.set(id, ok)
    child.stdin!.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n')
  })
  const call = async (name:string, args:object = {}) => (await rpc('tools/call', {name, arguments: args})).result
  const images = (r:any) => r.content.filter((c:any) => c.type === 'image').map((c:any) => Buffer.from(c.data, 'base64'))
  const after = async (since:number, done:(list:any[]) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const list = events.filter(e => e.seq >= 0).slice(since).sort((a, b) => a.seq - b.seq)
      if (done(list)) return list
      await sleep(50)
    }
    throw new Error('页面没有报告预期的事件：' + JSON.stringify(events.slice(since)))
  }

  const init = await rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '1'}})
  assert.equal(init.result.protocolVersion, '2025-06-18')
  const {tools} = (await rpc('tools/list')).result
  assert.deepEqual(tools.map((x:any) => x.name), ['game_look', 'game_touch', 'game_reopen'])
  // The tools never reveal where the game is served from.
  assert.ok(!JSON.stringify(tools).includes('127.0.0.1'))

  // The first look opens the game: one portrait screenshot in the same pixels as the touches.
  const first = await call('game_look', {wait: 0.3})
  assert.equal(first.isError, undefined, JSON.stringify(first))
  assert.deepEqual(images(first).map(jpegSize), [{width: 390, height: 844}])
  assert.match(first.content[0].text, /画面 \+\d+\.\d 秒/)
  assert.ok(!JSON.stringify(first.content.filter((c:any) => c.type === 'text')).includes('127.0.0.1'))
  await after(0, list => list.some(e => e.kind === 'load' && e.visits === 1))

  // A tap on the button's centre is a real touch and a click.
  let mark = events.length
  const tap = await call('game_touch', {action: 'tap', x: 195, y: 430, wait: 0.2})
  assert.match(tap.content[0].text, /手指已松开/)
  assert.equal(images(tap).length, 1)
  let list = await after(mark, l => l.some(e => e.kind === 'click'))
  assert.deepEqual(list.filter(e => e.kind.startsWith('touch')).map(e => e.kind), ['touchstart', 'touchend'])
  assert.deepEqual(list.find(e => e.kind === 'touchstart').changed, [[1, 195, 430]])

  // A drag travels to its end point, stays there and lifts.
  mark = events.length
  await call('game_touch', {action: 'drag', x: 60, y: 700, to_x: 160, to_y: 650, ms: 500, move_ms: 200, wait: 0})
  list = await after(mark, l => l.some(e => e.kind === 'touchend'))
  const moves = list.filter(e => e.kind === 'touchmove')
  assert.ok(moves.length >= 2, '拖动应有多次移动')
  assert.deepEqual(moves.at(-1).changed, [[1, 160, 650]])
  assert.deepEqual(list.at(-1).changed, [[1, 160, 650]])

  // Hold-and-move with one finger, a second finger lands later and lifts first.
  mark = events.length
  const both = await call('game_touch', {action: 'drag', x: 60, y: 700, to_x: 100, to_y: 700, ms: 1200, move_ms: 200,
    second: {action: 'tap', x: 300, y: 600, delay_ms: 500, ms: 100}, wait: 0})
  assert.match(both.content[0].text, /两根手指已松开/)
  list = await after(mark, l => l.filter(e => e.kind === 'touchend').length === 2)
  const touches = list.filter(e => e.kind !== 'touchmove')
  assert.deepEqual(touches.map(e => [e.kind, e.touches, e.changed.map((c:number[]) => c[0])]), [
    ['touchstart', [1], [1]],
    ['touchstart', [1, 2], [2]],
    ['touchend', [1], [2]],
    ['touchend', [], [1]],
  ])
  assert.deepEqual(touches[1].changed, [[2, 300, 600]])
  assert.deepEqual(touches[3].changed, [[1, 100, 700]])

  // Reopening keeps the player's local data. A fresh player starts from nothing.
  mark = events.length
  await call('game_reopen', {wait: 0.2})
  await after(mark, l => l.some(e => e.kind === 'load' && e.visits === 2))
  mark = events.length
  const fresh = await call('game_reopen', {fresh: true, wait: 0.2})
  assert.match(fresh.content[0].text, /新玩家/)
  await after(mark, l => l.some(e => e.kind === 'load' && e.visits === 1))

  const burst = await call('game_look', {count: 3, interval: 0.1})
  assert.equal(images(burst).length, 3)
  assert.match(burst.content.map((c:any) => c.text ?? '').join(' '), /第 3 张/)

  // A gesture a finger cannot make is refused and recorded, and nothing touches the page.
  mark = events.length
  const bad = await call('game_touch', {action: 'drag', x: 10, y: 10})
  assert.equal(bad.isError, true)
  assert.match(bad.content[0].text, /试玩工具出错：.*终点/)
  await sleep(200)
  assert.equal(events.length, mark)

  // The record counts what reached this session: 1+1+1+1+1+1+3 frames and 4 fingers.
  notePlay(record, {session: randomUUID(), tool: 'game_touch', frames: 9, touches: 9})
  assert.deepEqual(played(record, session), {calls: 8, frames: 9, touches: 4, error: bad.content[0].text.replace('试玩工具出错：', '')})

  child.stdin!.end()
  await Promise.race([exited, sleep(8000).then(() => { throw new Error('试玩工具未随会话退出') })])
})

test('a phone without a configured game refuses every call and says why', async () => {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../blind/mcp.ts')], {
    env: {PATH: process.env.PATH ?? ''}, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const lines = createInterface({input: child.stdout!})
  const reply = new Promise<any>(ok => lines.once('line', line => ok(JSON.parse(line))))
  child.stdin!.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'game_look', arguments: {}}}) + '\n')
  const {result} = await reply
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /未配置本次游戏/)
  child.stdin!.end()
  await new Promise(ok => child.once('exit', ok))
})
