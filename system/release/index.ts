import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Listing } from './listing.ts'
import { diagnosticOf, uncertainUpload, validationDiagnostic, type Diagnostic } from './diagnostics.ts'
import { captureDelivery, inspectInterruption, interrupted } from './recovery.ts'
import type { Snapshot } from '../workshop/ledger.ts'
import { heavy } from '../workshop/heavy.ts'
import type { Report } from '../workshop/runtime.ts'
import { assertDigest, copySource, readJSON, writeJSON } from '../workshop/files.ts'
import { check, checkBundle, commands, dockBound, id, parse, project, verifyReceipt, verifyReleaseLink, publicBeforeRelease, type BuildSource, type Target } from './loopit.ts'
import { releaseTags } from './revs.ts'
import { checkTrialMarker } from '../trial-marker.ts'
import { productionReader, type Readiness } from './readiness.ts'
import { deliveryParent } from './parent.ts'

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
  readiness?:Readiness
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

const visibleOrReady=(r:Readiness)=>r.stage==='ready'||r.stage==='already_visible'

// 仅在作品写锁下调用。所有外部写入前先落盘，重启只检查已有任务。
export async function publishTarget(product:Product, target:Target, account:{home:string;profile:string;accountId?:string},
  binary:string|undefined, signal:AbortSignal, report:Report, waitMs:number, refresh:boolean, tools=commands,
  opts?:{singleProd?:boolean},reader=tools===commands?productionReader:undefined) {
  const {dir:gameDir,gameId,digest,runId,methodId,listing,listingDigest,cover,coverDigest}=product
  const {home,profile}=account
  const singleProd=!!opts?.singleProd && target==='prod'
  if(!singleProd)check(listing && listingDigest && cover && coverDigest,'缺少发布文案或封面')
  const dir=join(gameDir,'releases')
  const file=join(dir,target+'.json')
  const log=join(gameDir,'releases.jsonl')
  check(!lstatSync(log,{throwIfNoEntry:false})?.isSymbolicLink(),'发布记录路径异常')
  const prev=latest(gameDir,target)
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
    if(needsDock && prev.digest===digest && (prev.taskId || prev.step==='publish'))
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
      const result=verifyReceipt(raw,state)
      state=save({...state,...result,step:'release-status',diagnostic:undefined},true)
      if(result.status==='live'||Date.now()>=until)return state
      report('正在审核，只查询原任务，不重复提交')
      await sleep(Math.min(15_000,Math.max(0,until-Date.now())),undefined,{signal})
    }
  }
  const stagedCover=join(temp,'cover.png')
  async function submit(state:Receipt,call:ReturnType<typeof commands>['call']) {
    // The Creator CLI reads this binding when --project is omitted. Only the just-committed task is eligible.
    verifyReleaseLink(source,state)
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
    // Persist before sending. From here a lost reply can only be resolved by status.
    signal.throwIfAborted()
    state.step='release'
    save(state)
    const releaseArgs=['--visibility','public','--allow-remix','false']
    if(listing?.description)releaseArgs.push('--description',listing.description)
    if(cover)releaseArgs.push('--cover',stagedCover)
    const receipt=await call(source,'release',...releaseArgs)
    const result=verifyReceipt(receipt,state)
    state.build=result.build
    state.buildSource=result.buildSource
    state.step='release-status'
    save(state)
    return await confirm(state,call)
  }
  function uncertain(state:Receipt,e:unknown):never {
    state.status='unknown'
    state.diagnostic=diagnosticOf(e)??validationDiagnostic(state.step,e)
    if(interrupted(state)){
      captureDelivery(source,state)
      // Never use recovery to override a rejected upload or a local validation failure.
      if(!uncertainUpload(state.diagnostic))state.resumeBlocked=true
    }
    save(state,true)
    if(state.step==='release-preflight' && state.readiness && !visibleOrReady(state.readiness))
      throw new Error('原交付尚未证实就绪（'+state.readiness.stage+'），未调用 release。请核原任务，不要重复上传。')
    throw new Error(state.step+' 阶段未确认，禁止自动重发。'+(diagnosticOf(e) ? (e as Error).message :
      (state.diagnostic.detail ? state.diagnostic.detail+'。' : '')+'请先核对平台记录。'))
  }
  try {
    const tags=releaseTags(digest,runId)
    const {build,call}=tools(home,temp,signal,binary,tags,singleProd?{optionalServer:true}:undefined)
    if(prev && same && prev.taskId)return await confirm(prev,call)
    mkdirSync(source)
    if(cover)writeFileSync(stagedCover,cover,{mode:0o600,flag:'wx'})
    if(prev && prev.status!=='live') {
      check(interrupted(prev) && prev.step==='publish' && !prev.resumeBlocked &&
        prev.deliveryTaskId && prev.baseTaskId!==undefined && prev.baseTaskId!==prev.deliveryTaskId,
        '上次提交结果未确认，禁止自动重发，请人工核对')
      const resume=id(prev.deliveryTaskId,'原交付任务号')
      const recovery=await inspectInterruption(temp,log,prev,call)
      check(recovery.state==='committed','云端未确认本次交付已提交且未送审，停止续办（'+recovery.state+'）')
      const folder=join(source,'.loopit','local')
      mkdirSync(folder,{recursive:true})
      writeJSON(join(folder,'project.json'),{project_id:prev.projectId,base_task_id:resume})
      const state:Receipt={...prev,taskId:resume,diagnostic:undefined,status:'pending'}
      try { return await submit(state,call) }
      catch(e) { uncertain(state,e) }
    }
    const state:Receipt={publicationRev:tags?.VITE_RSI_PUBLICATION_REV,releaseId:randomUUID(),gameId,runId,methodId,target,digest,coverDigest,listingDigest,
      profile,projectId:requested,step:'build',status:'pending',checkedAt:''}
    const base=prev?.taskId
    try {
      copySource(input,source)
      assertDigest(source,digest)
      await heavy(dirname(gameDir),signal,report,()=>build(source))
      checkTrialMarker(source,tags)
      if(tags && existsSync(join(source,'src/events.ts')))checkBundle(source,[tags.VITE_RSI_PUBLICATION_REV])
      assertDigest(source,digest)
      check(!lstatSync(join(source,'.loopit'),{throwIfNoEntry:false}),'构建后存在意外的项目绑定')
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
    try {
      if(requested) {
        const folder=join(source,'.loopit/local')
        mkdirSync(folder,{recursive:true})
        writeJSON(join(folder,'project.json'),{project_id:requested, base_task_id:parent??base??null})
      } else {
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
        const result=parse(await call(source,step))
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
      const uploaded=parse(await call(source,'publish').finally(()=>{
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
      uncertain(state,e)
    }
  } finally {
    rmSync(temp,{recursive:true,force:true})
  }
}
