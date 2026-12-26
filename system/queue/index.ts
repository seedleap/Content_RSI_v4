// queue 子命令。
import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { recoverLock, withLock } from '../workshop/files.ts'
import { localVideo, reviewLink } from '../workshop/game.ts'
import { writer } from '../workshop/progress.ts'
import type { Report } from '../workshop/runtime.ts'
import { readTag } from '../recommend/tag.ts'
import { gauge } from './gauge.ts'
import { ceiling } from './ramp.ts'
import { createRunner, day, serve, strainOf } from './run.ts'
import { openStore, unfinished, type Config, type Item, type Options, type Store } from './store.ts'

const defaults = ():Config => ({max:ceiling,publish:6,daily:null,memory:32,load:availableParallelism()})
const command = 'npm run -s v4 -- '

function number(name:string, value:string|undefined, min:number, max:number) {
  if (value===undefined) return {}
  const n = Number(value)
  if (!/^\d+$/.test(value) || n<min || n>max) throw new Error('--'+name+' 需要 '+min+' 至 '+max+' 的整数')
  return {[name]:n}
}

// 先核对全部输入再入队。有一条不对就一条也不加，改好后可以整份重来。
function add(store:Store, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{file:{type:'string'},
    'local-only':{type:'boolean'},blind:{type:'boolean'},iap:{type:'boolean'},'no-iap':{type:'boolean'},'no-tag':{type:'boolean'}}})
  if (values.iap && values['no-iap']) throw new Error('--iap 与 --no-iap 只能选一个')
  const from = process.env.INIT_CWD || process.cwd()
  const listed = values.file===undefined ? [] : readFileSync(resolve(from,values.file),'utf8').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  const inputs = [...positionals,...listed]
  if (!inputs.length) throw new Error('请给出测评链接或本地视频，或用 --file 指定每行一条的清单')
  const wrong:string[] = []
  const ready = inputs.flatMap(raw => {
    try {
      const path = /^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : resolve(from,raw)
      return [localVideo(path) ? path : reviewLink(raw)]
    } catch (e) { wrong.push(raw.slice(0,120)+'：'+(e as Error).message); return [] }
  })
  if (wrong.length) throw new Error('有 '+wrong.length+' 条输入不可用，全部未加入。'+wrong.slice(0,5).join('；'))
  const options:Options = {...(values['local-only'] ? {localOnly:true} : {}),...(values.blind ? {blind:true} : {}),...(values['no-iap'] ? {} : {iap:true}),
    ...(values['no-tag'] ? {noTag:true} : {})}
  // 重复执行同一条 add 不会重做，还没做完的相同输入跳过。
  const pending = new Set(store.list().filter(unfinished).map(item => item.input))
  const added:string[] = [], skipped:string[] = [], at = new Date().toISOString()
  for (const input of ready) {
    if (pending.has(input)) { skipped.push(input); continue }
    pending.add(input)
    added.push(store.add(input,options,at).id)
  }
  const running = !!writer(store.dir)
  return {added:added.length,items:added,skipped,running,...(running ? {} : {next:command+'queue run --detach'})}
}

function report(library:string, store:Store) {
  const items = store.list(), config = store.config(), memory = store.memory(), g = gauge(), now = Date.now()
  const of = (...states:Item['state'][]) => items.filter(i => states.includes(i.state))
  const pid = writer(store.dir)
  // 已公开但标签没有登记完的单列，不算待处理的条目，也不影响派发。
  const untagged = of('live').flatMap(i => {
    const tag = i.gameId && readTag(join(library,i.gameId))
    return tag && tag.status!=='synced' ? [{item:i.id,gameId:i.gameId,status:tag.status,problem:tag.problem,next:command+'tag '+i.gameId}] : []
  })
  const counts:Record<string,number> = {}
  for (const i of items) counts[i.state] = (counts[i.state] ?? 0)+1
  return {
    running:!!pid,pid:pid || undefined,paused:store.paused(),strain:strainOf(g,config),
    ...(memory?.coverAt && memory.coverAt>now ? {coverAt:new Date(memory.coverAt).toISOString()} : {}),
    level:memory?.ramp.level,...(pid && !store.paused() && memory?.hold ? {hold:memory.hold} : {}),config,machine:{freeGB:Math.round(g.freeGB),load:Math.round(g.load*10)/10},
    counts,submittedToday:items.filter(i => i.publish?.day===day(now)).length,
    making:of('starting','making').map(i => ({item:i.id,gameId:i.gameId,pid:i.gameId && writer(join(library,i.gameId)) || undefined,minutes:Math.round((now-(i.startedAt ?? now))/60000),usage:i.usage})),
    attention:of('held','failed').map(i => ({item:i.id,gameId:i.gameId,state:i.state,problem:i.problem,input:i.gameId ? undefined : i.input,
      next:i.state==='failed' || i.cover ? command+'queue retry '+i.id : command+(i.publish ? 'status ' : 'play ')+i.gameId})),
    ...(untagged.length ? {untagged} : {}),
    changes:memory?.ramp.history.slice(-5),
    ...(pid || !items.some(unfinished) ? {} : {next:command+'queue run --detach'}),
  }
}

