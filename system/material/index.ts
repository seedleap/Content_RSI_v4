// material 子命令：把视频备成素材，是做游戏的第一步，也可以单独用。不建档，不调用模型。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { browserDown } from '../review/client.ts'
import { recoverLock, withLock } from '../workshop/files.ts'
import { localVideo, reviewLinks } from '../workshop/game.ts'
import { writer } from '../workshop/progress.ts'
import { environmentFailure, safeLine, type Report } from '../workshop/runtime.ts'
import { check, flaw, fromFile, fromLink, original } from './capture.ts'
import { idOf, openMaterials, type Material, type Materials } from './store.ts'

const command = 'npm run -s v4 -- material '
// 没取到的隔 5 分钟、15 分钟各再试一次。
const waits = [5,15]
// 只认网页明确的阻断提示，普通登录按钮不算。
export const stopRetry = /^(?:测评无法观看：)?网页提示：.*(?:不存在|已删除|私密|仅作者可见|登录后|验证)/

// 清单一行可以是链接、分享文案、CSV 的一行或本地视频路径。同一条视频只存一份。
function add(store:Materials, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{file:{type:'string'}}})
  const from = process.env.INIT_CWD || process.cwd()
  const lines = values.file===undefined ? [] : readFileSync(resolve(from,values.file),'utf8').replace(/^\uFEFF/,'').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  if (!positionals.length && !lines.length) throw new Error('请给出视频链接或本地视频，或用 --file 指定清单')
  const known = new Set(store.list().map(m => m.id))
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
      store.save(fresh(input,i>=positionals.length && raw!==input ? raw.slice(0,300) : undefined))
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
    items:list.map(({id,input,state,title,duration,check,size,login,tries,problem,nextAt}) => ({id,state,title,duration,frames:check?.frames,size,video:store.video(id),...(login ? {login} : {}),tries:tries.length,
      ...(problem ? {problem} : {}),...(nextAt ? {nextAt:new Date(nextAt).toISOString()} : {}),input}))}
}

const fresh = (input:string, from?:string):Material =>
  ({id:idOf(input),input,...(from ? {from} : {}),addedAt:new Date().toISOString(),state:'waiting',tries:[],left:waits.length})

// 同一条视频只由一个进程取。别的进程正在取时等它的结果，不重复播放。
async function claim<T>(dir:string, signal:AbortSignal, work:() => Promise<T>):Promise<T> {
  for (let odd = 0;;) {
    const held = writer(dir)
    let mine = false, problem:unknown = new Error('素材的锁信息损坏，请核对 '+dir)
    if (held===undefined) try {
      recoverLock(dir)
      return await withLock(dir,() => { mine = true; return work() })
    } catch (e) { if (mine) throw e; problem = e }
    // 0 是锁刚建好还没写完。查看和上锁之间也可能被别的进程抢先。都是一瞬间的事，一直这样才是真有问题。
    if (!held && ++odd>30) throw problem
    await sleep(held ? 1000 : 200,undefined,{signal})
  }
}

