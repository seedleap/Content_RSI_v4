import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { noRevision } from '../revision.ts'
import { gamePath, home, readJSON, recoverLock, withLock, writeJSON } from '../workshop/files.ts'
import { now, readGame } from '../workshop/ledger.ts'
import { configureAccounts, recommendationAccounts } from '../release/accounts.ts'
import { latest, type Receipt } from '../release/index.ts'
import { check, commands, id, parse, regular, verifyReceipt } from '../release/loopit.ts'

type Status = 'pending'|'unknown'|'not_submitted'|'synced'|'already_present'
type View = {version:string; currentVv:number|null; queueHash:string; plannedHash:string}
type Request = {
  gameId?:string; releaseId?:string; projectId:string; build:string; vv:number; status:Status
  requestedAt:string; checkedAt:string; beforeVersion:string; plannedHash:string; queueVersion?:string
}
type Options = {status?:boolean; apply?:boolean; vv?:string}

const exec=promisify(execFile)
const statuses:Status[]=['pending','unknown','not_submitted','synced','already_present']
const problems=new Map([
  ['cloudflare1010','推荐名单访问被拒绝（HTTP 403，Cloudflare 1010），请核对客户端标识与站点访问规则'],
  ['403','推荐名单访问被拒绝（HTTP 403），请核对后台权限与站点访问规则'],
  ['401','推荐名单登录未通过（HTTP 401）'],
  ['429','推荐名单访问受限（HTTP 429），请稍后再查'],
])
// 已确认没有写入名单。其余失败一律视为结果未知。
class NotSubmitted extends Error {}

// 推荐和标签共用仓内客户端，登录留在 Python 进程。
export function adminTool() {
  const {PATH,HOME,LANG,LOOPIT_OPS_DATA_DIR,LOOPIT_PROFILES_DIR,CONTENT_RSI_V4_EXPLORE_CONFIG}=process.env
  const script=process.env.CONTENT_RSI_V4_EXPLORE_TOOL ?? join(import.meta.dirname,'admin.py')
  check(isAbsolute(script) && existsSync(script),'未找到推荐工具，请设置 CONTENT_RSI_V4_EXPLORE_TOOL 的绝对路径')
  const tool=realpathSync(script)
  regular(tool,'推荐工具')
  if(CONTENT_RSI_V4_EXPLORE_CONFIG!==undefined)check(isAbsolute(CONTENT_RSI_V4_EXPLORE_CONFIG),'推荐配置必须是绝对路径')
  const games=process.env.CONTENT_RSI_V4_GAMES_DIR || join(home,'games')
  return {tool,env:{PATH,HOME,LANG,LOOPIT_OPS_DATA_DIR,LOOPIT_PROFILES_DIR,CONTENT_RSI_V4_EXPLORE_CONFIG,
    CONTENT_RSI_V4_GAMES_DIR:resolve(games)}}
}

// 原始名单不离开 Python，这里只拿到名单版本、本项目额度和两份摘要。
function explorer(temp:string, projectId:string, vv:number, signal:AbortSignal) {
  const {tool,env}=adminTool()
  const args=['-I','-B',join(import.meta.dirname,'explore.py'),tool,projectId,String(vv)]
  return async (intent?:Request):Promise<View> => {
    try {
      signal.throwIfAborted()
      const extra=intent ? [intent.beforeVersion,intent.plannedHash] : []
      const {stdout}=await exec('python3',[...args,...extra],{cwd:temp,env,signal,timeout:90_000,killSignal:'SIGKILL',maxBuffer:4096})
      const view=JSON.parse(stdout) as View & {notSubmitted?:boolean, conflict?:boolean, problem?:string}
      const reason=problems.get(view.problem ?? '')
      if(intent && view.notSubmitted===true) throw new NotSubmitted(reason ? reason+'，未写入推荐' :
        view.conflict===true ? '名单版本已变化，未写入推荐，可重新申请' : '名单提交前检查失败，未写入推荐')
      if(reason)throw new NotSubmitted(reason)
      check(typeof view.version==='string' && /^[1-9]\d*$/.test(view.version) &&
        [view.queueHash,view.plannedHash].every(v=>/^[0-9a-f]{64}$/.test(v)) &&
        (view.currentVv===null || (Number.isSafeInteger(view.currentVv) && view.currentVv>0)),'推荐回读无效')
      return view
    } catch(e) {
      if(e instanceof NotSubmitted)throw e
      signal.throwIfAborted()
      throw new Error('推荐名单未能核验，请检查工具、账号、测试项目冲突和名单同步状态')
    }
  }
}

