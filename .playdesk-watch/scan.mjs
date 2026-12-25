import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { setTimeout as pause } from 'node:timers/promises'
import { isIPv4 } from 'node:net'
const isPrivateAddress = (host) =>
  isIPv4(host) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)

const base = import.meta.dirname
const home = homedir(),
  root = join(home, 'Downloads/newgame'),
  desk = join(home, 'Playdesk')

export async function runScan({ useVite = true } = {}) {
  const config = join(base, 'window.json')
  if (!existsSync(config)) throw Error('请先按 playdesk/README.md 创建本机 .playdesk-watch/window.json')
  const { until, games } = JSON.parse(readFileSync(config, 'utf8'))
  if (!games || typeof games !== 'object' || Array.isArray(games))
    throw Error('window.json 缺少 games 登记表')
  const report = {
    at: new Date().toISOString(),
    started: [],
    online: [],
    skipped: [],
    issues: [],
    discovered: [],
  }
  function finish(status) {
    const row = JSON.stringify({ status, ...report })
    appendFileSync(join(base, 'checks.jsonl'), row + '\n', {
      mode: 0o600,
      flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    })
    console.log(row)
    process.exitCode = status === 'attention' ? 1 : 0
  }
  function check(value, message) {
    if (!value) throw Error(message)
  }
  const expired = () => !Number.isFinite(until) || Date.now() >= until
  function file(path) {
    const info = lstatSync(path)
    check(info.isFile() && info.nlink === 1 && realpathSync(path) === path, 'file-changed')
    return readFileSync(path)
  }
  function lsof(...args) {
    try {
      return execFileSync('/usr/sbin/lsof', args, {
        encoding: 'utf8',
        timeout: 4500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch (e) {
      if (e.status === 1 && !e.stdout) return ''
      throw e
    }
  }
  function listener(port) {
    const pids = [
      ...new Set(
        lsof('-nP', '-t', '-iTCP:' + port, '-sTCP:LISTEN')
          .split(/\s+/)
          .filter(Boolean),
      ),
    ]
    if (!pids.length) return null
    check(pids.length === 1 && /^\d+$/.test(pids[0]), 'port-conflict')
    const cwd = lsof('-a', '-p', pids[0], '-d', 'cwd', '-Fn')
      .split('\n')
      .find((x) => x.startsWith('n'))
      ?.slice(1)
    return { pid: pids[0], cwd }
  }
  async function get(url) {
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000) })
    check(r.status === 200, 'http-' + r.status)
    return r
  }
  async function checkDesk() {
    const url = 'http://127.0.0.1:4317'
    if (!listener(4317)) {
      check(!expired(), 'expired')
      execFileSync(process.execPath, [join(desk, 'launch.mjs'), '--no-open'], {
        cwd: desk,
        timeout: 112000,
        stdio: 'ignore',
      })
      report.started.push('Playdesk')
      for (let i = 0; i < 20; i++) {
        if ((await (await get(url + '/api/state')).json()).lanUrl) break
        await pause(300)
      }
    }
    check((await (await get(url + '/api/health')).json()).app === 'playdesk', 'wrong-app')
    const state = await (await get(url + '/api/state')).json()
    check(state.local && state.root === root, 'wrong-root')
    let host = '127.0.0.1'
    if (state.lanUrl && isPrivateAddress(new URL(state.lanUrl).hostname))
      host = new URL(state.lanUrl).hostname
    else report.issues.push('no-LAN')
    const origin = 'http://' + host + ':4317'
    for (const route of ['/api/health', '/reviews', '/trial/ui.js']) {
      try {
        const r = await get(origin + route)
        if (route === '/api/health') check((await r.json()).app === 'playdesk', 'wrong-app')
        else {
          const expected = route === '/reviews' ? 'text/html' : 'javascript'
          check(
            r.headers.get('content-type')?.includes(expected) && (await r.text()).length > 100,
            'bad-preview',
          )
        }
        report.online.push(route)
      } catch (e) {
        report.issues.push([route, e.cause?.code || e.message])
      }
    }
    return { host, projects: state.projects }
  }
  function websocket(origin, path) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, {
        agent: false,
        headers: {
          Origin: origin,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      })
      const timer = setTimeout(() => req.destroy(Error('ws-timeout')), 3500)
      req.on('upgrade', (res, s) => {
        clearTimeout(timer)
        s.destroy()
        resolve(res.statusCode)
      })
      req.on('response', (res) => {
        clearTimeout(timer)
        res.destroy()
        resolve(res.statusCode)
      })
      req.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      req.end()
    })
  }
  async function checkGame(p, spec, host) {
    const { id } = p,
      { port, script, sha256, path, web } = spec
    check(
      /^\d{4,9}$/.test(id) &&
        Number.isInteger(port) &&
        port >= 1024 &&
        port <= 65535 &&
        ['server.js', 'server.mjs', 'server.cjs', 'server/server.js', 'dist/server.cjs'].includes(script) &&
        ['.', 'public', 'dist', 'build'].includes(web) &&
        /^\/[A-Za-z0-9/_-]*$/.test(path),
      'invalid-registration',
    )
    const cwd = join(root, id)
    const page = file(join(cwd, web, 'index.html'))
    check(
      page.length &&
        createHash('sha256')
          .update(file(join(cwd, script)))
          .digest('hex') === sha256,
      'version-changed',
    )
    let args = [script]
    if (useVite && spec.vitePreview) {
      const cli = 'node_modules/vite/bin/vite.js'
      const digest = (name) =>
        createHash('sha256')
          .update(file(join(cwd, name)))
          .digest('hex')
      check(
        script === 'server.mjs' &&
          web === 'dist' &&
          digest('vite.config.js') === spec.vitePreview.config &&
          digest(cli) === spec.vitePreview.cli,
        'version-changed',
      )
      args = [
        cli,
        'preview',
        '--configLoader',
        'native',
        '--host',
        host,
        '--port',
        String(port),
        '--strictPort',
      ]
    }
    let service = listener(port)
    if (!service) {
      check(!expired(), 'expired')
      const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', PORT: String(port) }
      if (spec.lanHost === true) {
        check(isPrivateAddress(host), 'no-LAN')
        env.HOST = host
      }
      const fd = openSync(
        join(base, id + '.log'),
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
        0o600,
      )
      let child
      try {
        child = spawn(process.execPath, args, { cwd, detached: true, stdio: ['ignore', fd, fd], env })
        child.once('error', () => {})
        child.unref()
      } finally {
        closeSync(fd)
      }
      for (let i = 0; i < 25; i++) {
        await pause(220)
        service = listener(port)
        if (service || child.exitCode !== null || child.signalCode) break
      }
      check(service && service.pid === String(child.pid), 'start-failed')
      report.started.push(id)
    }
    check(service.cwd === cwd, 'port-conflict')
    const origin = 'http://' + host + ':' + port
    const res = await get(origin + '/')
    check(Buffer.from(await res.arrayBuffer()).equals(page), 'different-game-page')
    check((await websocket(origin, path)) === 101, 'ws-unavailable')
    report.online.push(id)
  }
  async function scan() {
    const { host, projects } = await checkDesk()
    report.host = host
    for (const p of projects) {
      if (expired()) break
      const { id } = p
      if (!/^\d{4,9}$/.test(id) || Number(id) <= 1) continue
      if (p.status !== 'ready' || !p.ready) {
        if (games[id]) report.skipped.push(id)
        continue
      }
      if (!games[id]) {
        if (
          ['server.js', 'server.mjs', 'server.cjs', 'server/server.js', 'dist/server.cjs'].some((f) =>
            existsSync(join(root, id, f)),
          )
        )
          report.discovered.push(id)
        continue
      }
      try {
        await checkGame(p, games[id], host)
      } catch (e) {
        report.issues.push([id, e.cause?.code || e.code || e.message])
      }
    }
  }
  if (expired()) finish('expired')
  else {
    try {
      await scan()
    } catch (e) {
      report.issues.push(['Playdesk', e.cause?.code || e.code || e.message])
    }
    finish(report.issues.length || report.discovered.length ? 'attention' : 'ok')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runScan()
