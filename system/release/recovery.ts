import { lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { disrupted, notReady } from './diagnostics.ts'
import type { Receipt } from './index.ts'
import { check, id, parse, project, regular, verifyReceipt, type commands } from './loopit.ts'

type Call = ReturnType<typeof commands>['call']

// The toolkit creates the delivery during deploy, before publish commits it.
// Keep only its ID. Never archive the workspace, idempotency key or tool output.
export function captureDelivery(source:string, state:Receipt) {
  const folder=join(source,'.loopit','local')
  try {
    check(lstatSync(join(source,'.loopit'),{throwIfNoEntry:false})?.isDirectory() &&
      lstatSync(folder,{throwIfNoEntry:false})?.isDirectory(),'项目绑定目录异常')
    const binding=project(source)
    const parent=state.uploadParentTaskId??state.baseTaskId
    check(binding.projectId===state.projectId,'交付绑定不符')
    const file=join(folder,'delivery.json')
    if(!lstatSync(file,{throwIfNoEntry:false})) {
      // Losing the reply after commit is possible. A changed local base is
      // consistent only if it is the same delivery pinned before publish.
      if((binding.taskId??null)!==parent && binding.taskId!==state.deliveryTaskId)
        state.resumeBlocked=true
      return
    }
    regular(file,'交付记录',65536)
    const raw=parse(readFileSync(file,'utf8')).task_id
    // Creator stores its key before asking for a delivery. An empty ID means that reply never came.
    // Only an idle project can prove what happened, so there is no ID to keep yet.
    if(raw==='' && !state.deliveryTaskId && state.step==='deploy-colyseus' && (binding.taskId??null)===parent)return
    const task=id(raw,'交付任务号')
    check(task!==state.baseTaskId && task!==parent && (binding.taskId??null)===parent &&
      (!state.deliveryTaskId || state.deliveryTaskId===task),'交付任务冲突')
    state.deliveryTaskId=task
  } catch {
    // A partial/invalid file is not evidence of a commit. Preserve the original failure.
    state.resumeBlocked=true
  }
}

export function interrupted(r:Receipt | undefined) {
  return !!r && !!r.projectId && !r.taskId && (r.status==='unknown'||r.status==='pending') &&
    (r.step==='deploy-colyseus'||r.step==='deploy-dock'||r.step==='publish')
}

// 确定没有发出发布命令，平台上不可能有这次的提交：停在部署阶段，或发布前直传文件时就断了。
// 工具报出原因不明的错误时不算，多半是作品自己的问题，重复上传没有用。
export function unpublished(r:Receipt):boolean {
  const d=r.diagnostic
  if(d?.reason==='command' && !disrupted(d))return false
  return r.step==='deploy-colyseus' || r.step==='deploy-dock' || (r.step==='publish' && d?.again==='upload')
}
// 发布命令可能已经发出的，只重传一次。确定没有发出的不占这次机会，每次仍要先核实。
export function mayResend(r:Receipt):boolean {
  return !r.charged || unpublished(r)
}
// 首发还没有公开版本。核实平台空闲且没有提交后，同一成品可以在原项目自动重传。
// 进程被强行结束时来不及写结论，只留下 pending，按结果未知同样处理。
// 没有 resends 的 used 是旧版留下的，看不出上次断在哪里，仍按只能重传一次处理。
export function mayRepeat(r:Receipt | undefined):boolean {
  return !!r && interrupted(r) && r.baseTaskId===null && (r.repeat==='allowed' ||
    (r.status==='pending' && !r.resumeBlocked && (!r.repeat || (r.resends!==undefined && mayResend(r)))))
}
// 平台在写入前拒绝了首发送审，原任务已经提交完整，只需再送审同一任务。
export function maySubmit(r:Receipt | undefined):boolean {
  return !!r && r.baseTaskId===null && !!r.taskId && r.step==='release' && r.status!=='live' && notReady(r.diagnostic)
}
// 下一次 publish 能自己接着办的事。上次核对时云端状态与记录不符的，留给人处理。
export function nextStep(r:Receipt | undefined):'upload'|'review'|undefined {
  if(maySubmit(r))return 'review'
  return mayRepeat(r) && r!.observed!=='different' && r!.observed!=='uncommitted' ? 'upload' : undefined
}

// A failed attempt must not be mistaken for the old public version.
function history(log:string,r:Receipt) {
  if(!lstatSync(log,{throwIfNoEntry:false}))return {evidence:r.status==='pending' && r.baseTaskId===null}
  const rows:Receipt[]=readFileSync(log,'utf8').trim().split('\n').filter(Boolean)
    .map(s=>parse(s) as Receipt).filter(e=>e.target===r.target && e.status!=='failed')
  const last=rows.at(-1)
  const evidence=r.status==='pending' || (last?.status==='unknown' &&
    last.releaseId===r.releaseId && last.gameId===r.gameId && last.profile===r.profile &&
    last.projectId===r.projectId && last.step===r.step && last.deliveryTaskId===r.deliveryTaskId &&
    last.digest===r.digest && last.coverDigest===r.coverDigest && last.baseTaskId===r.baseTaskId &&
    last.runId===r.runId && last.methodId===r.methodId && last.listingDigest===r.listingDigest &&
    last.uploadParentTaskId===r.uploadParentTaskId &&
    !!last.resumeBlocked===!!r.resumeBlocked && last.repeat===r.repeat && !last.taskId)
  const old=rows.findLast(e=>e.status==='live' && e.step==='release-status' &&
    e.gameId===r.gameId && e.profile===r.profile && e.projectId===r.projectId)
  return {old,evidence}
}

export function publication(raw:string,r:Receipt,old?:Receipt) {
  const json=parse(raw)
  const rows=Array.isArray(json)?json:json?.results??json?.games
  const row=rows?.[0], pub=row?.publication
  check(Array.isArray(rows)&&rows.length===1 && !row?.error && pub &&
    (row.projectId??row.project_id??pub.projectId??pub.project_id)===r.projectId &&
    [row.projectId,row.project_id,pub.projectId,pub.project_id].every(v=>v==null||v===r.projectId) &&
    pub.state===row.status,'平台项目或发布状态不符')
  const tasks=[pub.task_id,pub.taskId,row.task_id,row.taskId].filter(v=>v!=null&&v!=='')
  const builds=[pub.build_id,pub.buildId,row.build_id,row.buildId].filter(v=>v!=null&&v!=='')
  if(row.status==='draft' && !tasks.length && !builds.length && !old && r.baseTaskId===null)
    return 'draft'
  if(old && row.status==='live' && tasks.length && tasks.every(v=>v===old.taskId) &&
    builds.every(v=>v===builds[0]) && (r.baseTaskId===undefined||r.baseTaskId===old.taskId)) {
    verifyReceipt(raw,old)
    return 'prior-live'
  }
  return 'different'
}

async function readBase(temp:string,r:Receipt,call:Call){
  const expected=id(r.projectId,'原项目')
  const remote=join(temp,'remote')
  rmSync(remote,{recursive:true,force:true})
  mkdirSync(remote,{mode:0o700})
  await call(remote,'link','--project',expected)
  check(project(remote).projectId===expected,'云端项目不符')
  const note=await call(remote,'pull')
  const base=project(remote)
  check(base.projectId===expected,'云端项目不符')
  const busy=/running for this project/i.test(note)
  const uncommitted=/uncommitted work/i.test(note)
  const lines=note.trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
  const scaffold=lines[0]?.startsWith('The project has no committed source yet: it starts from the Loopit scaffold (')
  const result=lines.at(-1)?.match(/^Pulled \d+ files\. The next delivery is based on task ([A-Za-z0-9_-]+|\(none\))\.$/)
  const clean=!busy&&!uncommitted&&(base.taskId?lines.length===1:lines.length===2&&scaffold)
    &&result?.[1]===(base.taskId??'(none)')
  return {busy,uncommitted,clean,taskId:base.taskId}
}

// Only an idle project with the exact delivery committed and the old public
// version unchanged can continue to release. An idle, unchanged project without any
// commit is what a first upload needs before it is sent again. This probe never writes remotely.
export async function inspectInterruption(temp:string,log:string,r:Receipt,call:Call) {
  const expected=id(r.projectId,'原项目')
  const {old,evidence}=history(log,r)
  const read=async()=>publication(await call(temp,'release-status','--project',expected),r,old)
  const before=await read()
  const remote=await readBase(temp,r,call)
  const after=await read()
  const base=r.baseTaskId===undefined ? old?.taskId : r.baseTaskId??undefined
  let state:'busy'|'uncommitted'|'different'|'unchanged'|'committed'='different'
  if(remote.busy)state='busy'
  else if(remote.uncommitted)state='uncommitted'
  else if(remote.clean && before===after && after!=='different'){
    if(remote.taskId===base)state='unchanged'
    else if(r.deliveryTaskId && remote.taskId===r.deliveryTaskId && r.step==='publish' &&
      r.baseTaskId!==undefined && !r.resumeBlocked && evidence)state='committed'
  }
  return {state,evidence,publication:after,baseTaskId:base??null,remoteTaskId:remote.taskId??null}
}