// 按游戏编号申请时，只认与当前验收成品一致的正式回执。
function release(dir:string) {
  const g=readGame(dir)
  const r=latest(dir,'prod')
  check(r?.status==='live' && r.step==='release-status' && r.gameId===g.gameId,'仅已核验上线的本作正式版可申请推荐')
  check(g.status==='ready' && g.current && r.digest===g.current.digest && r.runId===g.current.runId &&
    r.methodId===g.current.methodId,'正式版与当前验收成品不一致')
  const projectId=id(r.projectId,'正式项目编号')
  id(r.taskId,'正式提交编号')
  const staging=latest(dir,'staging')
  check(!staging || (staging.projectId?.toLowerCase()!==projectId.toLowerCase() && staging.profile!==r.profile),
    '正式与测试项目或账号冲突')
  return {r,projectId,releaseId:id(r.releaseId,'正式回执编号'),build:id(r.build,'正式构建号')}
}

function liveBuild(raw:string, projectId:string, receipt?:Receipt) {
  const json=parse(raw), row=(Array.isArray(json) ? json : json?.results ?? json?.games)?.[0]
  const pub=row?.publication
  const taskId=pub?.task_id ?? pub?.taskId ?? row?.task_id ?? row?.taskId ??
    pub?.build_id ?? pub?.buildId ?? row?.build_id ?? row?.buildId
  const live=verifyReceipt(raw,receipt ?? {projectId,taskId:id(taskId,'正式提交编号')})
  const audits=[row,pub].flatMap(p=>[p.audit,p.audit_status,p.audit_state,p.auditStatus,p.auditState])
  check(live.status==='live' && audits.every(a=>a==null || a==='approved'),'正式版本或审核状态未通过复核')
  return live.build
}

// 不依赖游戏档案。只向拥有该项目的正式号查询线上构建。
async function pidBuild(projectId:string, temp:string, signal:AbortSignal) {
  const {homes,binary}=recommendationAccounts()
  for(const home of homes){
    const {call}=commands(home,temp,signal,binary)
    const projects=await call(temp,'projects')
    if(!projects.split('\n').some(line=>line.startsWith(projectId+' '))) continue
    return liveBuild(await call(temp,'release-status','--project',projectId),projectId)
  }
  throw new Error('未在启用的正式号下找到该 PID')
}

export async function recommend(root:string, target:{gameId:string}|{pid:string}, opts:Options, signal:AbortSignal) {
  check(!(opts.status && opts.apply),'--status 与 --apply 不能同时使用')
  check(!opts.status || opts.vv===undefined,'查询不能指定额度')
  if(opts.vv!==undefined)check(/^[1-9]\d{0,9}$/.test(opts.vv) && Number(opts.vv)<=2147483647,'--vv 必须是 1 至 2147483647 的整数')
  const online=opts.apply || opts.status
  let pid:string|undefined, dir:string
  if('pid' in target){
    pid=target.pid.toLowerCase()
    check(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(pid),'--pid 需要完整的项目 UUID')
    if(!online)return {gameId:undefined,projectId:pid,mode:'preflight',vv:Number(opts.vv ?? 500),status:null,externalWrites:0}
    const base=join(root,'.recommendations')
    dir=join(base,pid)
    for(const path of [base,dir]){
      mkdirSync(path,{recursive:true,mode:0o700})
      check(lstatSync(path).isDirectory(),'推荐记录目录异常')
    }
  } else dir=gamePath(root,target.gameId)

  // 查询可能补记回执，和申请共用同一把锁。
  const run=()=>processRequest(dir,pid,opts,signal)
  if(!online)return run()
  recoverLock(dir)
  if(pid && opts.apply){
    // PID 仍独立验证正式归属。与本地匹配时也持有作品锁，避免在途改版串写。
    const bound=readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory() && !d.name.startsWith('.') &&
      existsSync(join(root,d.name,'releases/prod.json')) && latest(join(root,d.name),'prod')?.projectId===pid)
    check(bound.length<=1,'同一项目有多份本地记录，请先核对归属')
    if(bound.length){
      const game=gamePath(root,bound[0].name)
      recoverLock(game)
      return withLock(game,async()=>{
        noRevision(game)
        return withLock(dir,run)
      })
    }
  }
  return withLock(dir,run)
}

// 正式发布和改版签收时已持有作品写锁，直接沿用按编号申请的核验和回执。
export function recommendPublished(dir:string, signal:AbortSignal) {
  return processRequest(dir,undefined,{apply:true},signal)
}

