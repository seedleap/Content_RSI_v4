import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Listing } from './listing.ts'
import { CommandFailure, diagnosticOf, keyRefused, notReady, refusedOfficial, repeatableUpload, uncertainUpload, validationDiagnostic, type Diagnostic } from './diagnostics.ts'
import { captureDelivery, inspectInterruption, interrupted, mayRepeat, mayResend, maySubmit, publication, unpublished } from './recovery.ts'
import type { Snapshot } from '../workshop/ledger.ts'
import { heavy } from '../workshop/heavy.ts'
import type { Report } from '../workshop/runtime.ts'
import { assertDigest, copySource, readJSON, writeJSON } from '../workshop/files.ts'
import { check, checkBundle, commands, dockBound, id, parse, project, releasePolicy, verifyReceipt, verifyReleaseLink, publicBeforeRelease, type BuildSource, type Target } from './loopit.ts'
import { releaseTags } from './revs.ts'
import { checkTrialMarker } from '../trial-marker.ts'
import { productionReader, type Readiness } from './readiness.ts'
import { deliveryParent } from './parent.ts'
import { markPassed, passedAt, separable } from './tested.ts'

export type Product = Snapshot & {
  gameId:string; dir:string; candidate?:string; listing?:Listing; listingDigest?:string; cover?:Buffer; coverDigest?:string
}
export type Receipt = Snapshot & {
  gameId:string
  publicationRev?:string; releaseId:string; target:Target; profile:string; projectId?:string; taskId?:string; build?:string; buildSource?:BuildSource
  coverDigest?:string; status:'pending'|'failed'|'unknown'|'live'|'in_review'; step:string; checkedAt:string; liveAt?:string
  baseTaskId?:string|null; deliveryTaskId?:string; listingDigest?:string; diagnostic?:Diagnostic; resumeBlocked?:boolean
  dock?:'ready'|'bound'
  uploadParentTaskId?:string
  priorPublic?:'baseline'|'live'|'in_review'
  expectedRemix?:boolean
  readiness?:Readiness
  // 仅首发。allowed 表示核实平台没有提交后可自动重传，used 表示这次就是重传，repeats 是被重传的那次。
  // resends 是重传过几次，charged 表示已经为“发布命令可能已发出”的失败重传过，这种只有一次。
  repeat?:'allowed'|'used'; repeats?:string; resends?:number; charged?:true
  // 在原交付里立刻再试过的失败。
  retried?:NonNullable<Diagnostic['again']>[]
  // 上次核对时的云端状态。
  observed?:string
}
export function latest(gameDir:string, target:Target) {
  const file=join(gameDir,'releases',target+'.json')
  const entry=lstatSync(file,{throwIfNoEntry:false})
  if(!entry){
    const log=join(gameDir,'releases.jsonl')
    const historyFile=lstatSync(log,{throwIfNoEntry:false})
    if(historyFile){
      check(historyFile.isFile(),'发布记录路径异常')
      const history=readFileSync(log,'utf8').trim().split('\n').filter(Boolean)
      check(!history.some(line=>{const r=parse(line);return r.target===target && r.status!=='failed'}),'已有发布记录但缺少最新回执，请人工核对')
    }
    return
  }
  check(entry.isFile(),'发布回执路径异常')
  const record=readJSON<Receipt>(file)
  check(record.target===target && record.releaseId && record.profile,'发布档案不完整，先核对')
  return record
}

// ready 是首发送审被平台以未就绪拒绝后的等待间隔。idle 是等原交付自然释放时的查询间隔，最多等 idleMs。
// 平台在原交付闲置 30 分钟后释放项目，默认多留 10 分钟。
// upload 是直传断线后在原交付里再试的间隔，几个就试几次。
export type Pace={ready:readonly number[];idle:readonly number[];idleMs:number;upload:readonly number[]}
export const pace:Pace={ready:[3000,5000,10_000,15_000,20_000,...Array<number>(8).fill(30_000)],
  idle:[15_000,45_000,120_000],idleMs:40*60_000,upload:[5000,20_000]}

