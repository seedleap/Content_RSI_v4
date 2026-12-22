/** Optional local playtesting. No release, account, queue or sign-off APIs. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium, type Browser, type Page } from 'playwright'
import { assertDigest, digestSource, writeJSON } from './workshop/files.ts'
import { launch } from './workshop/preview.ts'
import { cleanEnv, safeLine } from './workshop/runtime.ts'
import { acceptanceViewport, replayCore, watchCore } from './workshop/touch.ts'

type Screen = { width:number, height:number }
type Phone = { viewport?:Screen, locale?:string }
type Target = ({ source:string, url?:never } | { source?:never, url:string }) & Phone & {
  out?:string, signal?:AbortSignal, timeoutMs?:number
}
type Check = 'core'|'room'|'screen'
type Observation = { check:string, status:'observed'|'passed'|'unverified'|'failed', detail:string }

function local(address:string, websocket=false) {
  const u = new URL(address)
  return !u.username && !u.password && ['localhost','127.0.0.1','[::1]'].includes(u.hostname) &&
    (websocket ? ['ws:','wss:'] : ['http:','https:']).includes(u.protocol)
}
function checkedScreen({width,height}:Screen) {
  if (![width,height].every(x=>Number.isSafeInteger(x) && x>0 && x<=8192))
    throw new Error('视口宽高需为 1 至 8192 的整数')
  return {width,height}
}
function inside(root:string, path:string) {
  const name = relative(root,path)
  return !isAbsolute(name) && name!=='..' && !name.startsWith('..'+sep)
}
export function evidenceRoot(source:string|undefined, path:string) {
  const out=resolve(path)
  // Check the closest existing ancestor before creating anything in a source tree.
  let parent=out
  while (!existsSync(parent)) parent=resolve(parent,'..')
  if (source) {
    const from=realpathSync(source), to=resolve(realpathSync(parent),relative(parent,out))
    if (inside(from,to) && !inside(join(from,'.screenshots'),to)) throw new Error('输出请放到源码外或 .screenshots/ 下')
  }
  mkdirSync(out,{recursive:true})
  return mkdtempSync(join(out,'playtest-'))
}

function tools(browser:Browser, url:string, dir:string, defaults:Phone, observations:Observation[], images:string[]) {
  const pages:Page[]=[]
  let sequence=0
  const observe = (check:string,status:Observation['status'],detail:string) =>
    observations.push({check:safeLine(check),status,detail:safeLine(detail)})
  async function phone({viewport=defaults.viewport,locale=defaults.locale}:Phone={}) {
    const ctx=await browser.newContext({viewport:checkedScreen(viewport!),locale,isMobile:true,hasTouch:true,
      acceptDownloads:false,serviceWorkers:'block'})
    await ctx.route('**/*',route=>local(route.request().url()) ? route.continue() : route.abort())
    await ctx.routeWebSocket('**/*',ws=>{ if(local(ws.url(),true)) ws.connectToServer()
      else void ws.close() })
    const page=await ctx.newPage()
    pages.push(page)
    page.on('popup',p=>void p.close().catch(()=>{}))
    page.on('pageerror',error=>observe('pageerror','observed',error.message))
    return page
  }
  async function visit(page:Page) {
    const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:48000})
    if (!response?.ok() || !local(page.url())) throw new Error('本地页面未成功打开')
    return page
  }
  async function shot(page:Page) {
    const name='frame-'+(++sequence)+'.png'
    images.push(name)
    try { await page.screenshot({path:join(dir,name),timeout:8000}) }
    catch (e) { images.splice(images.indexOf(name),1); throw e }
    return name
  }
  async function ready(page:Page) {
    await visit(page)
    await page.waitForFunction(()=>{
      const stage=document.querySelector('[data-game-stage][data-control-mode="live"]')
      const registry=Reflect.get(window,Symbol.for('seedleap.loopit.game-ready.v1'))
      return Boolean(stage) && registry?.get(document)?.ready===true
    },undefined,{timeout:50000})
  }
  async function together(one:Page) {
    const two=await phone()
    await ready(two)
    const seat=()=>document.querySelector('[data-game-stage][data-control-mode="live"]') &&
      new URL(location.href).searchParams.get('roomId')
    const end=Date.now()+15000
    for (;;) {
      const [a,b]=await Promise.all([one.evaluate(seat),two.evaluate(seat)])
      if (a && a===b) break
      if (Date.now()>end) throw new Error('两台独立手机没有同时进入同一正式局')
      await one.waitForTimeout(200)
    }
    await shot(two)
    observe('room','passed','两个独立浏览器上下文同房')
  }
  async function check(...requested:Check[]) {
    const wanted=new Set(requested)
    if (!wanted.size || [...wanted].some(k=>!['screen','room','core'].includes(k)))
      throw new Error('选择 screen、room 或 core。自定流程可直接使用 phone()')
    const one=await phone()
    const seen=wanted.has('core') ? await watchCore(one) : undefined
    if (seen || wanted.has('room')) await ready(one)
    else await visit(one)
    await shot(one)
    if (wanted.has('screen')) observe('screen','observed','仅截取页面，未据此判定可玩')
    let issue:unknown
    if (wanted.has('room')) try { await together(one) }
    catch (e) { issue=e; observe('room','failed',String(e)) }
    if (seen) {
      const result=await replayCore(one,seen,()=>{})
      await shot(one)
      if (result.core==='verified') observe('core','passed',result.steps+' 步真实触控，首操 '+result.action)
      else { observe('core','unverified',result.problem); issue??=new Error(result.problem) }
    }
    if (issue) throw issue
  }
  return {url,dir,phone,visit,shot,check,observe,pages:()=>pages.filter(p=>!p.isClosed())}
}