async function detach(store:Store) {
  const out = openSync(store.log,'a',0o600)
  let child
  try {
    child = spawn(process.execPath,[...process.execArgv,process.argv[1],'queue','run'],{detached:true,stdio:['ignore',out,out],windowsHide:true})
  } finally { closeSync(out) }
  let code:number|undefined
  child.once('exit',(status,killed) => { code = killed ? 1 : status ?? 1 })
  child.once('error',() => { code = 1 })
  for (const end = Date.now()+30000; code===undefined && writer(store.dir)!==child.pid && Date.now()<end;) await sleep(50)
  child.unref()
  if (code!==undefined) throw new Error('队列没有启动：'+(store.tail(store.log).at(-1) || '原因未知'))
  return child.pid
}

async function run(library:string, store:Store, args:string[], signal:AbortSignal, log:Report) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{detach:{type:'boolean'},
    max:{type:'string'},publish:{type:'string'},daily:{type:'string'},memory:{type:'string'},load:{type:'string'}}})
  if (positionals.length) throw new Error('queue run 不接受其他参数')
  const change = {...number('max',values.max,1,ceiling),...number('publish',values.publish,1,20),
    ...(values.daily==='none' ? {daily:null} : number('daily',values.daily,0,1000)),
    ...number('memory',values.memory,4,1024),...number('load',values.load,1,1024)}
  store.ready()
  store.configure(change)
  store.unpause()
  const active = writer(store.dir)
  if (active) return {running:true,pid:active,config:store.config()}
  if (values.detach) return {running:true,pid:await detach(store),config:store.config(),log:store.log}
  recoverLock(store.dir)
  log('队列开始运行，按 Ctrl+C 停止。在途制作不受影响')
  await withLock(store.dir,() => serve(library,store,signal,log))
  return undefined
}

// 队列在运行时交给它处理，没在运行就当场改。
async function ask(library:string, store:Store, op:'drop'|'retry', ids:string[]) {
  const known = new Map(store.list().map(i => [i.id,i]))
  if (!ids.length) throw new Error('请给出队列条目号，用 queue status 查看')
  for (const id of ids) if (!known.has(id)) throw new Error('队列里没有条目 '+id)
  const allowed = op==='drop' ? ['waiting','starting','making','retry','signed','covering','held','failed'] : ['held','failed','dropped']
  for (const id of ids) if (!allowed.includes(known.get(id)!.state)) throw new Error('条目 '+id+' 当前是 '+known.get(id)!.state+'，不能'+(op==='drop' ? '移出' : '重试'))
  for (const item of ids) store.request({op,item})
  if (!writer(store.dir)) {
    recoverLock(store.dir)
    await withLock(store.dir,async () => createRunner(library,store,
      {call:async () => ({code:null,stopped:true}),gauge,usage:() => new Map(),now:Date.now,log:() => {}}).requests())
  }
  return {[op]:ids}
}

export async function queue(library:string, [verb,...args]:string[], signal:AbortSignal, log:Report):Promise<object|undefined> {
  const store = openStore(library,defaults())
  if (verb==='add') return add(store,args)
  if (verb==='run') return run(library,store,args,signal,log)
  if (verb==='drop' || verb==='retry') return ask(library,store,verb,args)
  if (args.length || (verb!=='pause' && verb!=='status')) throw new Error('queue 支持 add、run、pause、status、drop 和 retry，详见 --help')
  if (verb==='pause') store.pause({at:new Date().toISOString(),kind:'user',reason:'人工暂停'})
  return report(library,store)
}
