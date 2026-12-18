import { existsSync } from 'node:fs'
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
import { launchPaths, refreshCatalog } from './trial.ts'
import { noRevision, revise } from './revision.ts'
import { recommend } from './recommend/index.ts'
import { probeReview } from './review/client.ts'
import { login, loginPage } from './review/login.ts'
import { blindExisting, blindStatus } from './blind/standalone.ts'

process.umask(0o077)
const root = resolve(process.env.CONTENT_RSI_V4_GAMES_DIR || join(repo, 'games'))
const help = `Content_RSI_v4 · npm run -s v4 -- <命令>
  make <公开测评链接> [--local-only] [--id game_MMDD_NNNN] [--card 首发实验草稿]
       有首发实验时传 --card，第二轮才注入对应实验配置。
       每次新建一款游戏。接入后另开新会话盲玩，报告交原会话自行决定是否优化，
       验收后默认公开发布到测试号和正式号。
       首个核心操作未经回放证实时只做本地成品，不自动公开。
       --local-only 仅做本地成品。--id 指定未使用的新编号。
  revise <编号> --card 文件 | --plain | --restore | --restore-from 改版编号    准备实验、普通改版或恢复指定改版前的版本
  revise <编号> --reschedule 起点   移动未送审实验窗口并重新验收
  revise <编号> --status | --check | --cancel | --publish   --publish 实际提交原双号
  resume <编号>   制作中断后按原会话、原工作区和已完成阶段续作，沿用原发布模式
  check <编号>    按原编号复验接入完成但未签收的作品，不重做，不发布
  blind <编号> [--status]
       已签收作品单独盲玩：新会话只看画面、竖屏触控，报告交原制作会话自行决定是否优化。
       在同作改版副本上进行，有改动按 revise --check 验收，不发布。中断后再次运行续办。
       --status 只读最近一次盲玩
  status <编号>   查本机制作记录与两端最近回执
  play <编号>     启动本地试玩，按 Ctrl+C 停止
  publish <编号>  公开发布已验收成品或核对上次未决任务。首发前按实机画面让 AI 绘制封面并固定
  cover <编号> <图片路径|--redraw>
       人工更换已固定的封面：指定 2:3 竖版图片，或按实机画面重新绘制。
       只换本机封面，已发布的作品再运行 publish 同步两端。
  recommend (<编号> | --pid <PID>) [--status | --apply [--vv 500]]
       给已上线的正式版申请推荐。默认只做本机预检，--status 查询线上名单，
       --apply 实际写入推荐名单（默认 500 VV）。
  login [网址]    打开工坊浏览器的窗口，人工登录 B 站等测评网站。之后制作在后台沿用这份登录`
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

// 制作中的盲玩：报告、原会话的答复，以及它是否改动了作品。
function blindOf(dir:string, g:Game) {
  const b = g.blind
  if (!b) return undefined
  const file = (name:string) => {
    const path = join(dir,'runs',b.runId,name)
    return existsSync(path) ? path : undefined
  }
  return {status:b.status,thread:b.thread,frames:b.frames,touches:b.touches,changed:b.changed,problem:b.problem,
    report:file('blind.md'),reply:file('reply.md')}
}

