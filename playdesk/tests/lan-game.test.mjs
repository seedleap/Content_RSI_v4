import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer } from 'node:net'
import { setImmediate as tick } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { entry } from '../desk.mjs'
import { lanInterface } from '../network.mjs'
import { start } from '../server.mjs'

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'playdesk-game-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('public is a fallback and a linked directory cannot provide a game entry', t => {
  const dir = fixture(t)
  const game = join(dir, 'test')
  mkdirSync(game)
  writeFileSync(join(dir, 'index.html'), 'outside')
  symlinkSync(dir, join(game, 'public'))
  assert.equal(entry(game), null)
  rmSync(join(game, 'public'))
  mkdirSync(join(game, 'public'))
  writeFileSync(join(game, 'public/index.html'), 'game')
  assert.equal(entry(game), 'public')
  writeFileSync(join(game, 'index.html'), 'main')
  assert.equal(entry(game), '.')
})

const script = [
  "const fs = require('node:fs')",
  "fs.appendFileSync('started', process.pid+'\\n')",
  "const s = require('node:http').createServer((req, res) => res.end(fs.readFileSync('public/index.html')))",
  "s.on('upgrade', (req, socket) => {",
  "  const key = req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11'",
  "  const accept = require('node:crypto').createHash('sha1').update(key).digest('base64')",
  "  socket.on('error', () => {})",
  "  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\nSec-WebSocket-Accept: '+accept+'\\r\\n\\r\\n')",
  "  const payload = Buffer.from(String(process.pid) + req.url)",
  "  socket.write(Buffer.concat([Buffer.from([129, payload.length]), payload]))",
  "})",
  "s.listen(Number(process.env.PORT), '127.0.0.1')",
  "setTimeout(() => process.exit(), 18000)",
].join('\n')

test('two preview origins share one registered server, reject a stale pin and start on first connection', async t => {
  const base = fixture(t), data = join(base, 'data'), root = join(base, 'games')
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  const app = await start({
    root, data, lan: lanInterface(), models: [{ id: 'mock', provider: 'codex', levels: ['high'] }],
    capture: async () => null, status: {}, run: async j => {
      mkdirSync(join(j.cwd, 'public'))
      writeFileSync(join(j.cwd, 'public/index.html'), '<title>game</title>')
      writeFileSync(join(j.cwd, 'server.js'), script)
      return 'mock'
    },
  })
  const [id] = app.desk.batch({ token: randomUUID(), rows: [{ text: 'sample', model: 'mock', effort: 'high' }] })
  await tick()
  const cwd = join(root, id)
  assert.equal(app.desk.project(id).status, 'ready')
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server'] })
  t.after(async () => { await browser.close(); await app.close() })
  async function open(origin, path) {
    const res = await fetch(origin + path, { method: 'POST', headers: {
      'x-playdesk': '1', origin, 'content-type': 'application/json',
    }, body: JSON.stringify({ id, version: 1 }) })
    assert.equal(res.status, 200)
    const page = await browser.newPage()
    await page.goto((await res.json()).origin)
    assert.equal(await page.title(), 'game')
    return page
  }
  const a = await open(app.origin, '/api/' + id + '/play')
  const b = await open(app.lanUrl || app.origin, '/api/reviews/play')
  const ws = (page, path) => page.evaluate(path => new Promise(resolve => {
    const socket = new WebSocket('ws://' + location.host + path)
    socket.onmessage = event => { resolve(event.data); socket.close() }
    socket.onerror = () => resolve('unavailable')
    setTimeout(() => resolve('timeout'), 5000)
  }), path)
  const pin = sha256 => writeFileSync(join(data, 'lan-games.json'), JSON.stringify({ [cwd]: { port, sha256 } }))
  assert.equal(await ws(a, '/'), 'unavailable')
  pin('stale')
  assert.equal(await ws(b, '/ws'), 'unavailable')
  pin(createHash('sha256').update(script).digest('hex'))
  assert.equal(await ws(a, '/unrelated'), 'unavailable')
  const greetings = await Promise.all([ws(a, '/ws'), ws(b, '/')])
  const pid = readFileSync(join(cwd, 'started'), 'utf8').trim()
  assert.match(pid, /^\d+$/)
  try {
    assert.deepEqual(greetings, [pid + '/ws', pid + '/'])
    assert.equal(await ws(a, '/'), pid + '/')
  } finally { process.kill(Number(pid), 'SIGTERM') }
})

test('根目录入口及 server.mjs，首页跳转或不匹配时只接受本机精确的 index.html', async t => {
  const base = fixture(t), data = join(base, 'data'), root = join(base, 'games')
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  const module = "import { createRequire } from 'node:module'\nconst require = createRequire(import.meta.url)\n" +
    script.replace("res.end(fs.readFileSync('public/index.html'))", `{
      if (req.url === '/index.html') res.end(fs.readFileSync('served'))
      else if (fs.existsSync('redirect')) res.writeHead(302, {Location:'/wrong'}).end()
      else res.end('different')
    }`)
  const app = await start({
    root, data, models: [{ id: 'mock', provider: 'codex', levels: ['high'] }],
    capture: async () => null, status: {}, run: async ({cwd}) => {
      writeFileSync(join(cwd, 'index.html'), 'local')
      writeFileSync(join(cwd, 'served'), 'local')
      writeFileSync(join(cwd, 'redirect'), '')
      writeFileSync(join(cwd, 'server.mjs'), module)
      return 'mock'
    },
  })
  t.after(() => app.close())
  const [id] = app.desk.batch({ token: randomUUID(), rows: [{ text: 'mock', model: 'mock', effort: 'high' }] })
  await tick()
  const cwd = join(root, id)
  const url = async path => (await (await fetch(app.origin + path, {
    method: 'POST', headers: { 'x-playdesk': '1', origin: app.origin }, body: JSON.stringify({ id, version: 1 }),
  })).json()).origin
  const preview = await url('/api/' + id + '/play'), review = await url('/api/reviews/play')
  const ws = origin => new Promise(resolve => {
    const socket = connect(new URL(origin).port, '127.0.0.1')
    socket.setTimeout(5000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('close', () => resolve(false))
    socket.on('data', chunk => { resolve(chunk.toString().startsWith('HTTP/1.1 101')); socket.destroy() })
    socket.write('GET /ws HTTP/1.1\r\nHost: ' + new URL(origin).host + '\r\nOrigin: ' + origin +
      '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n')
  })
  const pin = (options = {}) => writeFileSync(join(data, 'lan-games.json'), JSON.stringify({
    [cwd]: { port, web: '.', script: 'server.mjs', sha256: createHash('sha256').update(module).digest('hex'), ...options },
  }))
  pin()
  assert.equal(await ws(preview), true)
  const pid = Number(readFileSync(join(cwd, 'started'), 'utf8').trim())
  assert.ok(Number.isInteger(pid) && pid > 1)
  t.after(() => process.kill(pid, 'SIGTERM'))
  rmSync(join(cwd, 'redirect'))
  assert.equal(await ws(review), true)
  for (const options of [{web: 'public'}, {web: '../' + id}, {script: '../server.mjs'}, {script: '--eval.js'}]) {
    pin(options)
    assert.equal(await ws(preview), false)
  }
  pin()
  writeFileSync(join(cwd, 'served'), 'local!')
  assert.equal(await ws(review), false)
})
