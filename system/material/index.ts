// material 子命令：把视频提前备成素材。不建档，不调用模型，也还没有接到制作流程。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { browserDown } from '../review/client.ts'
import { recoverLock, withLock } from '../workshop/files.ts'
import { localVideo, reviewLinks } from '../workshop/game.ts'
import { environmentFailure, safeLine, type Report } from '../workshop/runtime.ts'
import { check, flaw, fromFile, fromLink, original } from './capture.ts'
import { idOf, openMaterials, type Material, type Materials } from './store.ts'

const command = 'npm run -s v4 -- material '
// 没取到的隔 5 分钟、15 分钟各再试一次。
const waits = [5,15]

// 清单一行可以是链接、分享文案、CSV 的一行或本地视频路径。同一条视频只存一份。
function add(store:Materials, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{file:{type:'string'}}})
  const from = process.env.INIT_CWD || process.cwd()
  const lines = values.file===undefined ? [] : readFileSync(resolve(from,values.file),'utf8').replace(/^\uFEFF/,'').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  if (!positionals.length && !lines.length) throw new Error('请给出视频链接或本地视频，或用 --file 指定清单')
  const known = new Set(store.list().map(m => m.id)), at = new Date().toISOString()
  const added:string[] = [], skipped:string[] = [], rejected:{input:string, problem:string}[] = []
  for (const [i,raw] of [...positionals,...lines].entries()) {
    const {links,wrong} = reviewLinks(raw)
    for (const [input,problem] of wrong) rejected.push({input,problem})
    const inputs = [...links]
    if (!links.length && !wrong.size) try {
      const path = resolve(from,raw)
      if (!localVideo(path)) throw new Error('没有找到链接或本地视频')
      inputs.push(path)
    } catch (e) { rejected.push({input:raw.slice(0,120),problem:(e as Error).message}) }
    for (const input of inputs) {
      const id = idOf(input)
      if (known.has(id)) { skipped.push(id); continue }
      known.add(id)
      store.save({id,input,...(i>=positionals.length && raw!==input ? {from:raw.slice(0,300)} : {}),addedAt:at,state:'waiting',tries:[],left:waits.length})
      added.push(id)
    }
  }
  if (added.length) store.publish()
  return {added:added.length,items:added,skipped,...(rejected.length ? {rejected} : {}),...(added.length ? {next:command+'run '+added.join(' ')} : {})}
}

// 给了编号就只看、只做这几条。
function pick(store:Materials, ids:string[]) {
  const known = new Set(store.list().map(m => m.id)), missing = ids.filter(id => !known.has(id))
  if (missing.length) throw new Error('素材库里没有 '+missing.join('、')+'，用 material status 查看')
  return (m:Material) => !ids.length || ids.includes(m.id)
}

function status(store:Materials, ids:string[]=[]) {
  const list = store.list().filter(pick(store,ids)), of = (s:Material['state']) => list.filter(m => m.state===s)
  return {dir:store.dir,page:store.page,ready:of('ready').length,waiting:of('waiting').length,failed:of('failed').length,
    items:list.map(({id,input,state,title,duration,check,tries,problem,nextAt}) => ({id,state,title,duration,frames:check?.frames,video:store.video(id),tries:tries.length,
      ...(problem ? {problem} : {}),...(nextAt ? {nextAt:new Date(nextAt).toISOString()} : {}),input}))}
}

// 取一条。画面先放在临时文件夹，检查通过才换成正式的，半成品不会被当成素材。
async function prepare(store:Materials, m:Material, signal:AbortSignal, profile?:string) {
  const dir = store.of(m.id), temp = mkdtempSync(join(dir,'.work-')), started = Date.now(), at = new Date(started).toISOString()
  const seconds = () => Math.round((Date.now()-started)/1000)
  try {
    const {folder,...shot} = await (m.input.startsWith('https:') ? fromLink(m.input,temp,signal,profile) : fromFile(m.input,temp,signal))
    const seen = await check({folder,duration:shot.duration},signal), problem = flaw(shot.duration,seen)
    if (problem) throw new Error(problem)
    for (const name of ['frames','failure.jpg']) rmSync(join(dir,name),{recursive:true,force:true})
    renameSync(folder,join(dir,'frames'))
    for (const name of readdirSync(temp).filter(n => n.startsWith(original+'.'))) renameSync(join(temp,name),join(dir,name))
    const {nextAt:_,problem:__,...kept} = m
    store.save({...kept,...shot,state:'ready',check:seen,readyAt:new Date().toISOString(),tries:[...m.tries,{at,seconds:seconds()}]})
    return undefined
  } catch (e) {
    signal.throwIfAborted()
    const problem = safeLine((e as Error).message ?? String(e))
    // 本机缺工具或浏览器没起来，不算这条视频的问题。
    if (environmentFailure(e) || browserDown(problem)) throw e
    if (existsSync(join(temp,'failure.jpg'))) renameSync(join(temp,'failure.jpg'),join(dir,'failure.jpg'))
    // 网页说视频不存在，再等也不会有。
    const again = m.left>0 && m.input.startsWith('https:') && !/^网页提示：.*不存在/.test(problem)
    store.save({...m,problem,tries:[...m.tries,{at,seconds:seconds(),problem}],
      ...(again ? {left:m.left-1,nextAt:Date.now()+waits[waits.length-m.left]*60000} : {state:'failed',nextAt:undefined})})
    return problem
  } finally { rmSync(temp,{recursive:true,force:true}) }
}