// Read receipts separately from the local build. A partial release must never
// turn a good build into a failed production, or an old receipt into a new one.
function summary(dir:string, g:Game) {
  const {gameId,status,current,problem,threadId} = g
  const play = current ? 'npm run -s v4 -- play '+gameId : undefined
  const info = {gameId,status,current,threadId,repairs:g.run.repairs,localOnly:g.localOnly!==false,
    problem,play,resume:hint(dir,g),acceptance:acceptance(g),blind:blindOf(dir,g),...launchPaths(dir,g)}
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
  publication?:string,releases?:ReturnType<typeof summary>['releases'],repairs?:number,cover?:{file:string},acceptance?:ReturnType<typeof acceptance>,
  blind?:ReturnType<typeof blindOf>}) {
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  const {staging,prod} = row.releases ?? {}
  const result = row.url || (row.publication==='live' ? '双号已上线' :
    row.publication==='local-only' ? '本地已验收' : row.publication==='incomplete' ? '发布未完成' : row.status)
  const core = row.acceptance && (row.acceptance.evidence.core==='verified' ? '首个核心操作已回放' : '首个核心操作未证实')
  const blind = row.blind && (row.blind.status==='skipped' ? '未盲玩' : row.blind.changed ? '盲玩后已优化' : '已盲玩')
  console.log([row.gameId,result,core,blind,
    staging && '测试号 '+staging.status,prod && '正式号 '+prod.status,prod?.url ?? staging?.url,
    row.problem,row.play,row.resume,row.cover && '封面 '+row.cover.file].filter(Boolean).join('  '))
}

async function publish(dir:string, g:Game,expiredControl=false) {
  try {
    await autoRelease(dir,g,signal,log,undefined,expiredControl)
    const result = summary(dir,g)
    if (result.publication!=='live') throw new Error(result.problem || '双号回执未对应当前成品，请核对原始回执')
    if(root===join(repo,'games'))refreshCatalog(root,log)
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

const clock = (t:number) => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0')
// 测评在工坊自己的浏览器里观看。调用模型之前先试看：页面能连续播放，抽查的画面不是全黑。
// 看不了就不新建作品、不续作，并给出原因。B 站未登录只提醒，游客也能观看。
async function watchable(url:string) {
  log('试看测评')
  const seen = await probeReview(url,{signal}).catch(e => {
    if(signal.aborted)throw new Error('已取消试看')
    throw new Error('测评无法观看：'+(e instanceof Error ? e.message : String(e)))
  })
  signal.throwIfAborted()
  log('测评可观看：'+[seen.title && '《'+seen.title+'》','全长 '+clock(seen.duration),'抽查画面 '+seen.frames+' 张',
    seen.subtitles?.length && '字幕 '+seen.subtitles.join('、')].filter(Boolean).join('，'))
  if (seen.login===false) log('B 站未登录：只能以游客身份观看，画质受限且可能没有字幕。登录请运行 npm run -s v4 -- login')
}

async function make(value:string, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    'local-only':{type:'boolean'}, id:{type:'string'},card:{type:'string'},
  }})
  if (positionals.length) throw new Error('make 只接受一条公开测评链接')
  const id = values.id
  if (id!==undefined && !newGameId.test(id))
    throw new Error('--id 格式为 game_MMDD_0001 至 game_MMDD_9999')
  // 验收工具缺失或测评看不了时，在调用模型之前停止，不新建作品。
  const url = reviewLink(value)
  installedRoomCheck()
  if(values.card!==undefined && !values.card.trim())throw new Error('缺少实验草稿路径')
  await watchable(url)
  const g = create(root,value,defaultActor,{id,localOnly:values['local-only']===true,card:values.card,blind:true})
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
    noRevision(dir)
    recoverSwitch(dir)
    const g = readGame(dir)
    log('续作 '+g.gameId)
    try {
      if (!g.current) {
        installedRoomCheck()
        // 首轮必须看到测评。之后的回看可选，测评看不了时不拦。
        if (g.run.phase==='create' && !g.prototype && !finished(dir,g,'create')) await watchable(g.url)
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
    noRevision(dir)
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
    noRevision(dir)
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

// 已签收作品单独盲玩，沿用同作改版副本。只读查询不加锁，也不调用模型。
const outcomes:Record<string,string> = {checked:'盲玩后改版已验收',unchanged:'盲玩后原会话未改动',failed:'盲玩后改版验收未通过',
  skipped:'未能盲玩',abandoned:'盲玩已作废',pending:'盲玩未完成'}
function printBlind(row:ReturnType<typeof blindStatus>|{gameId:string,problem:string}) {
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  const r = row as Partial<ReturnType<typeof blindStatus>> & {gameId:string,problem?:string}
  console.log([r.gameId,r.outcome && outcomes[r.outcome],r.report && '报告 '+r.report,r.reply && '答复 '+r.reply,
    r.next && '获授权后公开：'+r.next,r.problem].filter(Boolean).join('  '))
}
async function blind(dir:string, args:string[]) {
  if (args.length>1 || (args.length===1 && args[0]!=='--status')) throw new Error(help)
  if (args[0]==='--status') return printBlind(blindStatus(dir))
  recoverLock(dir)
  await withLock(dir,async () => {
    recoverSwitch(dir)
    try {
      const result = await blindExisting(dir,signal,log)
      if (!['checked','unchanged'].includes(result.outcome) && !signal.aborted) process.exitCode = 1
      printBlind(result)
    } catch (e) {
      if (!signal.aborted) process.exitCode = 1
      let row:Parameters<typeof printBlind>[0] = {gameId:readGame(dir).gameId,problem:message(e)}
      try { row = {...blindStatus(dir),problem:message(e)} } catch { /* no run was started */ }
      printBlind(row)
    }
  })
}

async function recommendation(args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    pid:{type:'string',multiple:true}, status:{type:'boolean'}, apply:{type:'boolean'}, vv:{type:'string'},
  }})
  const {pid,...opts}=values
  if (positionals.length+(pid?.length??0)!==1) throw new Error('recommend 只接受一个游戏编号或 --pid <PID>')
  const r = await recommend(root,pid ? {pid:pid[0]} : {gameId:positionals[0]},opts,signal)
  if (!process.stdout.isTTY) return console.log(JSON.stringify(r))
  const mode = {preflight:'推荐预检通过',status:'推荐查询',apply:'推荐已处理'}[r.mode]
  console.log([r.gameId ?? r.projectId,mode,'本机记录 '+(r.status ?? '无'),r.vv && r.vv+' VV',
    'currentVv' in r && '名单当前 '+(r.currentVv ?? '无此项目')].filter(Boolean).join('  '))
}