// 取一条，返回取完后的样子。画面先放在临时文件夹，检查通过才换成正式的，半成品不会被当成素材。
// 等锁的时候别的进程已经取过，就用它的结果，不管成没成。
async function prepare(store:Materials, before:Material, signal:AbortSignal, profile?:string):Promise<Material> {
  const dir = store.of(before.id)
  mkdirSync(dir,{recursive:true,mode:0o700})
  return claim(dir,signal,async () => {
    if (!store.get(before.id)) store.save(before)
    const m = store.get(before.id)!
    if (store.reference(m) || m.tries.length>before.tries.length) return m
    // 上次中断留下的半成品。
    for (const name of readdirSync(dir)) if (name.startsWith('.work-')) rmSync(join(dir,name),{recursive:true,force:true})
    const temp = mkdtempSync(join(dir,'.work-')), started = Date.now(), at = new Date(started).toISOString()
    const seconds = () => Math.round((Date.now()-started)/1000)
    const keep = (next:Material) => { store.save(next); return next }
    try {
      const {folder,lowered,...shot} = await (m.input.startsWith('https:') ? fromLink(m.input,temp,signal,profile) : fromFile(m.input,temp,signal))
      const seen = await check({folder,duration:shot.duration},signal), problem = flaw(shot.duration,seen)
      if (problem) throw Object.assign(new Error(problem),{lowered})
      for (const name of ['frames','failure.jpg']) rmSync(join(dir,name),{recursive:true,force:true})
      renameSync(folder,join(dir,'frames'))
      for (const name of readdirSync(temp).filter(n => n.startsWith(original+'.'))) renameSync(join(temp,name),join(dir,name))
      const {nextAt:_,problem:__,...kept} = m
      return keep({...kept,...shot,state:'ready',check:seen,readyAt:new Date().toISOString(),tries:[...m.tries,{at,seconds:seconds(),...(lowered ? {lowered} : {})}]})
    } catch (e) {
      signal.throwIfAborted()
      const problem = safeLine((e as Error).message ?? String(e))
      // 本机缺工具或浏览器没起来，不算这条视频的问题。
      if (environmentFailure(e) || browserDown(problem)) throw e
      if (existsSync(join(temp,'failure.jpg'))) renameSync(join(temp,'failure.jpg'),join(dir,'failure.jpg'))
      const again = m.left>0 && m.input.startsWith('https:') && !stopRetry.test(problem)
      return keep({...m,problem,tries:[...m.tries,{at,seconds:seconds(),problem,...((e as {lowered?:string[]}).lowered ? {lowered:(e as {lowered?:string[]}).lowered} : {})}],
        ...(again ? {state:'waiting',left:m.left-1,nextAt:Date.now()+waits[waits.length-m.left]*60000} : {state:'failed',nextAt:undefined})})
    } finally { rmSync(temp,{recursive:true,force:true}) }
  })
}

// 要用这一条：库里有就直接给，没有就现在取一次，不等自动重试。以前没取到的也再取一次。
export async function obtain(store:Materials, input:string, signal:AbortSignal, profile?:string):Promise<Material> {
  const known = store.get(idOf(input)) ?? fresh(input)
  if (store.reference(known)) return known
  const m = await prepare(store,known,signal,profile)
  store.publish()
  return m
}

// 顺播的每条占一个浏览器窗口，按正常速度播完，所以同时跑几条。全部有结果才结束，中断后再运行会接着做。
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
      active.set(m.id,prepare(store,m,signal,opts.profile).then(now => {
        log(m.id+' '+(now.state==='ready' ? '可用，全长 '+Math.round(now.duration!)+' 秒，'+now.check!.frames+' 张画面'+(now.size ? '，'+now.size : '')+(now.login ? '，登录后可取'+now.login : '')
          : (now.state==='failed' ? '拿不到：' : '稍后再试：')+now.problem))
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
  await work(store,max,signal,log,{now:values.now,only:pick(store,positionals)})
  return status(store,positionals)
}

// 只给批量队列用：备一条就返回，取一次就有结果，什么时候再试由队列定。
async function one(store:Materials, args:string[], signal:AbortSignal) {
  if (args.length!==1) throw new Error('material get 只接受一条链接或一个本地视频')
  const m = await obtain(store,reviewLinks(args[0]).links[0] ?? resolve(args[0]),signal)
  if (m.state!=='ready') process.exitCode = 1
  return status(store,[m.id]).items[0]
}

// 素材编号对应的制作输入：链接照旧，本地视频用库里那份。不是素材编号时原样返回。
export function inputOf(raw:string, store=openMaterials()) {
  const m = /^[a-z]+-[\w-]+$/.test(raw) ? store.get(raw) : undefined
  return !m ? raw : m.input.startsWith('https:') ? m.input : store.video(m.id) ?? m.input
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
  if (verb==='get') return one(store,args,signal)
  throw new Error('material 支持 add、run、status 和 retry，详见 --help')
}
