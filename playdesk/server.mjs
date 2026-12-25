import { handleMaterials } from './public/preview-kit/server.mjs'
import http from 'node:http'
import { join, extname, dirname } from 'node:path'
import { mkdtempSync, createWriteStream, rmSync, existsSync } from 'node:fs'
import { readFile, unlink, rename } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { homedir, tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { clipName } from './public/preview-kit/formats.js'
import { Desk, InputError, entry } from './desk.mjs'
import { claudeClient, claudeModels } from './claude.mjs'
import { runCodex, codexCatalog } from './codex.mjs'
import { Previews } from './preview.mjs'
import { lanInterface, sameLan, listen } from './network.mjs'
import { tagFile } from './tags.mjs'
import { reviewRoutes } from './review-server.mjs'
import { homeMetaRoutes, homeMetaPath } from './home-meta.mjs'
import { createLibrary } from './library.mjs'

const assets = {
  '/scene.svg': ['scene.svg', 'image/svg+xml'],
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/mark.svg': ['mark.svg', 'image/svg+xml'],
}
const json = (res, value, code = 200) =>
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value))
async function body(req) {
  let buf = ''
  req.setEncoding('utf8')
  for await (const part of req) {
    buf += part
    if (buf.length > 8_000_000) throw new InputError('这批文字过长。')
  }
  try {
    return JSON.parse(buf || '{}')
  } catch {
    throw new InputError('输入格式有误。')
  }
}
export async function start({
  root,
  data,
  libraryDir,
  translator, autoTranslate,
  tagsPath,
  port = 0,
  lan = null,
  models,
  run,
  capture,
  status,
  openFolder = (dir) => promisify(execFile)('open', [dir]),
}) {
  const server = http.createServer()
  const localOrigin = await listen(server, port)
  const config = tagsPath ? dirname(tagsPath) : data
  const localPreviews = new Previews(localOrigin, null, config)
  let shared = null
  const viewers = new Set()
  let timer
  const changes = new Set()
  function changed(id) {
    changes.add(id)
    timer ??= setTimeout(() => {
      const frame = 'data: ' + JSON.stringify([...changes]) + '\n\n'
      timer = null
      changes.clear()
      for (const viewer of viewers) viewer.write(frame)
    }, 180)
  }
  const desk = new Desk({
    root,
    data,
    tagsPath,
    models,
    run,
    changed,
    capture: capture || ((p) => localPreviews.screenshot(desk.cwd(p))),
  })
  const library = createLibrary({
    dir: libraryDir || join(data, 'library'),
    data,
    projects: () => [...desk.records.values()],
  })
  const homeMeta = homeMetaRoutes({
    dir: config, translator, autoTranslate,
    libraryDir: libraryDir || join(data, 'library'),
    catalog: () => ({
      root,
      projects: [...desk.records.values()].map(p =>
        p.status === 'working' ? { ...p, live: desk.jobs.get(p.id)?.live } : p),
    }),
  })
  const reviews = reviewRoutes({
    dir: config,
    catalog: () => ({
      root,
      projects: [...desk.records.values()].map(p => desk.public(p)),
    }),
  })
  async function handle(req, res, remote = null) {
    const origin = remote?.origin || localOrigin
    const previews = remote?.previews || localPreviews
    const local = !remote
    try {
      if (req.url.startsWith('/trial/') || req.url.startsWith('/materials/') || /^\/(?:reviews(?:\.js|\.css)?|api\/reviews(?:\/play)?)(?:\?|$)/.test(req.url))
        return await reviews.handle(req, res, origin, remote?.network)
      if (remote && !sameLan(req.socket.remoteAddress, remote.network))
        return json(res, { error: '仅限当前局域网。' }, 403)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Frame-Options', 'DENY')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'self'; frame-src http://${new URL(origin).hostname}:*; img-src 'self' blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'`,
      )
      const isPost = req.method === 'POST'
      const landing = req.method === 'GET' && req.url.split('?')[0] === '/'
      if (
        'http://' + req.headers.host !== origin ||
        (req.headers.origin && req.headers.origin !== origin) ||
        (!landing &&
          req.headers['sec-fetch-site'] &&
          !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) ||
        (isPost && (req.headers['x-playdesk'] !== '1' || req.headers.origin !== origin))
      )
        return json(res, { error: '请从工作台页面访问。' }, 403)
      if (req.url.startsWith('/api/materials/')) {
        return await handleMaterials(req, res, {
          root, data, projects: [...desk.records.values()], origin, lan: remote?.network,
        })
      }
      const path = new URL(req.url, origin).pathname
      if (homeMetaPath(path))
        return await homeMeta.handle(req, res, path)
      if (path === '/api/library' || path.startsWith('/api/library/')) {
        return await library.handle(req, res, path, { body, json })
      }
      if (req.method === 'GET') {
        if (Object.hasOwn(assets, path)) {
          const [filename, type] = assets[path]
          const file = await readFile(new URL('./public/' + filename, import.meta.url))
          return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(file)
        }
        if (path === '/api/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
          res.write('data: []\n\n')
          viewers.add(res)
          res.on('close', () => viewers.delete(res))
          return
        }
        if (path === '/api/health') return json(res, { app: 'playdesk', version: '1.1.0' })
        if (path === '/api/state')
          return json(res, {
            models,
            status,
            local,
            tagAPI: true,
            homeMetaAPI: true,
            recoveryAPI: true,
            reviewAPI: true, activityAPI: true, materialAPI: true, libraryAPI: true, chatVersionGuard: true,
            lanUrl: shared?.origin || null,
            root: local ? root : undefined,
            projects: [...desk.records.values()].reverse().map((p) => desk.public(p, false, local)),
          })
        const match = path.match(/^\/api\/(\d+)(?:\/(cover))?$/)
        if (match) {
          const p = desk.project(match[1])
          if (!match[2]) return json(res, desk.public(p, true, local))
          if (existsSync(desk.cover(p))) {
            const image = await readFile(desk.cover(p))
            return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(image)
          }
        }
      }
      if (isPost) {
        if (!local && path.endsWith('/folder')) return json(res, { error: '文件夹在主机上打开。' }, 403)
        if (path === '/api/clip') {
          const ext = String(req.headers['x-extension'] || '').toLowerCase()
          const key = randomUUID() + '.' + ext
          if (!clipName.test(key)) throw new InputError('请选择支持的图片、视频或音频文件。')
          const target = join(data, 'clips', key)
          const partial = target + '.upload'
          try {
            const out = createWriteStream(partial, { flags: 'wx', mode: 0o600 })
            await pipeline(req, out)
            if (!out.bytesWritten) throw new InputError('未能读取素材，请重新选择文件。')
            await rename(partial, target)
          } catch (e) {
            await unlink(partial).catch(() => {})
            throw e
          }
          return json(res, { clip: key })
        }
        const params = await body(req)
        if (path === '/api/batch' || path === '/api/fork') {
          const address = local ? shared?.network.address : req.socket.remoteAddress
          const device = address?.split('.').slice(-2).join('.') || '主机'
          return json(res, { ids: path === '/api/fork' ? desk.fork(params, device) : desk.batch(params, device) })
        }
        if (path === '/api/folder') {
          await openFolder(root)
          return json(res, { ok: true })
        }
        const match = path.match(/^\/api\/(\d+)\/(chat|star|stop|resume|play|folder|tags)$/)
        if (match) {
          const p = desk.project(match[1])
          switch (match[2]) {
            case 'tags':
              desk.editTags(p, params)
              return json(res, desk.public(p, false, local))
            case 'chat':
              if (Object.hasOwn(params,'expectedVersion') && (!local || !p.ready || p.status!=='ready' ||
                p.version!==params.expectedVersion || p.model!==params.model || p.effort!==params.effort ||
                !desk.public(p).canFork)) throw new InputError('续接条件已变化，请重新核对。')
              desk.chat(p, params)
              break
            case 'star':
              p.favorite = Object.hasOwn(params, 'reviewer')
                ? homeMeta.favorite(p, params).favorites.length > 0
                : !!params.favorite
              desk.save(p)
              break
            case 'stop':
              desk.stop(p)
              break
            case 'resume':
              desk.resume(p)
              break
            case 'folder':
              await openFolder(desk.cwd(p))
              break
            case 'play': {
              if (!entry(desk.cwd(p))) throw new InputError('找不到网页入口，请继续对话。')
              const url = await previews.url(desk.cwd(p))
              p.played = true
              desk.save(p)
              return json(res, url)
            }
          }
          return json(res, desk.public(p, true, local))
        }
      }
      return json(res, { error: '找不到资源。' }, 404)
    } catch (e) {
      if (!res.headersSent)
        json(
          res,
          { error: e instanceof InputError ? e.message : '本机操作失败，请检查目录和磁盘空间。' },
          e instanceof InputError ? 400 : 500,
        )
    }
  }
  server.on('request', (req, res) => handle(req, res))
  async function unshare() {
    const prev = shared
    shared = null
    if (!prev) return
    prev.server.close()
    prev.server.closeAllConnections()
    await prev.previews.close()
    await reviews.close(prev.origin)
  }
  async function setNetwork(network) {
    if (shared?.network.address === network?.address && shared?.network.netmask === network?.netmask) return
    await unshare()
    if (network) {
      const guest = http.createServer()
      const origin = await listen(guest, server.address().port, network)
      const remote = { server: guest, origin, network, previews: new Previews(origin, network, config) }
      shared = remote
      guest.on('request', (req, res) => handle(req, res, remote))
    }
    changed('network')
  }
  await setNetwork(lan)
  desk.recover()
  return {
    origin: localOrigin,
    get lanUrl() {
      return shared?.origin || null
    },
    setNetwork,
    desk,
    async close() {
      clearTimeout(timer)
      for (const viewer of viewers) viewer.end()
      server.close()
      await desk.close()
      await unshare()
      await reviews.close()
      homeMeta.close()
      await localPreviews.close()
    },
  }
}

async function main() {
  const root = join(homedir(), 'Downloads', 'newgame')
  const data = join(homedir(), 'Library', 'Application Support', 'Playdesk')
  const claude = claudeClient()
  const check = mkdtempSync(join(tmpdir(), 'playdesk-metadata-'))
  const [catalog, online] = await Promise.all([
    codexCatalog(check).catch(() => ({ models: [], disabled: [] })),
    claude.online().catch(() => false),
  ])
  rmSync(check, { recursive: true, force: true })
  const status = { claude: online, codex: catalog.models.length > 0 }
  const app = await start({
    root,
    data,
    tagsPath: tagFile(),
    port: 4317,
    models: [...claudeModels, ...catalog.models],
    status,
    run: (job) => (job.provider === 'claude' ? claude.run(job) : runCodex(job, catalog.disabled)),
  })
  const syncNetwork = async () => {
    try {
      await app.setNetwork(lanInterface())
    } catch (e) {
      console.error('局域网连接失败', e.code || e.message)
    }
  }
  await syncNetwork()
  console.log('Playdesk  ' + app.origin, app.lanUrl || '')
  setInterval(syncNetwork, 30000).unref()
  setInterval(async () => {
    const alive = await claude.online().catch(() => false)
    if (status.claude !== alive) {
      status.claude = alive
      app.desk.changed('availability')
    }
  }, 60000).unref()
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? '4317 端口正在使用。' : e.message)
    process.exit(1)
  })