// 每条占一个浏览器窗口，按正常速度播完，所以同时跑几条。全部有结果才结束，中断后再运行会接着做。
export async function work(store:Materials, max:number, signal:AbortSignal, log:Report, opts:{profile?:string, now?:boolean, only?:(m:Material) => boolean}={}) {
  const mine = () => store.list().filter(opts.only ?? (() => true))
  const active = new Map<string,Promise<void>>()
  let broken:unknown
  if (opts.now) for (const m of mine()) if (m.nextAt) store.save({...m,nextAt:undefined})
  while (!signal.aborted && !broken) {
    const left = mine().filter(m => m.state==='waiting' && !active.has(m.id))
    const due = left.filter(m => (m.nextAt ?? 0)<=Date.now()).slice(0,max-active.size)
    for (const m of due) {
      log('开始 '+m.id)
      active.set(m.id,prepare(store,m,signal,opts.profile).then(problem => {
        const now = store.list().find(x => x.id===m.id)!
        log(m.id+' '+(problem ? (now.state==='failed' ? '拿不到：' : '稍后再试：')+problem
          : '可用，全长 '+Math.round(now.duration!)+' 秒，'+now.check!.frames+' 张画面'))
        store.publish()
      }).catch(e => { broken ??= e }).finally(() => active.delete(m.id)))
    }
    if (!active.size && !left.length) break
    const next = Math.min(...left.map(m => m.nextAt ?? Infinity))-Date.now()
    // 有一条做完就提前醒来，不留下计时器拖住退出。
    const nap = new AbortController()
    await Promise.race([...active.values(),sleep(Math.min(60000,Math.max(100,active.size>=max ? 60000 : next)),undefined,{signal:AbortSignal.any([signal,nap.signal])}).catch(() => {})])
    nap.abort()
  }
  await Promise.all(active.values())
  if (broken && !signal.aborted) throw broken
}

async function run(store:Materials, args:string[], signal:AbortSignal, log:Report) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{max:{type:'string'},now:{type:'boolean'}}})
  const max = Number(values.max ?? 4)
  if (!Number.isInteger(max) || max<1 || max>12) throw new Error('--max 需要 1 至 12 的整数')
  const only = pick(store,positionals)
  mkdirSync(store.dir,{recursive:true,mode:0o700})
  try { recoverLock(store.dir) } catch (e) { throw new Error('素材库正在运行。'+(e as Error).message) }
  await withLock(store.dir,async () => {
    // 上次中断留下的半成品。
    for (const m of store.list()) for (const name of readdirSync(store.of(m.id))) if (name.startsWith('.work-')) rmSync(join(store.of(m.id),name),{recursive:true,force:true})
    await work(store,max,signal,log,{now:values.now,only})
    store.publish()
  })
  return status(store,positionals)
}

function retry(store:Materials, ids:string[]) {
  const known = new Map(store.list().map(m => [m.id,m]))
  if (!ids.length) throw new Error('请给出素材编号，用 material status 查看')
  for (const id of ids) if (known.get(id)?.state!=='failed') throw new Error(id+(known.has(id) ? ' 不是拿不到的素材' : ' 不在素材库里'))
  for (const id of ids) store.save({...known.get(id)!,state:'waiting',left:waits.length,nextAt:undefined})
  store.publish()
  return {retry:ids,next:command+'run '+ids.join(' ')}
}

export async function material([verb,...args]:string[], signal:AbortSignal, log:Report):Promise<object> {
  const store = openMaterials()
  if (verb==='add') return add(store,args)
  if (verb==='run') return run(store,args,signal,log)
  if (verb==='retry') return retry(store,args)
  if (verb==='status') return status(store,args)
  throw new Error('material 支持 add、run、status 和 retry，详见 --help')
}
