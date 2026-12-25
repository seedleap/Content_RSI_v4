import { reviewCatalog } from './public/reviews.js'
import http from 'node:http'
import { constants } from 'node:fs'
import { open, lstat, realpath, readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { listen, sameLan, lanInterface } from './network.mjs'
import { privateDir } from './tags.mjs'
import { locate } from './game-export.mjs'
import { linkGame } from './lan-game.mjs'
import { openReviews, playable, projectList, ReviewError } from './reviews.mjs'

import { injectTrial } from './trial-inject.mjs'
import { shaderTarget, previewBytes } from './shader-preview.mjs'
import { activityStats } from './review-events.mjs'
import { handleMaterials } from './public/preview-kit/server.mjs'

const types = {
  html:'text/html', htm:'text/html', css:'text/css', js:'text/javascript', mjs:'text/javascript',
  json:'application/json', wasm:'application/wasm', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg',
  gif:'image/gif', webp:'image/webp', svg:'image/svg+xml', avif:'image/avif', ico:'image/x-icon',
  bmp:'image/bmp', mp3:'audio/mpeg', wav:'audio/wav', ogg:'audio/ogg', m4a:'audio/mp4', mp4:'video/mp4',
  webm:'video/webm', woff:'font/woff', woff2:'font/woff2', ttf:'font/ttf', otf:'font/otf',
  glb:'model/gltf-binary', gltf:'model/gltf+json', bin:'application/octet-stream', ktx2:'image/ktx2',
  glsl:'text/plain', frag:'text/plain', vert:'text/plain', atlas:'text/plain', data:'application/octet-stream',
}
function allowed(req, origin, lan) {
  return 'http://' + req.headers.host === origin && (!lan || sameLan(req.socket.remoteAddress, lan))
}

// Isolate each playable build on its own origin. Never call Playdesk's mutating /play endpoint.
async function serveBuild(parent, lan, current, desk, game, config, cwd) {
  const server = http.createServer(async (req, res) => {
    let file
    try {
      if (!allowed(req, origin, lan) || !['GET','HEAD'].includes(req.method)) throw Error()
      const pathname = new URL(req.url, origin).pathname
      const parts = decodeURIComponent(pathname).split('/').filter(Boolean)
      if (!parts.length) parts.push('index.html')
      if (parts.some((s, i) => /[\\:\p{Cc}]/u.test(s) ||
        /^(?:\.|reference(?:[-.]|$)|node_modules$|(?:package(?:-lock)?|tsconfig|jsconfig)\.json$|.*\.config\.|secrets?|credentials?|tokens?|auth|settings|session|accounts?|private)/i.test(s) ||
        (/^config(?:[.-]|$)/i.test(s) && !(i === parts.length - 1 && /^config\.m?js$/i.test(s))))) throw Error()
      const ext = extname(parts.at(-1)).slice(1).toLowerCase()
      if (!Object.hasOwn(types, ext)) throw Error()
      let path = await current()
      for (const part of parts) {
        path = join(path, part)
        if ((await lstat(path)).isSymbolicLink()) throw Error()
      }
      const before = await lstat(path)
      if (!before.isFile() || before.nlink !== 1) throw Error()
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = await file.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev ||
        await realpath(path) !== path) throw Error()
      res.writeHead(200, {
        'Content-Type': types[ext] + (types[ext].startsWith('text/') ? '; charset=utf-8' : ''),
        'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
        'Cross-Origin-Resource-Policy':'same-site',
        'Content-Security-Policy': "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self' data: blob: ws://" + new URL(origin).host + "; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors " + parent + " " + desk,
      })
      if (req.method === 'HEAD') res.end()
      else if (types[ext]==='text/html' && new URL(req.url,origin).searchParams.has('trial'))
        res.end(injectTrial(await file.readFile('utf8'), parent))
      else if (shaderTarget(game, pathname) && stat.size===30505)
        res.end(previewBytes(game, pathname, await file.readFile()))
      else await pipeline(file.createReadStream(), res)
    } catch {
      if (!res.headersSent) res.writeHead(404).end()
      else res.destroy()
    } finally { await file?.close().catch(() => {}) }
  })
  const origin = await listen(server, 0, lan)
  const unlink = linkGame(server, origin, lan, config, cwd, async web => await current() === join(cwd, web))
  return { origin, close() { unlink(); server.close(); server.closeAllConnections() } }
}

const assets = new Map([['/reviews','trial/index.html'], ['/reviews.js','reviews.js'],
  ['/trial/ui.js','trial/ui.js'], ['/trial/ui.css','trial/ui.css'],
  ['/trial/bridge.html','trial/bridge.html'], ['/trial/bridge.js','trial/bridge.js']])