async function processRequest(dir:string, pid:string|undefined, opts:Options, signal:AbortSignal) {
  const temp=opts.apply || opts.status ? mkdtempSync(join(tmpdir(),'Content_RSI_v4-recommend-')) : ''
  try {
    if(opts.apply && !pid)noRevision(dir)
    const {r,projectId,releaseId,build}=pid
      ? {projectId:pid,build:await pidBuild(pid,temp,signal),r:undefined,releaseId:undefined}
      : release(dir)
    const gameId=r?.gameId, label=gameId ?? '--pid '+projectId
    const folder=r ? join(dir,'recommendations') : dir
    const file=join(folder,(releaseId ?? build)+'.json')
    const entry=lstatSync(folder,{throwIfNoEntry:false})
    check(!entry || entry.isDirectory(),'推荐记录目录异常')
    let prev:Request|undefined
    if(lstatSync(file,{throwIfNoEntry:false})){
      regular(file,'推荐记录',65536)
      prev=readJSON<Request>(file)
      check(prev.gameId===gameId && prev.releaseId===releaseId && prev.projectId===projectId &&
        prev.build===build && statuses.includes(prev.status),'推荐记录与正式版不符')
    }
    const vv=Number(opts.vv ?? prev?.vv ?? 500)
    check(Number.isInteger(vv) && vv>0 && vv<=2147483647,'推荐记录额度无效')
    const base={gameId,releaseId,projectId,build,vv}
    const settled=prev?.status==='synced' || prev?.status==='already_present'
    if(!opts.status && prev && prev.status!=='not_submitted'){
      check(settled,'上次申请结果未确认，禁止重复提交。请先用 recommend '+label+' --status 核对')
      check(prev.vv===vv,'本版已有推荐记录，不自动更改额度')
    }
    if(!opts.status && !opts.apply)return {...base,mode:'preflight',status:prev?.status ?? null,externalWrites:0}
    if(opts.apply && settled)return {...base,mode:'apply',status:prev!.status,queueVersion:prev!.queueVersion,externalWrites:0}

    const queue=explorer(temp,projectId,vv,signal)
    if(r){
      // 只有原本就没有测试号回执的旧作，才允许只用正式号核验。
      const {prod,binary}=configureAccounts(dir,{singleProd:true})
      check(prod.profile===r.profile,'正式账号与发布回执不一致')
      const raw=await commands(prod.home,temp,signal,binary).call(temp,'release-status','--project',projectId)
      liveBuild(raw,projectId,r)
    }
    const save=(request:Request)=>{
      mkdirSync(folder,{recursive:true,mode:0o700})
      writeJSON(file,{...request,checkedAt:now()})
      return request
    }
    const before=await queue()
    if(opts.status){
      let current=prev
      // 断线后只在名单版本已变、本项目额度相符且整张名单与计划一致时补记同步。
      if(prev && (prev.status==='pending' || prev.status==='unknown') && before.currentVv===prev.vv &&
        before.version!==prev.beforeVersion && before.queueHash===prev.plannedHash)
        current=save({...prev,status:'synced',queueVersion:before.version})
      return {...base,vv:current?.vv ?? null,mode:'status',status:current?.status ?? null,
        currentVv:before.currentVv,queueVersion:before.version,externalWrites:0}
    }
    const intent:Request={...base,status:'pending',requestedAt:now(),checkedAt:now(),
      beforeVersion:before.version,plannedHash:before.plannedHash}
    if(before.currentVv!==null){
      check(before.currentVv===vv,'名单中已有此项目的其他额度，未改动原有推荐')
      save({...intent,status:'already_present',queueVersion:before.version})
      return {...base,mode:'apply',status:'already_present',queueVersion:before.version,externalWrites:0}
    }
    signal.throwIfAborted()
    save(intent)
    const unknown=(why:string)=>{
      save({...intent,status:'unknown'})
      return new Error(why+'推荐结果未确认，禁止重复提交。请用 recommend '+label+' --status 核对')
    }
    let after:View
    try { after=await queue(intent) }
    catch(e) {
      if(!(e instanceof NotSubmitted))throw unknown('')
      save({...intent,status:'not_submitted'})
      throw e
    }
    if(after.version===before.version || after.queueHash!==intent.plannedHash || after.currentVv!==vv)
      throw unknown('名单回读与预期不符，')
    save({...intent,status:'synced',queueVersion:after.version})
    return {...base,mode:'apply',status:'synced',queueVersion:after.version,externalWrites:1}
  } finally {
    if(temp)rmSync(temp,{recursive:true,force:true})
  }
}
