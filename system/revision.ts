import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { autoRelease } from './release/automatic.ts'
import { upgradeSigned } from './workshop/foundation.ts'
import { latest, type Receipt } from './release/index.ts'
import { check, checkBundle, releasePolicy } from './release/loopit.ts'
import { readPin } from './release/pin.ts'
import { readListing } from './release/listing.ts'
import { publicationRev, releaseTags, type ReleaseTags } from './release/revs.ts'
import { checkTrialMarker, hasTrialMarker } from './trial-marker.ts'
import { verify, verifyShare, verifyShop } from './workshop/check.ts'
import { verifyDock } from './workshop/dockCheck.ts'
import { assertDigest, copySource, digestSource, readJSON, sha, writeJSON } from './workshop/files.ts'
import { logState, readGame, type Evidence, type Game, type Snapshot } from './workshop/ledger.ts'
import { cleanEnv, environmentFailure, run, safeLine, type Report } from './workshop/runtime.ts'
import { keepScene } from './workshop/scene.ts'
import { verifyPlay } from './workshop/touch.ts'
import { heavy } from './workshop/heavy.ts'
import { revisionRoots, tidyQuietly } from './workshop/tidy.ts'

import { reschedule, bindCard, checkKit, prepareCard, verifyClient, experiments, groups, type Card } from './trial.ts'
type State = {
  id:string, phase:'editing'|'checked'|'publishing'|'switching'|'done'|'cancelled',
  restoreFrom?:string|null
  retired?:string[], manualCore?:string, base:Snapshot, staging?:Receipt, prod?:Receipt, next?:Snapshot, evidence?:Evidence, cardHash?:string, clientHashes?:Record<string,string>
}
const targets=['staging','prod'] as const
// 只有测试号回执的是仅测试号作品，改版也只发测试号。只有正式号回执的是没有测试端的旧作。
const activeTargets=(r:State):readonly ('staging'|'prod')[]=>targets.filter(t=>r[t])
const main=(r:State)=>(r.prod??r.staging)!
const statePath=(dir:string)=>join(dir,'revision.json')
const folder=(dir:string,id:string)=>join(dir,'revisions',id)

// Read-only local plan, not a sign-off. Do not allocate an account, create a cover, or contact Creator.
function releasePlan(dir:string,work:string,gameId:string,r:State){
  if(!r.prod)return {readOnly:true,mode:'staging',...releasePolicy,description:'send',cover:'send',shape:'standard',
    unresolved:latest(dir,'staging')?.status!=='live',remotePermission:'not_checked'}
  const single=!r.staging
  const source=r.phase==='done'?join(dir,'current'):work
  const prior=latest(dir,'prod')
  const identity=join(dir,'releases/official.json')
  try{
    const saved=existsSync(identity)?readJSON<{gameId:string,profile:string}>(identity):undefined
    const desc=!single || existsSync(join(source,'release.en.json'))
    if(desc)readListing(source)
    const cover=!single || !!(readPin(dir,gameId)?.digest??prior?.coverDigest)
    return {readOnly:true,mode:single?'singleProd':'dual',...releasePolicy,
      description:desc?'send':'keep',cover:cover?'send':'keep',
      shape:single&&!cover&&!desc?'single_keep_both':'standard',
      localProfileMatches:saved?!!prior?.profile && saved.gameId===gameId && saved.profile===prior.profile && saved.profile===r.prod?.profile:null,
      unresolved:activeTargets(r).some(t=>latest(dir,t)?.status!=='live'),
      remotePermission:'not_checked'}
  }catch{return {readOnly:true,mode:single?'singleProd':'dual',issue:'verify_local_listing_cover_or_binding'}}
}
export function revisionState(dir:string) {
  if(!existsSync(statePath(dir)))return
  const r=readJSON<State>(statePath(dir))
  check(/^[a-f0-9-]{36}$/.test(r.id),'改版记录有误')
  return r
}
export function noRevision(dir:string) {
  const r=revisionState(dir)
  check(!r || ['done','cancelled'].includes(r.phase),'有在途改版，请用 revise 原编号 --status 查看')
}

