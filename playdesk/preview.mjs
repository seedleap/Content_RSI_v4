import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFile, lstat } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { chromium } from 'playwright-core'
import { listen, sameLan } from './network.mjs'
import { entry } from './desk.mjs'
import { linkGame } from './lan-game.mjs'

import { injectTrial } from './trial-inject.mjs'

const mime = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  wasm: 'application/wasm',
  xml: 'application/xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  m4a: 'audio/mp4',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  woff: 'font/woff',
}

const bridge = (parentUrl, tag) =>
  '<script>addEventListener("keydown",e=>{if(e.key==="Escape"||e.altKey&&["ArrowLeft","ArrowRight","KeyR","KeyS"].includes(e.code)){e.preventDefault();parent.postMessage({playdesk:' +
  JSON.stringify(tag) +
  ',code:e.code},' +
  JSON.stringify(parentUrl) +
  ')}},true)</script>'

// Each game gets its own origin, so relative URLs, storage and ES modules work normally.
async function serveGame(cwd, parentUrl, lan, config) {
  const tag = randomUUID()
  const server = http.createServer(async (req, res) => {
    try {
      if (
        (lan && !sameLan(req.socket.remoteAddress, lan)) ||
        'http://' + req.headers.host !== origin ||
        !['GET', 'HEAD'].includes(req.method)
      )
        throw Error()
      const url = new URL(req.url, origin)
      const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean)
      if (segments.some((s) => s.startsWith('.') || s.includes('\\') || /^reference(?:[-.]|$)/i.test(s)))
        throw Error()
      if (!segments.length) segments.push('index.html')
      const root = entry(cwd)
      if (!root) throw Error()
      let file = join(cwd, root)
      for (const part of segments) {
        file = join(file, part)
        if ((await lstat(file)).isSymbolicLink()) throw Error()
      }
      if (!(await lstat(file)).isFile()) throw Error()
      const ext = extname(file).slice(1).toLowerCase()
      let content = await readFile(file)
      if (ext === 'html' || ext === 'htm') {
        const html = url.searchParams.has('trial') ? injectTrial(content.toString(),parentUrl) : content.toString()
        const script = bridge(parentUrl, tag)
        content = /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, script + '</body>') : html + script
      }
      res.writeHead(200, {
        'Content-Type': mime[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': 'frame-ancestors ' + parentUrl,
        'Cross-Origin-Resource-Policy': 'same-site',
      })
      res.end(content)
    } catch {
      res.writeHead(404).end('未找到游戏文件')
    }
  })
  const origin = await listen(server, 0, lan)
  const unlink = linkGame(server, origin, lan, config, cwd, web => entry(cwd) === web)
  return { server, origin, tag, unlink }
}

export class Previews {
  constructor(parentUrl, lan = null, config = null) {
    this.config = config
    this.lan = lan
    this.parentUrl = parentUrl
    this.games = new Map()
  }
  async url(cwd) {
    let promise = this.games.get(cwd)
    if (!promise) {
      promise = serveGame(cwd, this.parentUrl, this.lan, this.config).catch((e) => {
        this.games.delete(cwd)
        throw e
      })
      this.games.set(cwd, promise)
    }
    const { origin, tag } = await promise
    return { origin, tag }
  }
  async screenshot(cwd) {
    const { origin } = await this.url(cwd)
    if (!this.browser) {
      this.browser = chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio'] })
      this.browser.catch(() => {
        this.browser = null
      })
    }
    const browser = await this.browser
    clearTimeout(this.idle)
    const page = await browser.newPage({ viewport: { width: 400, height: 580 }, deviceScaleFactor: 1 })
    try {
      await page.routeWebSocket('**/*', socket => socket.close())
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 14000 })
      await page.waitForTimeout(1300)
      return await page.screenshot({ type: 'jpeg', quality: 85, timeout: 6000 })
    } finally {
      await page.close()
      if (!browser.contexts().length)
        this.idle = setTimeout(() => {
          this.browser = null
          browser.close().catch(() => {})
        }, 15000).unref()
    }
  }
  async close() {
    clearTimeout(this.idle)
    if (this.browser) await (await this.browser).close()
    for (const game of this.games.values()) {
      const { server, unlink } = await game
      unlink()
      server.close()
      server.closeAllConnections()
    }
  }
}
