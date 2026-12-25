import http from 'node:http'
import { spawn } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { listen, sameLan, lanInterface } from './network.mjs'
import { privateDir } from './tags.mjs'
import { homeMetaRoutes, homeMetaPath } from './home-meta.mjs'

async function official() {
  const res = await fetch('http://127.0.0.1:4317/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000),
  })
  if (!res.ok) throw Error()
  const state = await res.json()
  if (!state.local || state.root !== join(homedir(), 'Downloads', 'newgame') || !Array.isArray(state.projects))
    throw Error('工作台目录已变化。')
  return state
}

async function liveDetail(id) {
  const response = await fetch('http://127.0.0.1:4317/api/' + id, {
    redirect: 'error', signal: AbortSignal.timeout(1500),
  })
  if (!response.ok) throw Error()
  return (await response.json()).live
}

// Share in-flight reads and the concurrency limit across simultaneous snapshots.
function withProgress(catalog, detail) {
  const cache = new Map(), waiting = []
  let active = 0
  function pump() {
    while (active < 4 && waiting.length) {
      const { id, entry, resolve } = waiting.shift()
      active++
      Promise.resolve().then(() => detail(id)).catch(() => '').then(live => {
        entry.until = Date.now() + 5000
        resolve(live)
        active--
        pump()
      })
    }
  }
  function read(p) {
    const hit = cache.get(p.id)
    if (hit && hit.started === p.started && hit.until > Date.now()) return hit.promise
    const entry = { started: p.started, until: Infinity }
    entry.promise = new Promise(resolve => waiting.push({ id: p.id, entry, resolve }))
    cache.set(p.id, entry)
    pump()
    return entry.promise
  }
  return async () => {
    const state = await catalog()
    const projects = await Promise.all(state.projects.map(async p => {
      if (p.status === 'working' && /^\d+$/.test(p.id)) return { ...p, live: await read(p) }
      cache.delete(p.id)
      return p
    }))
    return { ...state, projects }
  }
}

export async function companion({ dir = privateDir, catalog = official, port = 0, lan = null, deskPort = 4317,
  translator, autoTranslate, detail = catalog === official ? liveDetail : null } = {}) {
  const data = join(homedir(), 'Library', 'Application Support', 'Playdesk')
  const routes = homeMetaRoutes({
    dir, translator, autoTranslate, catalog: detail ? withProgress(catalog, detail) : catalog,
    libraryDir: catalog === official ? join(data, 'library') : undefined,
    projectDb: catalog === official ? join(data, 'playdesk.sqlite') : undefined,
  })
  const html = await readFile(new URL('./public/meta-bridge.html', import.meta.url), 'utf8')
  const servers = []
  async function bind(network) {
    const server = http.createServer((req, res) => {
      const bridge = req.method === 'GET' && req.url === '/meta/bridge.html'
      const h = req.headers, site = h['sec-fetch-site']
      if ('http://' + h.host !== origin || (network && !sameLan(req.socket.remoteAddress, network)) ||
          (h.origin !== undefined && h.origin !== origin) ||
          (site && !['same-origin', 'none'].includes(site) && !(bridge && site === 'same-site')) ||
          (req.method === 'POST' && (h.origin !== origin || h['x-playdesk'] !== '1')))
        return res.writeHead(403).end()
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      if (bridge) {
        const nonce = randomBytes(16).toString('base64')
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + nonce +
          "'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors " + desk)
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(html.replace('DESK_ORIGIN', desk).replace('SCRIPT_NONCE', nonce))
      }
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      if (!homeMetaPath(req.url)) return res.writeHead(404).end()
      return routes.handle(req, res, req.url)
    })
    const origin = await listen(server, port, network)
    const desk = 'http://' + new URL(origin).hostname + ':' + deskPort
    servers.push(server)
    port = server.address().port
    return origin
  }
  function close() {
    for (const server of servers) { server.close(); server.closeAllConnections() }
    routes.close()
  }
  try {
    const origin = await bind(null)
    return { origin, lanUrl: lan && await bind(lan), close }
  } catch (e) { close(); throw e }
}

function detach(script) {
  const folder = lstatSync(privateDir)
  if (!folder.isDirectory() || folder.mode & 0o077) throw Error('日志目录不安全。')
  const log = join(privateDir, 'home-meta-companion.log')
  const fd = openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw Error('日志路径不安全。')
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
      detached: true, cwd: dirname(script), stdio: ['ignore', fd, fd],
    })
    child.unref()
    console.log('PID', child.pid, log)
  } finally { closeSync(fd) }
}

const main = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (main && process.argv.includes('--detach')) {
  detach(process.argv[1])
} else if (main) {
  const lan = lanInterface()
  const state = await official()
  if (!lan || state.lanUrl !== 'http://' + lan.address + ':4317' || state.homeMetaAPI)
    throw Error('无需兼容服务或未确认共享地址。')
  const app = await companion({ port: 4321, lan })
  console.log(app.origin, app.lanUrl, 'PID', process.pid)
  // Retire this temporary bridge when the desk has switched to native routes.
  let misses = 0
  const timer = setInterval(async () => {
    try {
      const next = await official()
      if (next.homeMetaAPI || next.lanUrl !== state.lanUrl) stop()
      misses = 0
    } catch { if (++misses >= 5) stop() }
  }, 60000)
  function stop() {
    clearInterval(timer)
    app.close()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