// 候选的固定文件默认对照当前版。原样回退时改为对照已签收并核过双端回执的归档。
function signedReference(dir:string,cur:string,r:State,digest:string) {
  const id=r.restoreFrom
  if (r.cardHash || !id || !/^[a-f0-9-]{36}$/.test(id))return cur
  const root=folder(dir,id), archive=join(root,'previous'), file=join(root,'completed.json')
  if (!existsSync(file) || !existsSync(archive) || realpathSync(archive)!==archive || realpathSync(file)!==file)return cur
  const record=readJSON<State>(file)
  if (record.id!==id || record.phase!=='done' || record.next?.runId!==id ||
      record.base.digest!==digest || !!record.staging!==!!r.staging || !!record.prod!==!!r.prod ||
      (id===r.base.runId && record.next.digest!==r.base.digest))return cur
  for(const t of activeTargets(r)){
    const receipt=record[t], current=r[t]
    if(!receipt || !current || receipt.target!==t || receipt.status!=='live' || receipt.step!=='release-status' ||
        !receipt.taskId || receipt.resumeBlocked || receipt.gameId!==current.gameId ||
        receipt.projectId!==current.projectId || receipt.profile!==current.profile ||
        receipt.runId!==record.base.runId || receipt.digest!==digest || receipt.methodId!==record.base.methodId)return cur
  }
  assertDigest(archive,digest)
  return archive
}

function match(r:State,g:Game,dir:string,finished=false){
  const a=latest(dir,'staging'),b=latest(dir,'prod')
  if(!r.prod){
    check(a && !b && a.coverDigest && (readPin(dir,g.gameId)?.digest??a.coverDigest)===a.coverDigest,'请核对测试端项目和封面')
  }else if(r.staging){
    check(a && b && a.projectId!==b.projectId && a.profile!==b.profile &&
      a.coverDigest && a.coverDigest===b.coverDigest && (readPin(dir,g.gameId)?.digest??a.coverDigest)===a.coverDigest,
      '请核对双端项目和封面')
  }else{
    check(b && (!b.coverDigest || (readPin(dir,g.gameId)?.digest??b.coverDigest)===b.coverDigest),'请核对正式项目和封面')
  }
  for(const t of activeTargets(r)){
    const x=t==='prod'?b!:a!, old=r[t]!
    check(x.gameId===g.gameId && x.projectId && x.projectId===old.projectId && x.profile===old.profile &&
      (x.coverDigest??'')===(old.coverDigest??''),'项目、账号或封面发生变化')
    const base=x.releaseId===old.releaseId && x.taskId===old.taskId && x.digest===r.base.digest &&
      x.methodId===r.base.methodId && x.runId===r.base.runId
    const next=x.runId===r.next?.runId && x.digest===r.next?.digest && x.methodId===r.next?.methodId &&
      x.baseTaskId===old.taskId
    check((!finished && base) || (['publishing','switching'].includes(r.phase) && next),'回执已偏离本次改版')
    if(finished || base)check(x.status==='live' && x.step==='release-status' && x.taskId,'缺少公开回执')
  }
}
async function validateLegacyBuild(path:string,signal:AbortSignal,log:Report,tags?:ReleaseTags):Promise<Evidence>{
  const pkg=readJSON<{scripts?:Record<string,string>}>(join(path,'package.json'))
  const custom=!!pkg.scripts?.['check:iteration']
  check((custom || pkg.scripts?.build) && existsSync(join(path,'pnpm-lock.yaml')),'需要原项目 pnpm 锁与 build 或 check:iteration')
  const steps=[['install','--prefer-offline','--frozen-lockfile'],
    ...(custom?[['run','check:iteration']]:[...(pkg.scripts?.test?[['test']]:[]),['build']])]
  for(const args of steps){
    log('老作品本地验收 pnpm '+args[0])
    const tail:string[]=[]
    try{
      await run('pnpm',args,path,signal,line=>{
        if(!line.trim())return
        tail.push(safeLine(line))
        if(tail.length>8)tail.shift()
      },{env:{...cleanEnv(),...(args[0]==='install'?{}:tags),CI:'true'},timeout:600000})
    }catch(e){throw new Error('pnpm '+args[0]+' 未完成。'+String(e)+' '+tail.join(' '))}
  }
  if(tags)checkTrialMarker(path,tags)
  return {core:'verified',action:'legacy-build',steps:steps.length}
}
async function validate(path:string,signal:AbortSignal,log:Report,signed:string,iap=false):Promise<Evidence>{
  const dock=await verifyDock(path,signal,log)
  await verify(path,signal,log,signed)
  const played=await verifyPlay(path,signal,log)
  // 旧作多半没写 together 钩子，回退也不能为它改动内容，所以改版只提示不强制。
  await verifyShare(path,signal,log,{hook:false,core:played.core==='verified'})
  // 新作签收时走过内购自测的，改版也走一遍。底座的购买代码会随改版更新。
  if(iap)await verifyShop(path,signal,log)
  return {...played,share:'verified',...(dock?{dock:'verified'}:{})}
}