// 只在用户要求时运行：窗口供人工登录，登录保存在工坊浏览器的资料目录。
async function signIn(args:string[]) {
  if (args.length>1 || args[0]?.startsWith('-')) throw new Error(help)
  const r = await login(args[0] ?? loginPage,signal,log)
  if (!process.stdout.isTTY) return console.log(JSON.stringify(r))
  console.log(['工坊浏览器',r.bilibili ? 'B 站已登录' : 'B 站未登录',r.profile].join('  '))
}

async function main([command,value,...args]:string[]) {
  if (!command || ['help','--help','-h'].includes(command)) return console.log(help)
  if (command==='recommend') return recommendation(value ? [value,...args] : [])
  if (command==='login') return signIn(value ? [value,...args] : [])
  if (!value || value.startsWith('-')) throw new Error(help)
  if (command==='make') return make(value,args)
  if (command==='revise'){
    const dir=gamePath(root,value)
    if(args.length===1 && args[0]==='--status')return console.log(JSON.stringify(await revise(dir,args,signal,log)))
    recoverLock(dir)
    const result=await withLock(dir,async()=>{
      recoverSwitch(dir)
      return revise(dir,args,signal,log)
    })
    if(args[0]==='--publish' && result.phase==='done' && root===join(repo,'games'))refreshCatalog(root,log)
    return console.log(JSON.stringify(result))
  }
  if (command==='cover') return cover(gamePath(root,value),args)
  if (command==='blind') return blind(gamePath(root,value),args)
  const expiredControl=command==='publish' && args.length===1 && args[0]==='--expired-control'
  if (args.length && !expiredControl || !['status','play','publish','resume','check'].includes(command)) throw new Error(help)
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
    noRevision(dir)
    recoverSwitch(dir)
    print(await publish(dir,readGame(dir),expiredControl))
  })
}

main(process.argv.slice(2)).catch(e=>{
  if (!signal.aborted) process.exitCode = 1
  log(message(e))
})
