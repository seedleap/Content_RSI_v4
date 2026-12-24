import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { autoRelease } from './release/automatic.ts'
import { previousEventSet, upgradeRevisionEvents } from './workshop/foundation.ts'
import { latest, type Receipt } from './release/index.ts'
import { check, checkBundle } from './release/loopit.ts'
import { readPin } from './release/pin.ts'
import { readListing } from './release/listing.ts'
import { publicationRev } from './release/revs.ts'
import { verify } from './workshop/check.ts'
import { assertDigest, copySource, digestSource, readJSON, repo, sha, writeJSON } from './workshop/files.ts'
import { logState, readGame, type Evidence, type Game, type Snapshot } from './workshop/ledger.ts'
import { cleanEnv, run, safeLine, type Report } from './workshop/runtime.ts'
import { verifyPlay } from './workshop/touch.ts'

import { preflight, reschedule, bindCard, checkKit, prepareCard, verifyClient, experiments, groups, type Card } from './trial.ts'
type State = {
  id:string, phase:'editing'|'checked'|'publishing'|'switching'|'done'|'cancelled',
  restoreFrom?:string|null
  retired?:string[], manualCore?:string, base:Snapshot, staging?:Receipt, prod:Receipt, next?:Snapshot, evidence?:Evidence, cardHash?:string, clientHashes?:Record<string,string>
}
const targets=['staging','prod'] as const
const activeTargets=(r:State):readonly ('staging'|'prod')[]=>r.staging?targets:['prod']
const statePath=(dir:string)=>join(dir,'revision.json')
const folder=(dir:string,id:string)=>join(dir,'revisions',id)