export type Playtest = ReturnType<typeof tools>

/** The callback owns the scenario and assertions. A recorded screenshot is not a verdict. */
export async function withPlaytest(options:Target, run:(kit:Playtest)=>Promise<unknown>) {
  if (Boolean(options.url)===Boolean(options.source)) throw new Error('请选择一个源码目录或运行中的本地网址')
  if (options.url && !local(options.url)) throw new Error('只连接本机回环网址')
  const source=options.source && resolve(options.source)
  if (source && !statSync(join(source,'server/dev.mjs'),{throwIfNoEntry:false})?.isFile())
    throw new Error('没有 server/dev.mjs，请自行启动预览并使用 --url')
  const viewport=checkedScreen(options.viewport??acceptanceViewport), locale=options.locale??'zh-CN'
  const digest=source ? digestSource(source) : undefined
  const dir=evidenceRoot(source,options.out??'evidence')
  const start=Date.now()
  const timeoutMs=options.timeoutMs??240000
  const signal=AbortSignal.any([AbortSignal.timeout(timeoutMs),...(options.signal ? [options.signal] : [])])
  const observations:Observation[]=[],images:string[]=[]
  let browser:Browser|undefined,preview:Awaited<ReturnType<typeof launch>>|undefined
  const close=()=>{ void browser?.close().catch(()=>{}) }
  const save=(state:'complete'|'failed',problem?:string)=>{
    const report={schema:'local-playtest/1',state,sourceDigest:digest??null,mode:source?'copy':'url',
      at:new Date(start).toISOString(),elapsedMs:Date.now()-start,viewport,locale,observations,images,problem}
    writeJSON(join(dir,'result.json'),report)
    return {dir,report}
  }
  let kit:Playtest|undefined
  try {
    signal.throwIfAborted()
    if (source && digest) preview=await launch(source,digest,signal)
    const url=preview?.url??options.url!
    if (!local(url)) throw new Error('预览未返回本机地址')
    const channel=process.env.LP_QA_BROWSER || process.env.CONTENT_RSI_V4_BROWSER || 'chrome'
    browser=await chromium.launch({headless:true, args:['--mute-audio'],env:cleanEnv(),
      ...(channel==='bundled'?{}:{channel})})
    signal.addEventListener('abort',close,{once:true})
    signal.throwIfAborted()
    kit=tools(browser,url,dir,{viewport,locale},observations,images)
    let abort:()=>void
    const stopped=new Promise<never>((_,reject)=>{
      abort=()=>reject(signal.reason)
      signal.addEventListener('abort',abort,{once:true})
    })
    try { await Promise.race([run(kit),stopped]) }
    finally { signal.removeEventListener('abort',abort!) }
    signal.throwIfAborted()
    if (source && digest) assertDigest(source,digest)
    if (observations.some(x=>x.status==='failed'||x.status==='unverified')) throw new Error('仍有失败或未验证项')
    return save('complete')
  } catch(error) {
    for (const p of kit?.pages()??[]) await kit!.shot(p).catch(()=>{})
    const reason=safeLine(error instanceof Error?error.message:String(error))
    save('failed',reason)
    throw new Error(reason+'，证据 '+dir)
  } finally {
    signal.removeEventListener('abort',close)
    try { await browser?.close() } finally { await preview?.close() }
  }
}

async function main() {
  const {values:v,positionals}=parseArgs({allowPositionals:true,options:{
    source:{type:'string'},url:{type:'string'},out:{type:'string'},size:{type:'string'},locale:{type:'string'},help:{type:'boolean'}}})
  if (v.help) return console.log('playtest --source work | --url http://127.0.0.1:端口 [--out evidence] [--size 400x580] [--locale zh-CN] screen|core|room ...')
  if (Boolean(v.source)===Boolean(v.url)) throw new Error('请指定 --source 或 --url，二选一')
  const [width,height,...extra]=(v.size??'400x580').split('x').map(Number)
  if (extra.length || !positionals.length || positionals.some(k=>!['core','room','screen'].includes(k)))
    throw new Error('需要有效的视口和至少一项检查。详见 --help')
  const ctrl=new AbortController()
  const stop=()=>ctrl.abort()
  process.once('SIGINT',stop); process.once('SIGTERM',stop)
  try {
    const outcome=await withPlaytest({...(v.source?{source:v.source}:{url:v.url!}),
      viewport:{width,height},locale:v.locale,out:v.out,signal:ctrl.signal},
    kit=>kit.check(...positionals as Check[]))
    console.log(JSON.stringify(outcome))
  } finally { process.off('SIGINT',stop); process.off('SIGTERM',stop) }
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main().catch(error=>{console.error(safeLine(String(error)));process.exitCode=1})
