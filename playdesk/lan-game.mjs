import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { sameLan } from './network.mjs'

// Only locally registered servers may be started. Never take a command, host or port from the client.
const starting = new Map()
async function localFile(path) {
  const file = await lstat(path)
  if (!file.isFile() || file.nlink !== 1 || await realpath(path) !== path) throw Error()
  return readFile(path)
}

async function registration(config, cwd) {
  const pin = JSON.parse(await localFile(join(config, 'lan-games.json')))[cwd]
  if (!pin || !Number.isInteger(pin.port) || pin.port < 1024 || pin.port > 65535) throw Error()
  const { web = 'public', script = 'server.js' } = pin
  if (typeof web !== 'string' || (web !== '.' && !web.split('/').every(s => /^[\w-][\w.-]*$/.test(s))) ||
      typeof script !== 'string' || !/^[\w][\w.-]*\.m?js$/.test(script)) throw Error()
  return { ...pin, web, script }
}

async function gamePort(cwd, { port, web, script, sha256 }) {
  const page = await localFile(join(cwd, web, 'index.html'))
  async function matches(path) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      redirect: 'manual', signal: AbortSignal.timeout(1600),
    })
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel()
      return false
    }
    let n = 0
    for await (const part of res.body) {
      if (!page.subarray(n, n + part.length).equals(part)) return false
      n += part.length
    }
    return n === page.length
  }
  async function ready() {
    try {
      if (await matches('/')) return true
    } catch (e) {
      if (e.cause?.code === 'ECONNREFUSED') return false
      throw e
    }
    // Never follow a redirect or start another process on an occupied port.
    if (!await matches('/index.html')) throw Error()
    return true
  }
  if (await ready()) return port
  if (createHash('sha256').update(await localFile(join(cwd, script))).digest('hex') !== sha256) throw Error()
  const child = spawn(process.execPath, [script], {
    cwd, stdio: 'ignore', detached: true, env: { PATH: '/usr/bin:/bin', PORT: String(port) },
  })
  let failed = false
  child.once('error', () => { failed = true })
  child.unref()
  for (let i = 0; i < 40 && !failed; i++) {
    await pause(100)
    if (await ready()) return port
    if (child.exitCode !== null || child.signalCode) break
  }
  throw Error()
}

// Keep the isolated preview origin and static-file checks. Relay only a same-origin game handshake.
export function linkGame(server, origin, lan, config, cwd, current) {
  if (!config) return () => {}
  const sockets = new Set()
  server.on('upgrade', async (req, socket, head) => {
    const h = req.headers, key = h['sec-websocket-key']
    if (req.method !== 'GET' || !['/', '/ws'].includes(req.url) || h.upgrade?.toLowerCase() !== 'websocket' ||
        h['sec-websocket-version'] !== '13' || !/^[a-zA-Z0-9+/]{22}==$/.test(key) ||
        'http://' + h.host !== origin || h.origin !== origin || (lan && !sameLan(socket.remoteAddress, lan)))
      return socket.destroy()
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    try {
      const pin = await registration(config, cwd)
      if (!await current(pin.web)) throw Error()
      const launchKey = JSON.stringify([cwd, pin.port, pin.web, pin.script, pin.sha256])
      if (!starting.has(launchKey))
        starting.set(launchKey, gamePort(cwd, pin).finally(() => starting.delete(launchKey)))
      const port = await starting.get(launchKey)
      if (socket.destroyed || !await current(pin.web)) throw Error()
      const upstream = connect(port, '127.0.0.1')
      upstream.on('error', () => socket.destroy())
      upstream.once('close', () => socket.destroy())
      socket.once('close', () => upstream.destroy())
      upstream.write('GET ' + req.url + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port +
        '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n')
      if (head.length) upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    } catch {
      socket.destroy()
    }
  })
  return () => { for (const socket of sockets) socket.destroy() }
}
