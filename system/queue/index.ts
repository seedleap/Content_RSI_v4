// queue 子命令。
import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { inputOf } from '../material/index.ts'
import { recoverLock, withLock } from '../workshop/files.ts'
import { localVideo, reviewLink, reviewLinks } from '../workshop/game.ts'
import { latest } from '../release/index.ts'
import { ping } from '../release/reach.ts'
import { isKind } from '../workshop/kind.ts'
import { readGame } from '../workshop/ledger.ts'
import { writer } from '../workshop/progress.ts'
import type { Report } from '../workshop/runtime.ts'
import { readTag } from '../recommend/tag.ts'
import { gauge } from './gauge.ts'
import { ceiling, defaultMax } from './ramp.ts'
import { adopt, local, versionKey } from '../version.ts'
import { createRunner, day, serve, siteOf, strainOf } from './run.ts'
import { openStore, unfinished, type Config, type Item, type Options, type Store, type Wait } from './store.ts'
import type { Trouble } from './upstream.ts'

export const defaultPublish = 5
const defaults = ():Config => ({max:defaultMax,publish:defaultPublish,draw:6,daily:null,memory:32,load:availableParallelism()})
const command = 'npm run -s v4 -- '

function number(name:string, value:string|undefined, min:number, max:number) {
  if (value===undefined) return {}
  const n = Number(value)
  if (!/^\d+$/.test(value) || n<min || n>max) throw new Error('--'+name+' 需要 '+min+' 至 '+max+' 的整数')
  return {[name]:n}
}

// 队列进程一直用启动时的代码。更新仓库后没有重启的，不认识新选项，会照旧处理。
const unknown = {stagingOnly:'不认识仅测试号，会照旧发到正式号',kind:'不认识指定的视频类型，会照旧自己判断'}
function ensureKnows(store:Store, option:keyof typeof unknown) {
  const pid = writer(store.dir)
  if (pid && !store.memory()?.[option]) throw new Error('正在运行的队列（进程 '+pid+'）还是旧版本，'+unknown[option]+'。'+
    '请先用 kill -TERM '+pid+' 停止它，再运行 '+command+'queue run --detach，然后重试。在途制作不受影响')
}

// 作品各用自己的版本，调度器本身用启动时的代码。主目录更新后要重启它才用得上新的调度，不重启也不影响已入队的作品。
function outdated(store:Store) {
  const pid = writer(store.dir), now = pid ? local() : undefined
  return now && store.memory()?.version!==now.id ? {outdated:'正在运行的队列还是更新前的调度。要用新的，先 kill -TERM '+pid+'，再运行 '+command+'queue run --detach，在途制作不受影响'} : {}
}

// 同一条视频的长短链算相同输入。更新前入队的可能还是旧写法。
const same = (input:string) => { try { return reviewLink(input) } catch { return input } }

