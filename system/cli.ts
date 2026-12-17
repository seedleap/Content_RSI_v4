import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultActor, finished, resumeCheck, runTurns } from './workshop/codex.ts'
import { gamePath, newGameId, recoverLock, repo, withLock } from './workshop/files.ts'
import { create, reviewLink } from './workshop/game.ts'
import { evidenceOf, heldReason, readGame, recoverSwitch, type Game } from './workshop/ledger.ts'
import { canResume, resumeTurns } from './workshop/resume.ts'
import { installedRoomCheck } from './workshop/roomCheck.ts'
import { safeLine } from './workshop/runtime.ts'
import { autoRelease } from './release/automatic.ts'
import { latest, type Receipt } from './release/index.ts'
import { coverFile, readPin, replaceCover } from './release/pin.ts'
import { recommend } from './recommend/index.ts'
import { chromeEndpoint } from './review/cdp.ts'

process.umask(0o077)
const root = resolve(process.env.CONTENT_RSI_V4_GAMES_DIR || join(repo, 'games'))
const help = `Content_RSI_v4 · npm run -s v4 -- <命令>
  make <公开测评链接> [--local-only] [--id game_MMDD_NNNN]
       每次新建一款游戏，验收后默认公开发布到测试号和正式号。
       首个核心操作未经回放证实时只做本地成品，不自动公开。
       --local-only 仅做本地成品。--id 指定未使用的新编号。
  resume <编号>   制作中断后按原会话、原工作区和已完成阶段续作，沿用原发布模式
  check <编号>    按原编号复验接入完成但未签收的作品，不重做，不发布
  status <编号>   查本机制作记录与两端最近回执
  play <编号>     启动本地试玩，按 Ctrl+C 停止
  publish <编号>  公开发布已验收成品或核对上次未决任务。首发前按实机画面让 AI 绘制封面并固定
  cover <编号> <图片路径|--redraw>
       人工更换已固定的封面：指定 2:3 竖版图片，或按实机画面重新绘制。
       只换本机封面，已发布的作品再运行 publish 同步两端。
  recommend <编号> [--status | --apply [--vv 500]]
       给已上线的正式版申请推荐。默认只做本机预检，--status 查询线上名单，
       --apply 实际写入推荐名单（默认 500 VV）。`
const log = (s:string) => console.error(safeLine(s))
const message = (e:unknown) => e instanceof SyntaxError ? '本机记录解析失败，请核对档案' :
  safeLine(e instanceof Error ? e.message : String(e)).replace(/[\r\n]+/g,' ')
const controller = new AbortController()
const { signal } = controller
for (const event of ['SIGINT','SIGTERM','SIGHUP'] as const)
  process.once(event, () => { process.exitCode = 130; controller.abort() })

function receipt(r?:Receipt) {
  if (!r) return null
  const {status,step,projectId,taskId,digest,coverDigest,checkedAt,diagnostic,dock} = r
  const url = status==='live' && step==='release-status' && projectId
    ? 'https://share.loopit.me/game/'+encodeURIComponent(projectId) : undefined
  return {status,step,projectId,taskId,digest,coverDigest,checkedAt,url,diagnostic,dock}
}

// 区分工坊实测、制作会话自报和尚未验证的范围。旧作品没有证据记录时不列出。
// 精简前签收的证据带 touch 字段，按当时的验收范围列出。
function acceptance(g:Game) {
  const e = evidenceOf(g)
  if (!e) return undefined
  const {digest:_, ...evidence} = e
  const legacy = e.touch!==undefined
  const tool = legacy ? ['构建与房间测试','底座文件未改','官方房间检查','双端进房与昵称','五语首屏无桌面引导','断线练习与回座']
    : ['底座固定文件与原版一致','构建与房间测试','官方房间检查','双端独立进入同一房间']
  const self = [legacy ? 'README 记录的新手引导、音效、三档竖屏与帧率实测' : 'README 记录的玩法、联机、语言、竖屏、触控、引导、音效与性能实测']
  const unverified = legacy ? ['云存档读写与重进','真机与线上弱网'] : ['云存档读写与重进','本作断网恢复','真机与线上弱网']
  if (e.touch==='combo') tool.push('双指组合操作')
  else if (legacy) self.push('单指玩法声明')
  if (e.core==='verified') tool.push('首个核心操作')
  else unverified.unshift('首个核心操作')
  return {evidence,tool,self,unverified}
}

