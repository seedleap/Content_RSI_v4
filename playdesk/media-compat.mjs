import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { listen, sameLan, lanInterface } from './network.mjs'
import { handleMaterials } from './public/preview-kit/server.mjs'
import { companion } from './review-server.mjs'

const assets = new Map([['/gallery','html'],['/gallery.js','js'],['/gallery.css','css']])
const mime = {html:'text/html',js:'text/javascript',css:'text/css'}
const desk = 'http://127.0.0.1:4317'
const root = join(homedir(),'Downloads','newgame')
// The caller can select only a project number at the fixed loopback API.
const get = async id => {
  const url = new URL('/api/state', desk)
  if (id !== undefined) {
    if (typeof id !== 'string' || !/^\d{4,12}$/.test(id)) throw Error('无效作品编号')
    url.pathname = '/api/' + encodeURIComponent(id)
  }
  const r = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(6000)})
  if (!r.ok) throw Error('工作台暂不可用')
  return r.json()
}

// Read only the selected project's public attachment bindings. Never accept paths from the client.
async function project(id) {
  const p = await get(id)
  if (p.id!==id || !Array.isArray(p.messages)) throw Error()
  return {id,version:p.version,filename:p.filename,asset:p.asset,
    messages:p.messages.map(({role,file})=>({role,file}))}
}

export async function mediaFrames({port=0,deskPort=4317,lan=null,lookup=project,gameRoot=root}={}) {
  const servers = []
  async function bind(network) {
    const server = http.createServer(async(req,res)=>{
      const reject = status => res.writeHead(status).end()
      try {
        const landing = req.url==='/gallery'
        if ('http://'+req.headers.host!==origin || (network && !sameLan(req.socket.remoteAddress,network)) ||
            (req.headers.origin && req.headers.origin!==origin) ||
            (req.headers['sec-fetch-site'] && !['same-origin','none',...(landing?['same-site']:[])].includes(req.headers['sec-fetch-site'])))
          return reject(403)
        if (!['GET','HEAD'].includes(req.method)) return reject(405)
        const ext = assets.get(req.url)
        if (ext) {
          const parent = 'http://'+new URL(origin).hostname+':'+deskPort
          const body = await readFile(new URL('./public/media-frame/gallery.'+ext,import.meta.url),'utf8')
          return res.writeHead(200,{
            'Content-Type':mime[ext]+'; charset=utf-8','Cache-Control':'no-store',
            'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
            'Content-Security-Policy':"default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors "+parent,
          }).end(body.replace('DESK_ORIGIN',parent))
        }
        const match = /^\/api\/materials\/(\d{4,12})\/(?:0|[1-9]\d{0,15})\/(?:manifest|(?:main|m\d+-[1-9]\d*)(?:\/r[a-f0-9]{16})?)$/.exec(req.url)
        if (!match && !/^\/materials\/(?:style\.css|(?:index|formats|markdown)\.js)$/.test(req.url)) return reject(404)
        return await handleMaterials(req,res,{origin,lan:network,root:gameRoot,
          projects:match?[await lookup(match[1])]:[]})
      } catch {
        if (!res.headersSent) reject(404)
        else res.destroy()
      }
    })
    const origin = await listen(server,port,network)
    servers.push(server)
    port = server.address().port
    return origin
  }
  function close() {
    for (const server of servers) { server.close(); server.closeAllConnections() }
  }
  try {
    const origin = await bind(null)
    return {origin,lanUrl:lan && await bind(lan),close}
  } catch(e) { close(); throw e }
}

// Never signal, replace or restart an occupied listener. Bind only after natural release.
export async function resumeReviews(port,options) {
  try {
    return await companion({port,...options})
  } catch(e) {
    if (e.code!=='EADDRINUSE') throw e
    return null
  }
}
async function status(lan) {
  const s = await get()
  if (!s.local || s.root!==root || !s.reviewAPI ||
      (lan && s.lanUrl!=='http://'+lan.address+':4317')) throw Error('工作台或局域网已变化')
  return s.activityAPI && s.materialAPI ? 'native' : 'legacy'
}

// Only owns the listeners created here. The original 24-hour companion owns its own timer.
export async function followDesk({health,media,port,options,interval=3000,checkEvery=30000,drain=1800000}) {
  let reviews, timer, closed=false, lastChecked=0, misses=0
  async function stop() {
    closed=true
    clearTimeout(timer)
    media.close()
    await reviews?.close()
  }
  async function check() {
    try {
      if (Date.now()-lastChecked>=checkEvery) {
        const mode=await health()
        if (closed) return
        if (mode==='native') {
          // Existing tabs can finish while new pages use the built-in routes.
          timer=setTimeout(stop,drain)
          return
        }
        lastChecked=Date.now()
        misses=0
      }
      if (!closed && !reviews) {
        reviews=await resumeReviews(port,options)
        if (closed) await reviews?.close()
      }
    } catch {
      if (++misses>=10) return stop()
    }
    if (!closed) timer=setTimeout(check,interval)
  }
  await check()
  return stop
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const lan=lanInterface()
  if (!lan || await status(lan)!=='legacy') throw Error('无需启动兼容服务或共享地址未确认')
  const media=await mediaFrames({port:4319,lan})
  const stop=await followDesk({health:()=>status(lan),media,port:4318,options:{lan}})
  process.once('SIGTERM',stop)
  process.once('SIGINT',stop)
}
