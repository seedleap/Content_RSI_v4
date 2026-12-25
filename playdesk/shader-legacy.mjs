// Temporary for the pre-compatibility 4317/4318 pair. No filesystem access to games.
// Only the official read-only review preview can resolve this one build.
import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { listen, sameLan, lanInterface } from './network.mjs'
import { injectTrial } from './trial-inject.mjs'
import { previewBytes } from './shader-preview.mjs'

const game = Object.freeze({id:'0039',version:1})
const assets = new Set('util world grains shaders meshes gfx crab garden game story audio main'.split(' ').map(name=>'/js/'+name+'.js'))
const get = (url,options) => fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(8000)})
const helper='http://127.0.0.1:4318'
async function resolvePreview() {
  const response=await get(helper+'/api/reviews/play',{
    method:'POST',headers:{'Content-Type':'application/json',Origin:helper,'X-Playdesk':'1'},
    body:JSON.stringify(game),
  })
  if (!response.ok) throw Error()
  const {origin}=await response.json()
  if (!/^http:\/\/127\.0\.0\.1:\d{5}$/.test(origin) || new URL(origin).origin!==origin) throw Error()
  return origin
}

export async function shaderInstance({lan=null,port=0,resolve=resolvePreview}={}) {
  const servers=[]
  let pending
  async function bind(network) {
    const host='http://'+(network?.address || '127.0.0.1')
    const desk=host+':4317', review=host+':4318'
    const server=http.createServer(async(req,res)=>{
      try {
        if ('http://'+req.headers.host!==origin || (network && !sameLan(req.socket.remoteAddress,network)) ||
            (req.headers.origin && req.headers.origin!==origin) || !['GET','HEAD'].includes(req.method)) throw Error()
        const path=req.url.split('?')[0]
        const html=path==='/' || path==='/index.html'
        if (!html && !assets.has(path)) throw Error()
        const query=new URL(req.url,origin).searchParams
        if (html && (!/^[a-f0-9]{32}$/.test(query.get('trial')) || (query.has('v') && query.get('v')!=='1'))) throw Error()
        // Coalesce concurrent lookups only. The upstream checks readiness and version on every file.
        pending ??= resolve().finally(()=>{ pending=null })
        const upstream=await pending
        const response=await get(upstream+path)
        const type=html?'text/html':'text/javascript'
        if (response.status!==200 || response.headers.get('content-type')?.split(';')[0]!==type ||
            !response.headers.get('content-security-policy')?.startsWith("default-src 'self' data: blob:")) {
          await response.body?.cancel()
          throw Error()
        }
        const raw=Buffer.from(await response.arrayBuffer())
        const parent=query.get('desk')==='1'?desk:review
        const data=html ? injectTrial(raw.toString('utf8'),parent) : previewBytes(game,path,raw)
        res.writeHead(200,{
          'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
          'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-site',
          'Content-Security-Policy':"default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors "+parent+' '+desk,
        }).end(data)
      } catch { res.writeHead(404).end() }
    })
    const origin=await listen(server,port,network)
    servers.push(server)
    port=server.address().port
    return origin
  }
  function close() { for (const s of servers) { s.close(); s.closeAllConnections() } }
  try {
    const origin=await bind(null)
    return {origin,lanUrl:lan && await bind(lan),close}
  } catch(e) { close(); throw e }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const lan=lanInterface()
  if (!lan) throw Error('未找到局域网')
  const desk='http://'+lan.address+':4317/reviews'
  async function legacy() {
    const r=await get(desk)
    if (!r.ok) throw Error()
    return (await r.text()).includes('id="reviewCompanion"')
  }
  if (!await legacy()) throw Error('主站无需旧版兼容实例')
  await resolvePreview()
  const app=await shaderInstance({lan,port:4320})
  console.log(new Date().toISOString(),app.lanUrl,process.pid)
  let misses=0
  const check=setInterval(async()=>{
    try {
      if (await legacy()) { misses=0; return }
      // Native Playdesk handles new frames. Let old pages finish loading.
      clearInterval(check)
      setTimeout(app.close,1800000)
    } catch { if (++misses>=10) { clearInterval(check); app.close() } }
  },30000)
}
