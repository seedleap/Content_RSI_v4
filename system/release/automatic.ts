import { join } from 'node:path'
import { assertDigest, sha } from '../workshop/files.ts'
import type { Game } from '../workshop/ledger.ts'
import type { Report } from '../workshop/runtime.ts'
import { configureAccounts } from './accounts.ts'
import { readListing } from './listing.ts'
import { latest, publishTarget } from './index.ts'
import { check, id, inspectSource } from './loopit.ts'
import { ensureCover } from './pin.ts'

// 制作验收完成后，在原作品写锁内调用。发布失败不触发模型返修。
export async function autoRelease(dir:string,g:Game,signal:AbortSignal,log:Report){
  signal.throwIfAborted()
  check(g.status==='ready' && g.current && g.run.phase==='done' &&
    g.current.runId===g.run.runId && g.current.methodId===g.run.methodId,'只能发布最新一轮已验收的游戏')
  const {digest}=g.current
  check(/^[a-f0-9]{64}$/.test(digest),'验收摘要无效')
  const source=join(dir,'current')
  assertDigest(source,digest)
  inspectSource(source)
  const listing=readListing(source), listingDigest=sha(JSON.stringify(listing))
  const waitMs=Number(process.env.CONTENT_RSI_V4_REVIEW_WAIT_MS??1_200_000)
  check(Number.isSafeInteger(waitMs)&&waitMs>=0,'CONTENT_RSI_V4_REVIEW_WAIT_MS 无效')
  const accounts=configureAccounts(dir)
  const staging=latest(dir,'staging'), prod=latest(dir,'prod')
  // A replaced cover reaches staging first, so the two receipts may briefly differ.
  check(!prod || staging && staging.projectId!==prod.projectId,'两端发布档案冲突，请人工核对')
  for(const prior of [staging,prod]){
    if(!prior)continue
    check(prior.profile===accounts[prior.target].profile && prior.gameId===g.gameId,'绑定与当前作品或账号不符')
    id(prior.projectId,'项目号，缺失时请核对上次操作')
    check(prior.coverDigest && (prior.digest!==digest || prior.listingDigest===listingDigest),'发布文案或封面记录异常')
    if(prior.digest===digest)check(prior.runId===g.current.runId && prior.methodId===g.current.methodId,
      '同一成品与原签收轮次不符，请人工核对')
    if(prior.status==='live'){
      id(prior.taskId,'已发布提交号')
      check(prior.step==='release-status','缺少公开核验回执')
    }else{
      check(prior.digest===digest,'上次发布未决且成品已变，请人工核对')
    }
  }
  const image=await ensureCover(dir,g,staging,signal,log)
  for(const prior of [staging,prod]){
    if(prior && prior.status!=='live')check(prior.coverDigest===image.coverDigest,'上次发布未决且封面已更换，请人工核对')
  }
  const product={dir,gameId:g.gameId,...g.current,listing,listingDigest,...image}
  const send=async(target:'staging'|'prod', refresh=false)=>{
    signal.throwIfAborted()
    log('正在核对或发布'+(target==='staging'?'测试号':'正式号'))
    const result=await publishTarget(product,target,accounts[target],accounts.binary,signal,log,waitMs,refresh)
    check(result.status==='live' && result.step==='release-status' && result.digest===digest &&
      result.coverDigest===image.coverDigest && result.listingDigest===listingDigest,'本版尚未确认公开，暂停后续发布')
    return result
  }
  const test=await send('staging',prod?.status!=='live'||prod.digest!==digest||prod.coverDigest!==image.coverDigest)
  return {staging:test,prod:await send('prod')}
}