const visibleOrReady=(r:Readiness)=>r.stage==='ready'||r.stage==='already_visible'

// 仅在作品写锁下调用。所有外部写入前先落盘，重启只检查已有任务。
export async function publishTarget(product:Product, target:Target, account:{home:string;profile:string;accountId?:string;removeRefused?:()=>boolean},
  binary:string|undefined, signal:AbortSignal, report:Report, waitMs:number, refresh:boolean, tools=commands,
  opts?:{singleProd?:boolean;pace?:Partial<Pace>},reader=tools===commands?productionReader:undefined) {
  const {dir:gameDir,gameId,digest,runId,methodId,listing,listingDigest,cover,coverDigest}=product
  const {home,profile}=account
  const singleProd=!!opts?.singleProd && target==='prod'
  const waits:Pace={...pace,...opts?.pace}
  const dir=join(gameDir,'releases')
  const file=join(dir,target+'.json')
  const log=join(gameDir,'releases.jsonl')
  check(!lstatSync(log,{throwIfNoEntry:false})?.isSymbolicLink(),'发布记录路径异常')
  const prev=latest(gameDir,target)
  if(!singleProd || !prev)check(listing && listingDigest && cover && coverDigest,'缺少发布文案或封面')
  const other=singleProd?undefined:latest(gameDir,target==='staging'?'prod':'staging')
  const requested=prev?.projectId
  const input=product.candidate ?? join(gameDir,'current')
  const needsDock=existsSync(join(input,'backend/src/handler.ts'))
  if(target==='prod' && !singleProd)check(other?.status==='live' && other.digest===digest && other.coverDigest===coverDigest &&
    other.listingDigest===listingDigest && other.gameId===gameId && other.profile!==profile,'测试号未确认公开，禁止正式发布')
  // The pinned cover is part of the released version. Replacing it means a new delivery.
  const same=!!prev && prev.digest===digest && (prev.coverDigest??'')===(coverDigest??'')
  if(prev){
    check(prev.profile===profile && prev.gameId===gameId,'账号或作品与回执不符')
    check(requested && (!other?.projectId || requested!==other.projectId),'测试与正式项目不能相同')
    check(prev.status==='live' || (prev.coverDigest??'')===(coverDigest??''),'上次发布未决且封面已更换，请人工核对')
    if(needsDock && prev.digest===digest && !mayRepeat(prev) && (prev.taskId || prev.step==='publish'))
      check(prev.dock==='bound','原任务未确认 Dock 绑定，请核对原始回执')
    if(prev.status==='live' && same && !refresh)return prev
  }
  // An update can have a staging release, cover and listing and still be awaiting delivery on prod.
  const probe=target==='prod' && prev?.status==='live' && product.candidate &&
    account.accountId && account.accountId!=='explicit' && reader
      ?await reader(account.accountId,profile,binary):undefined
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-release-')))
  const source=join(temp,'game')
  function append(state:Receipt) {
    appendFileSync(log,JSON.stringify(state)+'\n',{mode:0o600,flush:true})
  }
  // 最新状态先原子落盘。进程意外退出后，pending 和 unknown 同样禁止再次发送。
  function save(state:Receipt, final=false) {
    state.checkedAt=new Date().toISOString()
    writeJSON(file,state)
    if(final) append(state)
    return state
  }
  async function confirm(state:Receipt, call:ReturnType<typeof commands>['call']) {
    const until=Date.now()+waitMs
    while(true){
      const raw=await call(temp,'release-status','--project',state.projectId!)
      const result=verifyReceipt(raw,state,state.expectedRemix)
      state=save({...state,...result,step:'release-status',diagnostic:undefined},true)
      if(result.status==='live'||Date.now()>=until)return state
      report('正在审核，只查询原任务，不重复提交')
      await sleep(Math.min(15_000,Math.max(0,until-Date.now())),undefined,{signal})
    }
  }
  const stagedCover=join(temp,'cover.png')
  type Call=ReturnType<typeof commands>['call']
  async function submit(state:Receipt,call:Call) {
    // The Creator CLI reads this binding when --project is omitted. Only the just-committed task is eligible.
    verifyReleaseLink(source,state)
    state.expectedRemix=releasePolicy.allowRemix
    if(prev?.status==='live' && product.candidate && (probe || (singleProd && !cover && !listing))){
      // Read only until the exact production delivery and public baseline are confirmed.
      state.step='release-preflight'
      // 续办时先清掉上次的查询结果，本次查询自身失败不会被说成未就绪。
      delete state.readiness
      save(state)
      if(probe){
        const readiness=state.readiness=await probe(state,signal)
        save(state)
        report('原交付只读核实 '+readiness.stage+'，'+readiness.observations.length+' 次，'+readiness.waitedMs+' ms')
        check(visibleOrReady(readiness),'原交付尚未证实就绪，未调用 release')
      }
      const read=()=>call(temp,'release-status','--project',state.projectId!)
      const raw=await read().catch(async err=>{
        if(signal.aborted || !['network','timeout'].includes(diagnosticOf(err)?.reason??''))throw err
        return read() // bounded read-only check, never retry release
      })
      state.priorPublic=publicBeforeRelease(raw,prev,state)
      check(state.readiness?.stage!=='already_visible'||state.priorPublic!=='baseline','发布状态前后不符，未调用 release')
      if(state.priorPublic!=='baseline'){
        report('平台已记录本次任务，只复核原任务，不再送审')
        state.step='release-status'
        save(state)
        return await confirm(state,call)
      }
      verifyReleaseLink(source,state)
    }
    const releaseArgs=['--visibility',releasePolicy.visibility,'--allow-remix',String(releasePolicy.allowRemix)]
    if(listing?.description)releaseArgs.push('--description',listing.description)
    if(cover)releaseArgs.push('--cover',stagedCover)
    let receipt:string
    for(let turn=0;;turn++){
      // Persist before sending. From here a lost reply can only be resolved by status.
      signal.throwIfAborted()
      state.step='release'
      delete state.diagnostic
      save(state)
      try { receipt=await call(source,'release',...releaseArgs); break }
      catch(e) {
        // 上传刚提交时，平台可能还没更新任务状态或备好产物。它在写入前就拒绝，所以只重新送审这一个任务。
        const refusal=diagnosticOf(e)
        if(state.baseTaskId!==null||!notReady(refusal)||turn>=waits.ready.length)throw e
        state.diagnostic=refusal
        save(state)
        report('平台尚未就绪（'+refusal!.releaseResult!.blockReason+'），稍后只重新送审原任务')
        await sleep(waits.ready[turn],undefined,{signal}).catch(()=>{throw e})
      }
    }
    const result=verifyReceipt(receipt,state,state.expectedRemix)
    state.build=result.build
    state.buildSource=result.buildSource
    state.step='release-status'
    save(state)
    return await confirm(state,call)
  }
  // 记下失败并返回给人看的原因。能否接着办只看回执，不看这段文字。
  function uncertain(state:Receipt,e:unknown) {
    state.status='unknown'
    state.diagnostic=diagnosticOf(e)??validationDiagnostic(state.step,e)
    if(interrupted(state)){
      captureDelivery(source,state)
      if(state.baseTaskId===null && !state.resumeBlocked && repeatableUpload(state.diagnostic) && mayResend(state))state.repeat='allowed'
      // Never use recovery to override a rejected upload or a local validation failure.
      if(!uncertainUpload(state.diagnostic))state.resumeBlocked=true
    }
    save(state,true)
    if(state.step==='release-preflight' && state.readiness && !visibleOrReady(state.readiness))
      return new Error('原交付尚未证实就绪（'+state.readiness.stage+'），未调用 release。请核原任务，不要重复上传。')
    const reason=diagnosticOf(e) ? (e as Error).message :
      (state.diagnostic.detail ? state.diagnostic.detail+'。' : '')+'请先核对平台记录。'
    if(maySubmit(state))return new Error('平台尚未就绪，本次没有送审。再次运行 publish 会继续送审原任务，不重新上传。'+reason)
    if(state.diagnostic.unsent)return new Error(state.step+' 停在本机检查，部署请求没有发出。'+reason)
    return new Error(state.step+' 阶段未确认，禁止自动重发。'+reason)
  }
  // 每次都从空目录开始，重传不沿用上一次的构建和绑定。
  function reset() {
    rmSync(source,{recursive:true,force:true})
    mkdirSync(source)
  }
  function bind(projectId:string, taskId:string|null) {
    const folder=join(source,'.loopit','local')
    mkdirSync(folder,{recursive:true})
    writeJSON(join(folder,'project.json'),{project_id:projectId,base_task_id:taskId})
  }
  try {
    const tags=releaseTags(digest,runId)
    const {build,call:invoke}=tools(home,temp,signal,binary,tags,{report,...(singleProd?{optionalServer:true}:{})})
    const call:Call=async(...args)=>{
      try { return await invoke(...args) }
      catch(e) {
        if(target==='prod' && account.removeRefused && e instanceof CommandFailure && keyRefused(e.diagnostic)){
          // 账号失效只影响本作，不再用同一把 Key 续传，也不改绑其他号。
          const note=refusedOfficial+(account.removeRefused() ? '，已从号池删除' : '，未能从号池删除，请核对账号配置')
          e.diagnostic.rejected=true
          e.diagnostic.detail=note
          e.message=note+'。'+e.message
        }
        throw e
      }
    }
    // 只对平台已在写入前拒绝、且至今仍未公开的首发再送审，其余只查询原任务。
    const refused=!!prev && same && maySubmit(prev) &&
      publication(await call(temp,'release-status','--project',prev.projectId!),prev)==='draft'
    if(prev && same && prev.taskId && !refused)return await confirm(prev,call)
    if(cover)writeFileSync(stagedCover,cover,{mode:0o600,flag:'wx'})
    // 上传已经提交，只送审。
    async function proceed(r:Receipt, taskId:string) {
      check(!needsDock || r.dock==='bound','原任务未确认 Dock 绑定，请核对原始回执')
      reset()
      bind(r.projectId!,taskId)
      const state:Receipt={...r,taskId,diagnostic:undefined,observed:undefined,status:'pending'}
      try { return await submit(state,call) }
      catch(e) { throw uncertain(state,e) }
    }
    // 只读核对中断的上传。首发可以等原交付自然释放，这里从不取消交付。
    async function recover(r:Receipt):Promise<Receipt> {
      const repeat=mayRepeat(r)
      check(interrupted(r) && (repeat || (r.step==='publish' && !r.resumeBlocked &&
        r.deliveryTaskId && r.baseTaskId!==undefined && r.baseTaskId!==r.deliveryTaskId)),
        r.repeat==='used' ? '已自动重传过一次，结果仍未确认，禁止自动重发，请人工核对' : '上次提交结果未确认，禁止自动重发，请人工核对')
      check(!repeat || (r.digest===digest && r.coverDigest===coverDigest && r.listingDigest===listingDigest),'上次上传未决且成品已变，请人工核对')
      const until=Date.now()+(repeat ? waits.idleMs : 0)
      let result:Awaited<ReturnType<typeof inspectInterruption>>|undefined
      for(let turn=0;;turn++){
        try { result=await inspectInterruption(temp,log,r,call) }
        catch(e) {
          // 等待期间某次没读到不算结论，到时限仍读不到就停。
          const d=diagnosticOf(e)
          if(signal.aborted || !d || d.detail?.startsWith(refusedOfficial) || Date.now()>=until)throw e
          result=undefined
        }
        if((result && result.state!=='busy') || Date.now()>=until)break
        if(!turn)report('原交付还占用着项目，只读等待平台释放，最多 '+Math.ceil(waits.idleMs/60_000)+' 分钟，不取消')
        await sleep(Math.min(waits.idle[Math.min(turn,waits.idle.length-1)],Math.max(0,until-Date.now())),undefined,{signal})
      }
      const state=result!.state
      if(state==='committed')return await proceed(r,id(r.deliveryTaskId,'原交付任务号'))
      if(repeat)save({...r,observed:state})
      check(!repeat || state!=='busy','原交付仍占用项目，没有重传也没有取消。稍后再运行 publish，核实平台已释放且没有提交后会自动重传')
      check(repeat && state==='unchanged' && result!.evidence,'云端未确认本次交付已提交且未送审，停止续办（'+state+'）')
      report('已核实原项目空闲且没有提交，把同一成品自动重传')
      return await deliver(r)
    }
    // from 是要重传的首发回执，沿用它的项目。
    async function deliver(from?:Receipt):Promise<Receipt> {
      const existing=from?.projectId??requested
      const state:Receipt={publicationRev:tags?.VITE_RSI_PUBLICATION_REV,releaseId:randomUUID(),gameId,runId,methodId,target,digest,coverDigest,listingDigest,
        profile,projectId:existing,step:'build',status:'pending',checkedAt:'',...(from ? {repeat:'used' as const,repeats:from.releaseId,resends:(from.resends??0)+1,
          ...(from.charged || !unpublished(from) ? {charged:true as const} : {})} : {})}
      const base=prev?.taskId
      try {
        reset()
        copySource(input,source)
        assertDigest(source,digest)
        const shared=separable(source), before=shared ? passedAt(gameDir,product) : undefined
        if(before)report('沿用本成品 '+before+' 通过的类型检查和测试，只重新构建')
        await heavy(dirname(gameDir),signal,report,()=>build(source,!!before))
        checkTrialMarker(source,tags)
        if(tags && existsSync(join(source,'src/events.ts')))checkBundle(source,[tags.VITE_RSI_PUBLICATION_REV])
        assertDigest(source,digest)
        check(!lstatSync(join(source,'.loopit'),{throwIfNoEntry:false}),'构建后存在意外的项目绑定')
        if(shared && !before)markPassed(gameDir,product)
      } catch(e) {
        // 此时尚未向平台写入。只追加失败事件，不覆盖上一版绑定。
        append({...state,status:'failed',checkedAt:new Date().toISOString(),diagnostic:diagnosticOf(e)??validationDiagnostic(state.step,e)})
        throw e
      }
      if(product.candidate){
        check(prev?.status==='live' && requested && base,'原项目绑定不完整')
        const current=verifyReceipt(await call(temp,'release-status','--project',requested),prev)
        check(current.status==='live','原项目已有待审版本，停止改版')
      }
      const parent=target==='prod' && prev && product.candidate
        ?await deliveryParent(product,prev,probe,signal):undefined
      if(parent)state.uploadParentTaskId=parent
      state.baseTaskId=base??null
      state.step='link'
      save(state)
      // 停在本机检查时部署请求还没发出，在原交付里再试一次是安全的，整次交付只有这一次机会。
      // 类型检查没跑完都可以再试。Creator 重新安装构建失败只在首发时再试，改版仍交给人。
      let spare=true
      // 首发另有两种可以立刻再试：直传断线时发布命令还没发出，Creator 只补传缺的文件；
      // 本机等超时的部署可能已经登记，但同一构建重复登记是安全的，做完的构建也会沿用。
      const cuts=[...waits.upload]
      let patient=true
      const again=(d:Diagnostic|undefined):{gap:number,why:string}|undefined=>{
        if(d?.again && state.baseTaskId!==null)return
        if(d?.again==='upload' && cuts.length)return {gap:cuts.shift()!,why:'传文件时断线，发布命令没有发出'}
        if(d?.again==='wait' && patient){ patient=false; return {gap:0,why:'在本机等 Creator 回应超时'} }
        if(spare && ((d?.unsent==='typecheck' && !d.rejected) || (d?.unsent==='build' && state.baseTaskId===null))){
          spare=false
          return {gap:0,why:'停在本机检查，部署请求没有发出'}
        }
      }
      const attempt=async(step:string)=>{
        for(;;){
          try { return await call(source,step) }
          catch(e) {
            const d=diagnosticOf(e), next=signal.aborted ? undefined : again(d)
            if(!next)throw e
            // 项目、交付和成品都没有变才接着试。交付记录不在时 Creator 会另开一笔，也不能试。
            captureDelivery(source,state)
            if(state.resumeBlocked || (d!.again && !(state.deliveryTaskId && existsSync(join(source,'.loopit/local/delivery.json')))))throw e
            if(d!.again){
              try { assertDigest(input,digest) } catch { throw e }
              state.retried=[...(state.retried??[]),d!.again]
            }
            save(state)
            report(step+' '+next.why+'，在原交付里再试一次')
            if(next.gap)await sleep(next.gap,undefined,{signal}).catch(()=>{throw e})
          }
        }
      }
      try {
        if(existing)bind(existing,parent??base??null)
        else {
          check(listing,'新建项目必须提供英文标题和简介')
          await call(source,'link','--new',listing.title)
          state.projectId=project(source).projectId
          check(state.projectId!==other?.projectId,'新项目与另一环境冲突')
        }
        // Creator 0.2.19 shares one delivery across both backends and the client upload.
        let dockUrl:string|undefined
        for(const step of needsDock ? ['deploy-colyseus','deploy-dock'] : ['deploy-colyseus']){
          state.step=step
          save(state)
          const result=parse(await attempt(step))
          const details=result.deployment
          const dock=step==='deploy-dock'
          check(result.kind===(dock?'game.dock':'game.colyseus') && result.status===(dock?'ready':'registered') &&
            details?.deployed===true,'Creator 部署回执无效')
          check(result.projectId===state.projectId && details.projectId===state.projectId,'部署后项目发生变化')
          captureDelivery(source,state)
          check(!state.resumeBlocked && state.deliveryTaskId && details.taskId===state.deliveryTaskId &&
            existsSync(join(source,'.loopit/local/delivery.json')),'部署后交付记录或基线不符')
          if(dock){
            check(details.healthFingerprint && typeof details.functionUrl==='string' && details.functionUrl,'Dock 部署未就绪')
            dockUrl=details.functionUrl
            state.dock='ready'
          }
        }
        state.step='publish'
        save(state)
        const uploaded=parse(await attempt('publish').finally(()=>{
          // The upload response can be lost after Creator writes the binding.
          if(dockUrl && dockBound(source,state.projectId!,dockUrl))state.dock='bound'
        }))
        check(uploaded.kind==='game.publication' && uploaded.status==='published' && uploaded.projectId===state.projectId,'上传失败')
        check(!needsDock || state.dock==='bound','Dock 绑定与本次部署不符')
        check(uploaded.descriptionDoc?.status!=='missing','平台未识别玩法说明')
        check(!uploaded.runtimeBootstrap||['ok','present'].includes(uploaded.runtimeBootstrap.status),'缺少 Loopit Runtime')
        check(!existsSync(join(source,'.loopit/local/delivery.json')),'上传尚未提交')
        const committed=project(source)
        check(committed.projectId===state.projectId && committed.taskId && committed.taskId!==base && committed.taskId!==parent,'上传后提交版本未更新或项目不符')
        check(committed.taskId===state.deliveryTaskId,'交付任务与提交不符')
        const reported=uploaded.task_id??uploaded.taskId
        if(reported!=null) check(reported===committed.taskId,'上传任务不符')
        const buildId=uploaded.build_id??uploaded.buildId
        if(buildId!=null) {
          state.build=id(buildId,'上传构建号')
          state.buildSource='upload'
        }
        state.taskId=committed.taskId
        return await submit(state,call)
      } catch(e) {
        const failed=uncertain(state,e)
        // 一条命令最多重传一次，再失败就留给下一次。
        if(signal.aborted || from || !mayRepeat(state))throw failed
        report(failed.message)
        try { return await recover(state) }
        catch(next) { throw new Error(failed.message+' 自动核对后：'+(next instanceof Error ? next.message : String(next))) }
      }
    }
    if(!prev || prev.status==='live')return await deliver()
    return refused ? await proceed(prev,id(prev.taskId,'原任务号')) : await recover(prev)
  } finally {
    rmSync(temp,{recursive:true,force:true})
  }
}