const defaults={verify:validate,release:autoRelease}
function revisionOptions(args:string[]){
  return parseArgs({args,options:{card:{type:'string'},plain:{type:'boolean'},restore:{type:'boolean'},'restore-from':{type:'string'},
    reschedule:{type:'string'},retire:{type:'string'},'core-evidence':{type:'string'},check:{type:'boolean'},publish:{type:'boolean'},cancel:{type:'boolean'},status:{type:'boolean'}}})
    .values
}

// 由调用方持有作品写锁。验收结束后重新读档，发布前仍要核对暂停指示、基线和回执。
export async function revise(dir:string,args:string[],signal:AbortSignal,log:Report,deps=defaults){
  const v=revisionOptions(args)
  const {retire,'core-evidence':manual,...opts}=v
  check(retire===undefined || ((v.plain||v.restore||v['restore-from']) && retire.trim()),'--retire 仅用于普通改版或回退')
  check(manual===undefined || (v.check && manual.trim()),'--core-evidence 和 --check 一起使用，并说明实测操作与证据位置')
  const combined=v.check && v.publish
  check(Object.keys(opts).length===(combined?2:1),'revise 只接受 --card 文件、--plain、--restore、--restore-from 改版编号、--reschedule 时间、--check、--check --publish、--publish、--status 或 --cancel')
  if(!combined)return revisionStep(dir,v,signal,log,deps)
  check(!revisionState(dir)?.cardHash,'实验改版请先单独 --check，核验本次发布标记和实际干预后再 --publish')
  await revisionStep(dir,{check:true,'core-evidence':manual},signal,log,deps)
  signal.throwIfAborted()
  return revisionStep(dir,{publish:true},signal,log,deps)
}