// Read receipts separately from the local build. A partial release must never
// turn a good build into a failed production, or an old receipt into a new one.
function summary(dir:string, g:Game) {
  const {gameId,status,current,problem,threadId} = g
  const play = current ? 'npm run -s v4 -- play '+gameId : undefined
  const info = {gameId,status,current,threadId,repairs:g.run.repairs,localOnly:g.localOnly!==false,
    problem,play,resume:hint(dir,g),acceptance:acceptance(g)}
  try {
    const staging = latest(dir,'staging'), prod = latest(dir,'prod')
    const both = [staging,prod]
    if (both.some(r => r && (r.gameId!==gameId || (r.status==='live' && (!r.taskId || !r.projectId)))))
      throw new Error('回执与当前作品不符或缺少项目、任务信息')
    if (prod && (!staging || prod.profile===staging.profile || prod.projectId===staging.projectId))
      throw new Error('两端账号或项目记录冲突，请核对原始回执')
    // Both accounts must carry the pinned cover. Older games keep their first screenshot.
    const pin = readPin(dir,gameId)
    const coverDigest = pin?.digest ?? staging?.coverDigest
    const cover = pin && {digest:pin.digest,source:pin.source,file:coverFile(dir,pin.digest)}
    const live = current && both.every(r => r?.status==='live' && r.step==='release-status'
      && r.digest===current.digest && r.runId===current.runId && r.methodId===current.methodId
      && r.coverDigest===coverDigest)
    const publication = live ? 'live' : staging || prod ? 'incomplete' : current ? 'local-only' : undefined
    return {...info,cover,publication,releases:{staging:receipt(staging),prod:receipt(prod)}}
  } catch (e) {
    if (!signal.aborted) process.exitCode = 1
    return {...info,publication:'incomplete',problem:message(e),releases:undefined}
  }
}

// Only an unfinished production that resume would accept gets the hint.
function hint(dir:string, g:Game) {
  return !g.current && canResume(dir,g) ? 'npm run -s v4 -- resume '+g.gameId : undefined
}
function failure(dir:string, g:Game, e:unknown) {
  if (!signal.aborted) process.exitCode = 1
  const status = g.status==='blocked' || g.status==='interrupted' ? g.status : 'failed'
  return {gameId:g.gameId,status,repairs:g.run.repairs,localOnly:g.localOnly!==false,problem:message(e),resume:hint(dir,g)}
}

function print(row:{gameId:string,status?:string,url?:string,problem?:string,play?:string,resume?:string,
  publication?:string,releases?:ReturnType<typeof summary>['releases'],repairs?:number,cover?:{file:string},acceptance?:ReturnType<typeof acceptance>}) {
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  const {staging,prod} = row.releases ?? {}
  const result = row.url || (row.publication==='live' ? '双号已上线' :
    row.publication==='local-only' ? '本地已验收' : row.publication==='incomplete' ? '发布未完成' : row.status)
  const core = row.acceptance && (row.acceptance.evidence.core==='verified' ? '首个核心操作已回放' : '首个核心操作未证实')
  console.log([row.gameId,result,core,
    staging && '测试号 '+staging.status,prod && '正式号 '+prod.status,prod?.url ?? staging?.url,
    row.problem,row.play,row.resume,row.cover && '封面 '+row.cover.file].filter(Boolean).join('  '))
}

async function publish(dir:string, g:Game) {
  try {
    await autoRelease(dir,g,signal,log)
    const result = summary(dir,g)
    if (result.publication!=='live') throw new Error(result.problem || '双号回执未对应当前成品，请核对原始回执')
    return result
  } catch (e) {
    if (!signal.aborted) process.exitCode = 1
    return {...summary(dir,g),publication:'incomplete',problem:message(e)}
  }
}

// Records without a saved mode predate it and are never published automatically.
function finish(dir:string, g:Game) {
  if (g.localOnly!==false) return summary(dir,g)
  const held = heldReason(g)
  if (!held) return publish(dir,g)
  const result = summary(dir,g)
  if (result.publication==='live') return result
  if (!signal.aborted) process.exitCode = 1
  return {...result,problem:result.problem || held}
}

async function make(value:string, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    'local-only':{type:'boolean'}, id:{type:'string'},
  }})
  if (positionals.length) throw new Error('make 只接受一条公开测评链接')
  const id = values.id
  if (id!==undefined && !newGameId.test(id))
    throw new Error('--id 格式为 game_MMDD_0001 至 game_MMDD_9999')
  // 验收工具或观看测评的桌面 Chrome 缺失时，在调用模型之前停止，不新建作品。
  reviewLink(value)
  installedRoomCheck()
  await chromeEndpoint()
  const g = create(root,value,defaultActor,{id,localOnly:values['local-only']===true})
  const dir = gamePath(root,g.gameId)
  log(g.gameId)
  try {
    print(await withLock(dir,async () => finish(dir,await runTurns(dir,g,signal,log))))
  } catch (e) {
    print(failure(dir,g,e))
  }
}