// Read-only local plan, not a sign-off. Do not allocate an account, create a cover, or contact Creator.
function releasePlan(dir:string,work:string,gameId:string,r:State){
  const single=!r.staging
  const source=r.phase==='done'?join(dir,'current'):work
  const prior=latest(dir,'prod')
  const identity=join(dir,'releases/official.json')
  try{
    const saved=existsSync(identity)?readJSON<{gameId:string,profile:string}>(identity):undefined
    const desc=!single || existsSync(join(source,'release.en.json'))
    if(desc)readListing(source)
    const cover=!single || !!(readPin(dir,gameId)?.digest??prior?.coverDigest)
    return {readOnly:true,mode:single?'singleProd':'dual',visibility:'public',allowRemix:false,
      description:desc?'send':'keep',cover:cover?'send':'keep',
      shape:single&&!cover&&!desc?'single_keep_both':'standard',
      localProfileMatches:saved?!!prior?.profile && saved.gameId===gameId && saved.profile===prior.profile && saved.profile===r.prod.profile:null,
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

function validationReference(dir:string,cur:string,work:string,r:State,digest:string) {
  if (r.cardHash || r.restoreFrom===null || !previousEventSet(work,cur))return cur
  // Pre-marker retire candidates have no restoreFrom. Only an exact copy of the immediate predecessor qualifies.
  const id=r.restoreFrom??(r.retired?.length?r.base.runId:undefined)
  if (!id || !/^[a-f0-9-]{36}$/.test(id))return cur
  const root=folder(dir,id), archive=join(root,'previous'), file=join(root,'completed.json')
  if (!existsSync(file) || !existsSync(archive) || realpathSync(archive)!==archive || realpathSync(file)!==file)return cur
  const record=readJSON<State>(file)
  if (record.id!==id || record.phase!=='done' || record.next?.runId!==id ||
      record.base.digest!==digest || !!record.staging!==!!r.staging ||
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
  if(r.staging){
    check(a && b && a.projectId!==b.projectId && a.profile!==b.profile &&
      a.coverDigest && a.coverDigest===b.coverDigest && (readPin(dir,g.gameId)?.digest??a.coverDigest)===a.coverDigest,
      '请核对双端项目和封面')
  }else{
    check(b && (!b.coverDigest || (readPin(dir,g.gameId)?.digest??b.coverDigest)===b.coverDigest),'请核对正式项目和封面')
  }
  for(const t of activeTargets(r)){
    const x=t==='prod'?b!:a!, old=t==='prod'?r.prod:r.staging!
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
async function validateLegacyBuild(path:string,signal:AbortSignal,log:Report):Promise<Evidence>{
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
      },{env:{...cleanEnv(),CI:'true'},timeout:600000})
    }catch(e){throw new Error('pnpm '+args[0]+' 未完成。'+String(e)+' '+tail.join(' '))}
  }
  return {core:'verified',action:'legacy-build',steps:steps.length}
}
async function validate(path:string,signal:AbortSignal,log:Report,current:string){
  await verify(path,signal,log,current)
  return verifyPlay(path,signal,log)
}

// 只有历史档案的作品使用原构建链。在独立副本登记实验计划，不生成任何上线回执。
type LegacyState={id:string,project:string,scope:string,base:string,cardHash?:string,phase:'editing'|'checked'|'cancelled',
  task?:string,candidate?:string,checks?:string[]}
async function reviseLegacy(dir:string,v:{card?:string,plain?:boolean,status?:boolean,check?:boolean,cancel?:boolean},signal:AbortSignal,log:Report){
  const file=join(dir,'legacy-revision.json'),source=join(dir,'current')
  let r=existsSync(file)?readJSON<LegacyState>(file):undefined
  check(v.card || v.plain || v.status || v.cancel || v.check,'旧档仅支持本地改版，禁止发布或新建线上项目')
  if(v.card || v.plain){
    check(!r || r.phase==='cancelled','已有旧作实验副本，先查 --status')
    const id=randomUUID(),path=folder(dir,id),work=join(path,'work')
    const base=digestSource(source)
    const plan=v.card?bindCard(dir,v.card,id,base):undefined
    const b=plan?.b??preflight(dir)
    check(b.localOnly && b.project,'历史记录已变化，请核对原作')
    copySource(source,work)
    assertDigest(work,base)
    r={id,base,scope:b.scope,project:b.project,task:b.task,phase:'editing'}
    if(plan){
      const {card}=plan
      writeJSON(join(path,'card.json'),card)
      r.cardHash=sha(readFileSync(join(path,'card.json')))
      const configs=experiments(card).map(c=>({id:c.id,unit:c.unit,epoch:c.epoch,revision:c.revision,start:Date.parse(c.startsAt),end:Date.parse(c.endsAt),...groups(c)}))
      const config={...configs[0],parallel:configs.slice(1)}
      check(existsSync(join(work,'src')),'旧作需提供可构建的 src 源码')
      writeFileSync(join(work,'src/experiment-plan.ts'),'export const experimentPlan = '+JSON.stringify(config)+' as const\n',{flag:'wx'})
    }
    mkdirSync(join(path,'evidence'),{recursive:true})
    writeJSON(file,r)
  }
  check(r && /^[a-f0-9-]{36}$/.test(r.id),'暂无旧作改版')
  const path=folder(dir,r.id),work=join(path,'work'),card=r.cardHash?join(path,'card.json'):undefined
  if(v.cancel){r.phase='cancelled';writeJSON(file,r);writeJSON(join(path,'cancelled.json'),{at:new Date().toISOString()})}
  const metadata='public/loopit-project-metadata.json'
  const meta=(path:string)=>existsSync(join(path,metadata))?readJSON<Record<string,unknown>>(join(path,metadata)):{}
  const initial=meta(source),edited=meta(work)
  const changedBindingFields=['projectId','referenceRuntimeVersion'].filter(k=>initial[k]!==edited[k])
  if(changedBindingFields.length && v.check)log('发现本地构建元数据差异，交付前应分离 '+changedBindingFields.join(', '))
  if(v.check){
    check(r.phase!=='cancelled' && (!card || sha(readFileSync(card))===r.cardHash),'副本已取消或实验卡发生变化')
    const b=preflight(dir,card)
    check(b.localOnly && b.project===r.project && b.task===r.task && b.scope===r.scope,'旧作来源发生变化')
    assertDigest(source,r.base)
    const c=card?readJSON<Card>(card):undefined,digest=digestSource(work)
    check(digest!==r.base,'成品没有改动')
    r.phase='editing';delete r.candidate;delete r.checks
    writeJSON(file,r)
    const tmp=realpathSync(mkdtempSync(join(tmpdir(),'legacy-check-')))
    try{
      copySource(work,tmp)
      const pkg=readJSON<{scripts?:Record<string,string>}>(join(tmp,'package.json'))
      const custom=!!pkg.scripts?.['check:iteration']
      check((custom || pkg.scripts?.build) && existsSync(join(tmp,'pnpm-lock.yaml')),'需要原项目 pnpm 锁与 build 或 check:iteration')
      const checks:string[]=[]
      const steps=[['install','--prefer-offline','--frozen-lockfile'],
        ...(custom?[['run','check:iteration']]:[...(pkg.scripts?.test?[['test']]:[]),['build']])]
      for(const args of steps){
        log('旧作本地验收 pnpm '+args[0])
        const tail:string[]=[]
        try{
          await run('pnpm',args,tmp,signal,line=>{
            if(!line.trim())return
            const msg=safeLine(line)
            tail.push(msg)
            if(tail.length>8)tail.shift()
            if(args[0]==='test' && /listen.*(?:EPERM|EACCES)|(?:EPERM|EACCES).*listen/i.test(line)){
              throw new Error('本机监听不可用，停止本次房间验收')
            }
            if(args[0]==='test' && /^(?:not ok \d+|✖ )/.test(line))log(msg)
          },{env:{...cleanEnv(),CI:'true'},timeout:600000})
        }catch(e){throw new Error('pnpm '+args[0]+' 未完成。'+String(e)+' '+tail.join(' '))}
        checks.push(args.join(' '))
      }
      if(c)checkBundle(tmp,experiments(c).flatMap(x=>[x.id,x.epoch,x.revision]))
      assertDigest(work,digest)
      assertDigest(source,r.base)
      r.checks=c?[...checks,'experiment markers']:checks
      r.candidate=digest;r.phase='checked';writeJSON(file,r)
    }finally{rmSync(tmp,{recursive:true,force:true})}
  }
  return {gameId:basename(dir),phase:r.phase,project:r.project,sourceTask:r.task,scope:r.scope,localOnly:true,mode:card?'experiment':'direct',changedBindingFields,work,card,
    feedback:join(path,'feedback.md'),candidate:r.candidate,checks:r.checks,previous:undefined,releases:[] as {
      target:string,status?:string,candidate:boolean}[]}
}

// 由调用方持有作品写锁。线上中断只续办原交付，本地换目录中断只完成签收。
export async function revise(dir:string,args:string[],signal:AbortSignal,log:Report,
    deps={verify:validate,release:autoRelease}){
  const {values:v}=parseArgs({args,options:{card:{type:'string'},plain:{type:'boolean'},restore:{type:'boolean'},'restore-from':{type:'string'},
    reschedule:{type:'string'},retire:{type:'string'},'core-evidence':{type:'string'},check:{type:'boolean'},publish:{type:'boolean'},cancel:{type:'boolean'},status:{type:'boolean'}}})
  const {retire,'core-evidence':manual,...opts}=v
  check(retire===undefined || ((v.plain||v.restore||v['restore-from']) && retire.trim()),'--retire 仅用于普通改版或回退')
  check(manual===undefined || (v.check && manual.trim()),'--core-evidence 和 --check 一起使用，并说明实测操作与证据位置')
  check(Object.keys(opts).length===1,'revise 只接受 --card 文件、--plain、--restore、--restore-from 改版编号、--reschedule 时间、--check、--publish、--status 或 --cancel')
  if(existsSync(join(dir,'legacy-revision.json')) || (existsSync(join(dir,'origin/record.json')) &&
      !existsSync(join(dir,'releases')) && !existsSync(join(dir,'releases.jsonl'))))
    return await reviseLegacy(dir,v,signal,log)
  const g=readGame(dir), cur=join(dir,'current')
  let r=revisionState(dir)
  const prior=v['restore-from']
  if(prior!==undefined)check(/^[a-f0-9-]{36}$/.test(prior),'请填写已完成的改版编号')
  if(v.card || v.plain || v.restore || prior){
    noRevision(dir)
    check(g.current && g.status==='ready' && g.run.phase==='done','需已有签收版本')
    assertDigest(cur,g.current.digest)
    const staging=latest(dir,'staging'),prod=latest(dir,'prod')
    check(prod,'首发正式端尚未完成')
    const latestDone=join(dir,'last-revision.json')
    const last=existsSync(latestDone)?readJSON<State>(latestDone):undefined
    r={id:randomUUID(),phase:'editing',base:g.current,staging,prod,restoreFrom:prior??(v.restore?last?.id:null)}
    match(r,g,dir)
    if(!v.card && existsSync(join(cur,'src/experiment.ts'))){
      const prior=folder(dir,r.base.runId), file=join(prior,'card.json')
      check(existsSync(file) && existsSync(join(prior,'accepted.json')),'缺在服实验归档，请先核对原项目')
      const proof=readJSON<{project:string,cardHash:string}>(join(prior,'accepted.json'))
      check(proof.project===prod.projectId && proof.cardHash===sha(readFileSync(file)),'原实验卡与回执不符')
      const active=experiments(readJSON<Card>(file)).filter(x=>Date.parse(x.endsAt)>Date.now()).map(x=>x.id)
      r.retired=retire?.split(',').map(id=>id.trim()).filter(Boolean)??[]
      check(active.every(id=>r!.retired!.includes(id)),'在服实验需用新卡保留，或明确停止 --retire '+active.join(','))
    }
    const work=join(folder(dir,r.id),'work')
    let source=cur
    if(prior){
      const record=readJSON<State>(join(folder(dir,prior),'completed.json'))
      check(record.phase==='done' && record.id===prior && record.prod.projectId===prod.projectId,'回退基线与正式项目不一致')
      source=join(folder(dir,prior),'previous')
      assertDigest(source,record.base.digest)
    }else if(v.restore){
      check(last && last.next?.runId===g.current.runId,'没有可回退的上一版本')
      source=join(folder(dir,last.id),'previous')
      assertDigest(source,last.base.digest)
    }
    const plan=v.card?bindCard(dir,v.card,r.id,r.base.digest):undefined
    if(plan)check(plan.card.project===prod.projectId && plan.card.baseRelease===prod.releaseId,'正式项目或基线回执已变更')
    // 缺私有分流客户端时在复制副本前停止，不留下半成品。
    if(plan)checkKit()
    mkdirSync(dirname(work),{recursive:true})
    copySource(source,work)
    if(source===cur)upgradeRevisionEvents(work,cur)
    // 在候选内同步已知旧底座，恢复时也必须满足现行固定文件检查。归档原件始终不变。
    const events=join(work,'src/events.ts')
    if(existsSync(events) &&
        ['a13a75b9834a5860ad160d05889be0dd386035ec3d487528cceda7b3179dfc4a','7fc7730f1e815f099d50de4878b1ed6e1858ca34449cfa27823f976feafc192e'].includes(
          sha(readFileSync(events,'utf8').replaceAll('\r\n','\n')))){
      copyFileSync(join(repo,'method/foundation/1214/src/events.ts'),events)
      log('已在改版副本同步通用埋点底座，保留原件')
    }
    if(plan){
      if(existsSync(join(work,'src/experiment.ts'))){
        // 只替换上一个已验收的生成器产物。手写入口、未知来源及原版一律不动。
        const previous=folder(dir,r.base.runId)
        check(existsSync(join(previous,'accepted.json')),'缺已发布实验回执，请先核对原批次')
        const proof=readJSON<{project:string,publication:string,cardHash:string}>(join(previous,'accepted.json'))
        const oldCard=join(previous,'card.json')
        check(proof.project===prod.projectId && proof.publication===prod.publicationRev &&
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
      prepareCard(r,plan.card,work,undefined,true)
    }
    mkdirSync(join(dirname(work),'evidence'),{recursive:true})
    writeJSON(statePath(dir),r)
  }
  check(r,'暂无改版')
  const path=folder(dir,r.id), work=join(path,'work'), old=join(path,'previous'), file=join(path,'card.json')
  const save=(phase:State['phase'])=>{r.phase=phase;writeJSON(statePath(dir),r)}
  const info=()=>({gameId:g.gameId,phase:r.phase,work,card:r.cardHash?file:undefined,project:r.prod.projectId,
    ...(v.status?{releasePlan:releasePlan(dir,work,g.gameId,r)}:{}),
    base:r.base.digest,feedback:join(path,'feedback.md'),candidate:r.next?.digest,previous:r.phase==='done'?old:undefined,
    releases:activeTargets(r).map(target=>{
      const x=latest(dir,target)
      const err=x?.diagnostic?.releaseResult
      return {target,project:x?.projectId,task:x?.taskId,status:x?.status,step:x?.step,
        ...(x?.readiness ? {readiness:x.readiness.stage} : {}),
        ...(err?.code==='NOT_PUBLISHABLE' ? {releaseCode:err.code,
          blockReason:'blockReason' in err ? err.blockReason : undefined} : {}),
        candidate:!!r.next && x?.runId===r.next.runId && x?.digest===r.next.digest}
    })})
  if(v.status || v.card || v.plain || v.restore || prior)return info()
  if(v.cancel){
    check(r.phase==='editing'||r.phase==='checked' || (r.phase==='publishing' &&
      activeTargets(r).every(t=>latest(dir,t)?.releaseId===(t==='prod'?r.prod:r.staging!).releaseId)),'已开始交付，请按原单核实')
    save('cancelled')
    writeJSON(join(path,'cancelled.json'),{at:new Date().toISOString()})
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
      const reference=useLegacy?cur:validationReference(dir,cur,temp,r,digest)
      if(reference!==cur)log('已核验原签收快照，按整套历史底座复验恢复副本')
      r.evidence=useLegacy ? await validateLegacyBuild(temp,signal,log) : await deps.verify(temp,signal,log,reference)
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
  const receipt=latest(dir,'prod')!
  if(c)writeJSON(join(path,'accepted.json'),{project:receipt.projectId,publication:receipt.publicationRev,
    release:receipt.releaseId,task:receipt.taskId,checked:receipt.checkedAt,cardHash:r.cardHash})
  writeJSON(join(path,'completed.json'),{...r,phase:'done'})
  writeJSON(join(dir,'last-revision.json'),{...r,phase:'done'})
  save('done')
  return info()
}