// 线上中断只续办原交付，本地换目录中断只完成签收。
async function revisionStep(dir:string,v:ReturnType<typeof revisionOptions>,signal:AbortSignal,log:Report,deps:typeof defaults){
  const {retire,'core-evidence':manual}=v
  const g=readGame(dir), cur=join(dir,'current')
  let r=revisionState(dir)
  const prior=v['restore-from']
  if(prior!==undefined)check(/^[a-f0-9-]{36}$/.test(prior),'请填写已完成的改版编号')
  if(v.card || v.plain || v.restore || prior){
    noRevision(dir)
    check(g.current && g.status==='ready' && g.run.phase==='done','需已有签收版本')
    assertDigest(cur,g.current.digest)
    const staging=latest(dir,'staging'),prod=latest(dir,'prod')
    const testOnly=g.stagingOnly===true && !prod
    check(prod || (testOnly && staging),testOnly?'首发测试端尚未完成':'首发正式端尚未完成')
    check(!testOnly || (!v.card && !existsSync(join(cur,'src/experiment.ts'))),'实验要在正式号上进行。仅测试号的作品只支持普通改版和回退')
    const latestDone=join(dir,'last-revision.json')
    const last=existsSync(latestDone)?readJSON<State>(latestDone):undefined
    r={id:randomUUID(),phase:'editing',base:g.current,staging,prod,restoreFrom:prior??(v.restore?last?.id:null)}
    match(r,g,dir)
    if(!v.card && existsSync(join(cur,'src/experiment.ts'))){
      const prior=folder(dir,r.base.runId), file=join(prior,'card.json')
      check(existsSync(file) && existsSync(join(prior,'accepted.json')),'缺在服实验归档，请先核对原项目')
      const proof=readJSON<{project:string,cardHash:string}>(join(prior,'accepted.json'))
      check(proof.project===prod?.projectId && proof.cardHash===sha(readFileSync(file)),'原实验卡与回执不符')
      const active=experiments(readJSON<Card>(file)).filter(x=>Date.parse(x.endsAt)>Date.now()).map(x=>x.id)
      r.retired=retire?.split(',').map(id=>id.trim()).filter(Boolean)??[]
      check(active.every(id=>r!.retired!.includes(id)),'在服实验需用新卡保留，或明确停止 --retire '+active.join(','))
    }
    const work=join(folder(dir,r.id),'work')
    let source=cur
    if(prior){
      const record=readJSON<State>(join(folder(dir,prior),'completed.json'))
      check(record.phase==='done' && record.id===prior && main(record).projectId===main(r).projectId,'回退基线与公开项目不一致')
      source=join(folder(dir,prior),'previous')
      assertDigest(source,record.base.digest)
    }else if(v.restore){
      check(last && last.next?.runId===g.current.runId,'没有可回退的上一版本')
      source=join(folder(dir,last.id),'previous')
      assertDigest(source,last.base.digest)
    }
    const plan=v.card?bindCard(dir,v.card,r.id,r.base.digest):undefined
    if(plan)check(prod && plan.card.project===prod.projectId && plan.card.baseRelease===prod.releaseId,'正式项目或基线回执已变更')
    // 缺私有分流客户端时在复制副本前停止，不留下半成品。
    if(plan)checkKit()
    mkdirSync(dirname(work),{recursive:true})
    copySource(source,work)
    const upgraded=source===cur?upgradeSigned(work):[]
    if(upgraded.length)log('已在改版副本换上现行的'+upgraded.join('、')+'代码，原件不变')
    if(plan){
      if(existsSync(join(work,'src/experiment.ts'))){
        // 只替换上一个已验收的生成器产物。手写入口、未知来源及原版一律不动。
        const previous=folder(dir,r.base.runId)
        check(existsSync(join(previous,'accepted.json')),'缺已发布实验回执，请先核对原批次')
        const proof=readJSON<{project:string,publication:string,cardHash:string}>(join(previous,'accepted.json'))
        const oldCard=join(previous,'card.json')
        check(prod && proof.project===prod.projectId && proof.publication===prod.publicationRev &&
          proof.cardHash===sha(readFileSync(oldCard)),'旧实验无法核对，先确认在服版本')
        const pins=g.launchTrial?.runId===r.base.runId?g.launchTrial:readJSON<State>(join(previous,'completed.json'))
        const priorCard=readJSON<Card>(oldCard)
        verifyClient(work,priorCard,pins)
        const fresh=experiments(plan.card)
        for(const old of experiments(priorCard)){
          if(Date.parse(old.endsAt)<=Date.now())continue
          const kept=fresh.find(x=>x.id===old.id)
          if(!kept){
            check(plan.card.retire?.includes(old.id),'进行中的实验请一并登记，或在 retire 中写明停止的实验 '+old.id)
          }else check(kept.unit===old.unit && JSON.stringify(groups(kept))===JSON.stringify(groups(old)),
            '沿用实验标识时须保留原分配单位和分组，需重新分配请换标识')
        }
        for(const file of ['experiment.ts','trial-state.ts','trial-client.ts'])rmSync(join(work,'src',file))
      }
      prepareCard(r,plan.card,work,true)
    }
    mkdirSync(join(dirname(work),'evidence'),{recursive:true})
    writeJSON(statePath(dir),r)
  }
  check(r,'暂无改版')
  const path=folder(dir,r.id), work=join(path,'work'), old=join(path,'previous'), file=join(path,'card.json')
  const save=(phase:State['phase'])=>{r.phase=phase;writeJSON(statePath(dir),r)}
  const info=()=>({gameId:g.gameId,phase:r.phase,work,card:r.cardHash?file:undefined,project:main(r).projectId,
    ...(v.status?{releasePlan:releasePlan(dir,work,g.gameId,r)}:{}),
    base:r.base.digest,feedback:join(path,'feedback.md'),candidate:r.next?.digest,previous:r.phase==='done'?old:undefined,
    releases:activeTargets(r).map(target=>{
      const x=latest(dir,target)
      const err=x?.diagnostic?.releaseResult
      return {target,project:x?.projectId,task:x?.taskId,status:x?.status,step:x?.step,
        ...(x?.readiness ? {readiness:x.readiness.stage} : {}),
        ...(err?.code==='NOT_PUBLISHABLE' ? {releaseCode:err.code,blockReason:err.blockReason} : {}),
        candidate:!!r.next && x?.runId===r.next.runId && x?.digest===r.next.digest}
    })})
  if(v.status || v.card || v.plain || v.restore || prior)return info()
  if(v.cancel){
    check(r.phase==='editing'||r.phase==='checked' || (r.phase==='publishing' &&
      activeTargets(r).every(t=>latest(dir,t)?.releaseId===r[t]!.releaseId)),'已开始交付，请按原单核实')
    save('cancelled')
    writeJSON(join(path,'cancelled.json'),{at:new Date().toISOString()})
    tidyQuietly(revisionRoots(path),log)
    return info()
  }
  check(g.current?.runId===r.base.runId || (r.phase==='switching' && g.current?.runId===r.next?.runId),'基线已变化')
  if(r.phase!=='switching')assertDigest(cur,r.base.digest)
  match(r,g,dir)
  const c=r.cardHash?readJSON<Card>(file):undefined
  if(c)check(sha(readFileSync(file))===r.cardHash,'实验卡已变更')
  if(v.reschedule!==undefined){
    check(c && (r.phase==='editing'||r.phase==='checked'),'仅可改期尚未提交的标准实验副本')
    verifyClient(work,c,r)
    reschedule(c,work,v.reschedule,r)
    writeJSON(file,c)
    r.cardHash=sha(readFileSync(file))
    delete r.evidence;delete r.next;delete r.manualCore
    save('editing')
    return info()
  }
  if(v.check){
    check(r.phase==='editing' || r.phase==='checked','当前阶段不可复验')
    save('editing')
    if(c){
      verifyClient(work,c,r)
    }else check(!existsSync(join(work,'src/experiment.ts')),'普通改版须移除原实验开关')
    const digest=digestSource(work)
    check(digest!==r.base.digest,'成品没有改动')
    const temp=realpathSync(mkdtempSync(join(tmpdir(),'revise-')))
    try{
      copySource(work,temp)
      const useLegacy=!r.staging && deps.verify===validate &&
        !existsSync(join(cur,'scripts/check-workshop.mjs')) && !existsSync(join(temp,'scripts/check-workshop.mjs'))
      const tags=c && useLegacy && hasTrialMarker(temp) ? releaseTags(digest,r.id) : undefined
      r.evidence=await heavy(dirname(dir),signal,log,()=>useLegacy ? validateLegacyBuild(temp,signal,log,tags) :
        deps.verify(temp,signal,log,signedReference(dir,cur,r!,digest),!!g.iap && existsSync(join(temp,'public/commerce.json'))))
      if(c)checkBundle(temp,experiments(c).flatMap(x=>[x.epoch,x.revision]))
      if(r.evidence.core!=='verified')log(r.evidence.problem)
      check(r.evidence.core==='verified' || manual,'首个操作未自动证实，人工实测后可随 --check 给出 --core-evidence')
      r.manualCore=r.evidence.core==='verified'?undefined:manual
      assertDigest(temp,digest)
      assertDigest(work,digest)
      r.next={...r.base,runId:r.id,digest}
      if(c){
        const publication=publicationRev(digest,r.id)
        check(publication,'候选摘要或改版编号无效，无法生成发布标记')
        writeJSON(file,{...c,publication})
        r.cardHash=sha(readFileSync(file))
      }
      save('checked')
    }catch(e){
      if(!signal.aborted && !environmentFailure(e))keepScene(e,{temp,source:work,into:path,work,gameId:g.gameId},log)
      throw e
    }finally{rmSync(temp,{recursive:true,force:true})}
    return info()
  }
  check(v.publish && r.next && r.evidence && ['checked','publishing','switching'].includes(r.phase),'请先验收候选')
  check(!g.localOnly,'本作当前标为仅本地/暂停发布：'+(g.problem??'暂不允许线上发布'))
  check(r.evidence.core==='verified'||r.manualCore,'缺实测操作证据')
  const next=r.next
  const game:Game={...g,current:next,run:{...g.run,runId:r.id},evidence:{...r.evidence,digest:next.digest}}
  const accepted=join(path,'accepted')
  if(r.phase!=='switching'){
    if(r.phase==='checked'){
      check(!c || experiments(c).every(x=>Date.now()<Date.parse(x.startsAt)),'计划已开始，请用 --reschedule 将候选改到未来整点并重新验收')
      assertDigest(work,next.digest)
      copySource(work,accepted)
      assertDigest(accepted,next.digest)
      save('publishing')
    }
    assertDigest(accepted,next.digest)
    await deps.release(dir,game,signal,log,accepted)
    match(r,g,dir,true)
    save('switching')
  }
  match(r,g,dir,true)
  if(!existsSync(old)){assertDigest(cur,r.base.digest);renameSync(cur,old)}
  assertDigest(old,r.base.digest)
  if(!existsSync(cur)){assertDigest(accepted,next.digest);renameSync(accepted,cur)}
  assertDigest(cur,next.digest)
  if(g.current?.runId!==next.runId)logState(dir,game,'revision')
  const receipt=latest(dir,'prod')
  if(c && receipt)writeJSON(join(path,'accepted.json'),{project:receipt.projectId,publication:receipt.publicationRev,
    release:receipt.releaseId,task:receipt.taskId,checked:receipt.checkedAt,cardHash:r.cardHash})
  writeJSON(join(path,'completed.json'),{...r,phase:'done'})
  writeJSON(join(dir,'last-revision.json'),{...r,phase:'done'})
  save('done')
  tidyQuietly(revisionRoots(path),log)
  return info()
}