// Continue from the last durable stage under the original writer lock. A finished
// build goes straight to the recorded mode, so receipts decide what is left to publish.
async function resume(dir:string) {
  recoverLock(dir)
  await withLock(dir,async () => {
    recoverSwitch(dir)
    const g = readGame(dir)
    log('续作 '+g.gameId)
    try {
      if (!g.current) {
        installedRoomCheck()
        // 首轮必须看到测评。之后的回看可选，Chrome 不可用时不拦。
        if (g.run.phase==='create' && !g.prototype && !finished(dir,g,'create')) await chromeEndpoint()
      }
      print(await finish(dir,g.current ? g : await resumeTurns(dir,g,signal,log)))
    } catch (e) {
      print(failure(dir,g,e))
    }
  })
}

// 只复验原工作副本。作品错误且返修额度未用时由原会话返修一次。成品不自动发布。
async function recheck(dir:string) {
  recoverLock(dir)
  await withLock(dir,async () => {
    recoverSwitch(dir)
    const g = readGame(dir)
    if (g.current) return print(summary(dir,g))
    installedRoomCheck()
    const before = g.updatedAt
    try {
      print(summary(dir,await resumeCheck(dir,g,signal,log)))
    } catch (e) {
      if (!signal.aborted) process.exitCode = 1
      // 复验已开始时以档案记录的原因为准，否则报告拒绝复验的原因。
      const now = readGame(dir)
      const problem = now.updatedAt!==before && now.problem || message(e)
      print({gameId:now.gameId,status:now.status,repairs:now.run.repairs,problem})
    }
  })
}

// Replacing a pinned cover is always an explicit request and never publishes by itself.
async function cover(dir:string, args:string[]) {
  if (args.length!==1 || !args[0] || (args[0].startsWith('-') && args[0]!=='--redraw')) throw new Error(help)
  const choice = args[0]==='--redraw' ? {redraw:true as const}
    : {file:resolve(process.env.INIT_CWD || process.cwd(),args[0])}
  recoverLock(dir)
  await withLock(dir,async () => {
    recoverSwitch(dir)
    const g = readGame(dir)
    try {
      await replaceCover(dir,g,choice,signal,log)
      print(summary(dir,g))
    } catch (e) {
      if (!signal.aborted) process.exitCode = 1
      print({...summary(dir,g),problem:message(e)})
    }
  })
}

// Independent of make/publish. Preflight only reads local records; querying may
// settle a local receipt and applying writes the list, so both take the game lock.
async function recommendation(value:string, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    status:{type:'boolean'}, apply:{type:'boolean'}, vv:{type:'string'},
  }})
  if (positionals.length) throw new Error(help)
  const dir = gamePath(root,value)
  const run = () => recommend(dir,readGame(dir),values,signal)
  if (values.status || values.apply) recoverLock(dir)
  const r = values.status || values.apply ? await withLock(dir,run) : await run()
  if (!process.stdout.isTTY) return console.log(JSON.stringify(r))
  const mode = {preflight:'推荐预检通过',status:'推荐查询',apply:'推荐已处理'}[r.mode]
  console.log([r.gameId,mode,'本机记录 '+(r.status ?? '无'),r.vv && r.vv+' VV',
    'currentVv' in r && '名单当前 '+(r.currentVv ?? '无此项目')].filter(Boolean).join('  '))
}

async function main([command,value,...args]:string[]) {
  if (!command || ['help','--help','-h'].includes(command)) return console.log(help)
  if (!value || value.startsWith('-')) throw new Error(help)
  if (command==='make') return make(value,args)
  if (command==='cover') return cover(gamePath(root,value),args)
  if (command==='recommend') return recommendation(value,args)
  if (args.length || !['status','play','publish','resume','check'].includes(command)) throw new Error(help)
  const dir = gamePath(root,value)
  if (command==='resume') return resume(dir)
  if (command==='status') return print(summary(dir,readGame(dir)))
  if (command==='check') return recheck(dir)
  if (command==='play') {
    const {preview} = await import('./workshop/preview.ts')
    const server = await preview(dir,'current',signal)
    signal.addEventListener('abort',()=>void server.close(),{once:true})
    return print({gameId:value,url:server.url})
  }
  recoverLock(dir)
  await withLock(dir,async () => {
    recoverSwitch(dir)
    print(await publish(dir,readGame(dir)))
  })
}

main(process.argv.slice(2)).catch(e=>{
  if (!signal.aborted) process.exitCode = 1
  log(message(e))
})