// 用不了的输入单独列出，其余照常入队。一段文案里有几条链接就加几条。
function add(store:Store, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{file:{type:'string'},
    'local-only':{type:'boolean'},'staging-only':{type:'boolean'},blind:{type:'boolean'},iap:{type:'boolean'},'no-iap':{type:'boolean'},'no-tag':{type:'boolean'},kind:{type:'string'}}})
  if (values.iap && values['no-iap']) throw new Error('--iap 与 --no-iap 只能选一个')
  if (values['local-only'] && values['staging-only']) throw new Error('--local-only 与 --staging-only 只能选一个')
  const {kind} = values
  if (kind!==undefined && !isKind(kind)) throw new Error('--kind 只能是 game 或 non-game')
  if (values['staging-only']) ensureKnows(store,'stagingOnly')
  if (kind) ensureKnows(store,'kind')
  const from = process.env.INIT_CWD || process.cwd()
  const listed = values.file===undefined ? [] : readFileSync(resolve(from,values.file),'utf8').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  const inputs = [...positionals,...listed].map(raw => inputOf(raw))
  if (!inputs.length) throw new Error('请给出测评链接、素材编号或本地视频，或用 --file 指定每行一条的清单')
  const rejected:{input:string, problem:string}[] = []
  const ready = inputs.flatMap(raw => {
    const {links,wrong} = reviewLinks(raw)
    for (const [input,problem] of wrong) rejected.push({input,problem})
    if (links.length || wrong.size) return links
    try {
      const path = resolve(from,raw)
      if (localVideo(path)) return [path]
      throw new Error('没有找到链接或本地视频')
    } catch (e) { rejected.push({input:raw.slice(0,120),problem:(e as Error).message}); return [] }
  })
  if (!ready.length) throw new Error('没有可用的输入。'+rejected.slice(0,5).map(r => r.input+'：'+r.problem).join('；'))
  const options:Options = {...(values['local-only'] ? {localOnly:true} : {}),...(values['staging-only'] ? {stagingOnly:true} : {}),...(values.blind ? {blind:true} : {}),...(values['no-iap'] ? {} : {iap:true}),
    ...(values['no-tag'] ? {noTag:true} : {}),...(kind ? {kind} : {})}
  // 重复执行同一条 add 不会重做，还没做完的相同输入跳过。
  const waiting = store.list().filter(unfinished), pending = new Set(waiting.map(item => same(item.input)))
  // 跳过的条目沿用原来的选择。原来要发正式号的不能当成已经改为仅测试号。
  const both = !options.stagingOnly ? [] : waiting.filter(item => ready.includes(same(item.input)) && !item.options.stagingOnly && !item.options.localOnly)
  if (both.length) throw new Error('条目 '+both.map(item => item.id).join('、')+' 是相同的输入，加入时没有选仅测试号，全部未加入。请先处理原条目')
  const added:string[] = [], skipped:string[] = [], at = new Date().toISOString()
  for (const input of ready) {
    if (pending.has(input)) { skipped.push(input); continue }
    pending.add(input)
    added.push(store.add(input,options,at,process.env[versionKey]).id)
  }
  const running = !!writer(store.dir)
  const version = process.env[versionKey]?.split(':')[1]?.slice(0,7)
  return {added:added.length,items:added,skipped,...(rejected.length ? {rejected} : {}),...(version ? {version} : {}),...outdated(store),running,...(running ? {} : {next:command+'queue run --detach'})}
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
  // 连着看不了而暂缓的网站，waiting 是在等它的条目数，failed 是暂缓后又没看成的次数。
  const sites = Object.entries(memory?.sites ?? {}).map(([site,{reason,failed,nextAt}]) =>
    ({site,reason,failed,nextAt:new Date(nextAt).toISOString(),waiting:of('waiting','preparing').filter(i => !i.material && siteOf(i.input)===site).length}))
  // 视频类型拿不准、先按非游戏类做的，供人事后看。
  const unsure = items.flatMap(i => {
    if (!i.gameId || i.state==='dropped') return []
    try { const {videoKind} = readGame(join(library,i.gameId)); return videoKind?.unsure ? [{item:i.id,gameId:i.gameId,reason:videoKind.reason}] : [] } catch { return [] }
  })
  const clearer = Object.entries(memory?.login ?? {}).filter(([,l]) => l.day===day(now)).map(([site,{level}]) => ({site,level,next:command+'login https://www.'+site+'/'}))
  const counts:Record<string,number> = {}
  for (const i of items) counts[i.state] = (counts[i.state] ?? 0)+1
  return {
    running:!!pid,pid:pid || undefined,...outdated(store),paused:store.paused(),strain:strainOf(g,config),
    publishing:sending(config,memory),
    ...(sites.length ? {sites} : {}),
    ...(memory?.slots ? {slotWaits:Object.entries(memory.slots).map(([slot,{nextAt,probe}]) =>
      ({slot,...(probe ? {probe} : {nextAt:new Date(nextAt).toISOString()})}))} : {}),
    ...(memory?.waits ? {makingPaused:{...(memory.trial?.item ? {probe:memory.trial.item} : {}),reasons:Object.entries(memory.waits).map(([kind,w]) => stopOf(kind as Trouble,w))}} : {}),
    ...(memory?.cover ? {coverPaused:stopOf(memory.cover.kind,memory.cover)} : {}),
    ...(memory?.creator?.problem ? {creator:{problem:memory.creator.problem,nextAt:new Date(memory.creator.nextAt).toISOString()}} : {}),
    // 今天取素材时发现登录后能更清楚的网站。没登录也照常取。
    ...(clearer.length ? {login:clearer} : {}),
    level:memory?.ramp.level,fill:memory?.ramp.fill,...(pid && !store.paused() && memory?.hold ? {hold:memory.hold} : {}),config,machine:{freeGB:Math.round(g.freeGB),load:Math.round(g.load*10)/10},
    counts,submittedToday:items.filter(i => i.publish?.day===day(now)).length,
    // 正在备素材的，备好后才占制作名额。
    ...(of('preparing').length ? {preparing:of('preparing').map(i => ({item:i.id,input:i.input}))} : {}),
    making:of('starting','making').map(i => ({item:i.id,gameId:i.gameId,pid:i.gameId && writer(join(library,i.gameId)) || undefined,minutes:Math.round((now-(i.startedAt ?? now))/60000),usage:i.usage})),
    // 编号在派发前就写进条目，没有建成的不列。
    attention:of('held','failed').map(i => ({item:i.id,gameId:i.gameId && existsSync(join(library,i.gameId)) ? i.gameId : undefined,state:i.state,problem:i.problem,input:i.input,
      next:i.state==='failed' || i.cover || !i.signedAt ? command+'queue retry '+i.id : command+(i.publish ? 'status ' : 'play ')+i.gameId})),
    ...(untagged.length ? {untagged} : {}),
    ...(unsure.length ? {unsure} : {}),
    // 仅测试号已公开，转不转正式号由用户决定，不给 next。
    ...(of('staged').length ? {staged:of('staged').map(i => ({item:i.id,gameId:i.gameId}))} : {}),
    changes:memory?.ramp.history.slice(-5),
    ...(pid || !items.some(unfinished) ? {} : {next:command+'queue run --detach'}),
  }
}