const json = (res, value, code = 200) => res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8' }).end(JSON.stringify(value))
async function input(req) {
  let buf = ''
  req.setEncoding('utf8')
  for await (const part of req) {
    buf += part
    if (buf.length > 32000) throw new ReviewError('输入过长。')
  }
  try { return JSON.parse(buf) } catch { throw new ReviewError('JSON 格式错误。') }
}
export function reviewRoutes({ dir, catalog, deskPort }) {
  let store
  const builds = new Map()
  async function handle(req, res, origin, lan) {
    try {
      const path = new URL(req.url, origin).pathname
      const post = req.method === 'POST'
      const landing = ['/reviews','/trial/bridge.html'].includes(path) && req.method === 'GET'
      const host = 'http://' + new URL(origin).hostname
      const desk = deskPort ? host + ':' + deskPort : origin
      if (!allowed(req, origin, lan) ||
          (req.headers.origin && req.headers.origin !== origin) ||
          (!landing && req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) ||
          (post && (req.headers.origin !== origin || req.headers['x-playdesk'] !== '1')))
        return json(res, { error:'仅允许同源访问。' }, 403)
      res.setHeader('Cache-Control','no-store')
      res.setHeader('X-Content-Type-Options','nosniff')
      res.setHeader('Referrer-Policy','no-referrer')
      if (!landing || !deskPort) res.setHeader('X-Frame-Options','DENY')
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-ancestors " +
        (landing && deskPort ? desk : "'none'") + "; base-uri 'none'; frame-src " + host + ':*')
      if (path.startsWith('/materials/')) {
        const { root, projects } = /^\/materials\/\d/.test(path) ? await catalog() : { projects:[] }
        return await handleMaterials(req,res,{root,projects:projects.filter(playable),origin,lan})
      }
      if (req.method === 'GET' && assets.has(path)) {
        const asset = assets.get(path)
        const raw = await readFile(new URL('./public/' + asset, import.meta.url))
        const body = asset.endsWith('.html') ? raw.toString().replace('DESK_ORIGIN',desk) : raw
        return res.writeHead(200, { 'Content-Type': types[extname(asset).slice(1)] + '; charset=utf-8' }).end(body)
      }
      if (!((path === '/api/reviews' && (post || req.method === 'GET')) || (path === '/api/reviews/play' && post)))
        return json(res, { error:'无此接口。' }, 404)
      const data = post ? await input(req) : null
      const { root, projects } = await catalog()
      if (!post) {
        const reader = openReviews(dir,true)
        let rows, members
        try { rows = reader.timeline(); members = reader.members() } finally { reader.close() }
        const games = projects.filter(playable).map(p => {
          const { id, version, tags, autoTags, batchFirst, model, effort } = p
          const reviews = rows.filter(r => r.id === id && r.version === version)
          return { id, version, tags, autoTags, batchFirst, model, effort, text:p.text, reviews,
            history:rows.filter(r=>r.id===id && r.version!==version), stats:activityStats(reviews) }
        })
        return json(res, { members, games, catalog:reviewCatalog(projects) })
      }
      const p = projects.find(item => item.id === data?.id)
      if (path === '/api/reviews') {
        store ??= openReviews(dir)
        return json(res, store.append(data, p))
      }
      if (!playable(p) || data.version !== p.version) throw new ReviewError('作品或版本已变化，请刷新核对。')
      const { id, version } = p
      const parent = data.desk === true ? desk : origin
      const key = [origin, parent, id, version].join('/')
      const game = locate(root, p)
      if (!builds.has(key)) {
        let pending
        const current = () => {
          pending ??= Promise.resolve(catalog()).then(next => {
            const item = next.projects.find(item => item.id === id)
            if (!playable(item) || item.version !== version || next.root !== root ||
              locate(root, item).dir !== game.dir) throw Error()
            return game.dir
          }).finally(() => { pending = null })
          return pending
        }
        builds.set(key, serveBuild(parent, lan, current, desk, {id, version}, dir, join(root, id)).catch(e => { builds.delete(key); throw e }))
      }
      const reader = openReviews(dir,true)
      try { return json(res, { origin: (await builds.get(key)).origin, members:reader.members(),
        ...(shaderTarget(p, '/js/shaders.js') && { shaderPreview:true }) }) }
      finally { reader.close() }
    } catch (e) {
      if (!res.headersSent) json(res, { error:e instanceof ReviewError ? e.message : '暂时无法访问作品或评价，请刷新重试。' }, e instanceof ReviewError ? 400 : 503)
    }
  }
  return {
    handle,
    async close(origin) {
      for (const [key, build] of builds) if (!origin || key.startsWith(origin + '/')) {
        builds.delete(key)
        await build.then(b => b.close()).catch(() => {})
      }
      if (!origin) { store?.close(); store = null }
    },
  }
}

async function official() {
  const response = await fetch('http://127.0.0.1:4317/api/state', { redirect:'error', signal:AbortSignal.timeout(6000) })
  if (!response.ok) throw Error()
  const state = await response.json()
  if (!state.local || state.root !== join(homedir(), 'Downloads', 'newgame')) throw Error()
  return { root:state.root, projects:projectList(state) }
}

export async function companion({ dir = privateDir, catalog = official, port = 0, lan = null, deskPort = 4317 } = {}) {
  const routes = reviewRoutes({ dir, catalog, deskPort })
  const servers = []
  async function bind(network) {
    const server = http.createServer((req, res) => {
      if (req.url === '/' && req.method === 'GET' && allowed(req, origin, network))
        return res.writeHead(302, { Location:'/reviews' }).end()
      routes.handle(req, res, origin, network)
    })
    const origin = await listen(server, port, network)
    servers.push(server)
    port = server.address().port
    return origin
  }
  async function close() {
    for (const server of servers) { server.close(); server.closeAllConnections() }
    await routes.close()
  }
  try {
    const origin = await bind(null)
    return { origin, lanUrl:lan && await bind(lan), close }
  } catch (e) { await close(); throw e }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lan = lanInterface()
  if (!lan) throw Error('未找到可用的私有局域网。')
  const app = await companion({ port:4318, lan })
  console.log(app.lanUrl + '/reviews', 'PID', process.pid)
  const timer = setTimeout(stop, 24 * 3600000)
  async function stop() {
    clearTimeout(timer)
    await app.close()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