// 制作或封面停着的一条原因。没有 nextAt 的要人先登录，再执行 next。
const stopOf = (kind:Trouble, {at,reason,failed,nextAt}:Wait) => ({kind,at:new Date(at).toISOString(),reason,failed,
  ...(nextAt===undefined ? {next:command+'queue run --detach'} : {nextAt:new Date(nextAt).toISOString()})})

// 现在同时发几款。停发时说明原因、已经试发几次、下次什么时候试，和正在试的条目。
function sending(config:Config, memory:ReturnType<Store['memory']>) {
  const o = memory?.outage, iso = (at:number) => new Date(at).toISOString()
  return {level:o ? 0 : Math.min(config.publish,memory?.send ?? config.publish),
    ...(o ? {paused:{at:iso(o.at),reason:o.reason,failed:o.failed,...(o.login ? {next:command+'queue run --detach'} : {nextAt:iso(o.nextAt)}),...(o.probe ? {probe:o.probe} : {})}} : {})}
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
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{detach:{type:'boolean'},now:{type:'boolean'},
    max:{type:'string'},publish:{type:'string'},draw:{type:'string'},daily:{type:'string'},memory:{type:'string'},load:{type:'string'}}})
  if (positionals.length) throw new Error('queue run 不接受其他参数')
  if (values.now) {
    if (!values.max) throw new Error('--now 需要同时指定 --max 款数')
    const problem = outdated(store).outdated
    if (problem) throw new Error(problem)
  }
  const change = {...number('max',values.max,1,ceiling),...number('publish',values.publish,1,20),...number('draw',values.draw,1,20),
    ...(values.daily==='none' ? {daily:null} : number('daily',values.daily,0,1000)),
    ...number('memory',values.memory,4,1024),...number('load',values.load,1,1024)}
  store.ready()
  store.configure(change)
  if (values.now) store.request({op:'fill',max:Number(values.max)})
  store.unpause()
  // 因上游、网络或账号停着的制作、封面和发布不会一下放开，马上各试一款，成了才逐步加回。
  // 暂缓的网站也马上各试一条。
  const m = store.memory()
  if (m?.outage || m?.waits || m?.cover || Object.keys(m?.sites ?? {}).length) store.request({op:'probe'})
  const active = writer(store.dir)
  if (active) return {running:true,pid:active,config:store.config()}
  if (values.detach) return {running:true,pid:await detach(store),config:store.config(),log:store.log}
  recoverLock(store.dir)
  log('队列开始运行，按 Ctrl+C 停止。在途制作不受影响')
  await withLock(store.dir,() => serve(library,store,signal,log))
  return undefined
}

// 队列在运行时交给它处理，没在运行就当场改。
async function ask(library:string, store:Store, op:'drop'|'retry', args:string[]) {
  const {values,positionals:ids} = parseArgs({args,allowPositionals:true,options:op==='retry' ? {'staging-only':{type:'boolean'},latest:{type:'boolean'}} : {}})
  const stagingOnly = 'staging-only' in values
  const known = new Map(store.list().map(i => [i.id,i]))
  if (!ids.length) throw new Error('请给出队列条目号，用 queue status 查看')
  for (const id of ids) if (!known.has(id)) throw new Error('队列里没有条目 '+id)
  const allowed = op==='drop' ? ['waiting','preparing','starting','making','retry','signed','covering','held','failed'] : ['held','failed','dropped']
  for (const id of ids) if (!allowed.includes(known.get(id)!.state)) throw new Error('条目 '+id+' 当前是 '+known.get(id)!.state+'，不能'+(op==='drop' ? '移出' : '重试'))
  if (stagingOnly) {
    ensureKnows(store,'stagingOnly')
    for (const id of ids) {
      const {options,gameId} = known.get(id)!
      if (options.localOnly) throw new Error('条目 '+id+' 只做本地成品，签收后用 publish 加 --staging-only')
      const dir = gameId && join(library,gameId)
      if (!dir || !existsSync(dir)) continue
      if (latest(dir,'prod')) throw new Error('条目 '+id+' 的正式号已有发布记录，不能改为仅测试号')
      if (readGame(dir).stagingOnly===false) throw new Error('条目 '+id+' 已用 publish --prod 转正式号，要改回请用 publish '+gameId+' --staging-only')
    }
  }
  const version = 'latest' in values ? process.env[versionKey] : undefined
  if ('latest' in values && !version) throw new Error('--latest 要用 npm run -s v4 -- 运行')
  if (version) for (const id of ids) {
    const {gameId} = known.get(id)!, [mark,commit] = version.split(':')
    if (gameId && existsSync(join(library,gameId))) await adopt(join(library,gameId),{id:mark,commit})
  }
  for (const item of ids) store.request({op,item,...(stagingOnly ? {stagingOnly:true as const} : {}),...(version ? {version} : {})})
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
  // 调度器发新作之前用它探路，只读。
  if (verb==='ping' && !args.length) return ping(library,signal)
  if (verb==='drop' || verb==='retry') return ask(library,store,verb,args)
  if (args.length || (verb!=='pause' && verb!=='status')) throw new Error('queue 支持 add、run、pause、status、drop 和 retry，详见 --help')
  if (verb==='pause') store.pause({at:new Date().toISOString(),kind:'user',reason:'人工暂停'})
  return report(library,store)
}
