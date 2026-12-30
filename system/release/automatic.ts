import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertDigest, sha } from '../workshop/files.ts'
import type { Game } from '../workshop/ledger.ts'
import type { Report } from '../workshop/runtime.ts'
import { configureAccounts, stagingAccount } from './accounts.ts'
import { productionReader } from './readiness.ts'
import { readListing } from './listing.ts'
import { clearance } from './guest.ts'
import { latest, pace, publishTarget } from './index.ts'
import { check, id, inspectSource } from './loopit.ts'
import { confirmLaunch, experiments, launchCard, verifyClient } from '../trial.ts'
import { coverFile, ensureCover, readPin } from './pin.ts'

// 制作验收完成后，在原作品写锁内调用。发布失败不触发模型返修。
export async function autoRelease(dir:string,g:Game,signal:AbortSignal,log:Report, candidate?:string,expiredControl=false){
  signal.throwIfAborted()
  check(g.status==='ready' && g.current && g.run.phase==='done' &&
    g.current.runId===g.run.runId && g.current.methodId===g.run.methodId,'只能发布最新一轮已验收的游戏')
  const {digest}=g.current
  check(/^[a-f0-9]{64}$/.test(digest),'验收摘要无效')
  const source=candidate ?? join(dir,'current')
  assertDigest(source,digest)
  const staging=latest(dir,'staging'), prod=latest(dir,'prod')
  // 默认只发正式号。已在测试号建过项目的照旧先测试号后正式号，两端保持同一版本。
  const prodOnly=!staging && !g.stagingOnly
  // 只有正式号回执的旧作可能没有英文文案、封面和服务端，沿用线上原样。首发必须齐全。
  const singleProd=!!prod && !staging
  check(!g.stagingOnly || !prod,'档案标为仅测试号，但已有正式号回执，请人工核对')
  inspectSource(source,{singleProd})
  const hasListing=!singleProd || existsSync(join(source,'release.en.json'))
  const listing=hasListing ? readListing(source) : undefined
  const listingDigest=listing ? sha(JSON.stringify(listing)) : undefined
  const waitMs=Number(process.env.CONTENT_RSI_V4_REVIEW_WAIT_MS??1_200_000)
  check(Number.isSafeInteger(waitMs)&&waitMs>=0,'CONTENT_RSI_V4_REVIEW_WAIT_MS 无效')
  // 首发中断后，最多等原交付自然释放多久再自动重传。设为 0 时只核对一次。
  const idleMs=Number(process.env.CONTENT_RSI_V4_RETRY_WAIT_MS??pace.idleMs)
  check(Number.isSafeInteger(idleMs)&&idleMs>=0,'CONTENT_RSI_V4_RETRY_WAIT_MS 无效')
  check(!existsSync(join(dir,'origin/record.json')) || prod,'旧作缺原正式回执，禁止自动新建项目')
  const launch=launchCard(dir,g)
  if(launch){
    verifyClient(source,launch,g.launchTrial!)
    const expired=experiments(launch).map(c=>Date.now()>=Date.parse(c.endsAt))
    if(expiredControl)check(expired.every(Boolean),'尚有实验未到期，不能作为到期对照版发布')
    check(staging || prod || !expired.some(Boolean) || expiredControl,'首发实验已过期，全部到期且核实原体验后可手动 publish --expired-control')
  }
  check(!expiredControl || launch,'仅用于已到期的首发实验')
  const accounts=g.stagingOnly ? stagingAccount() : configureAccounts(dir,{singleProd:prodOnly,prodUid:g.prodUid})
  // A replaced cover reaches staging first, so the two receipts may briefly differ.
  check(!prod || !staging || staging.projectId!==prod.projectId,'两端发布档案冲突，请人工核对')
  for(const prior of [staging,prod]){
    if(!prior)continue
    const account=accounts[prior.target]
    check(account && prior.profile===account.profile && prior.gameId===g.gameId,'绑定与当前作品或账号不符')
    id(prior.projectId,'项目号，缺失时请核对上次操作')
    check((singleProd || prior.coverDigest) && (prior.digest!==digest || prior.listingDigest===listingDigest),'发布文案或封面记录异常')
    if(prior.digest===digest)check(prior.runId===g.current.runId && prior.methodId===g.current.methodId,
      '同一成品与原签收轮次不符，请人工核对')
    if(prior.status==='live'){
      id(prior.taskId,'已发布提交号')
      check(prior.step==='release-status','缺少公开核验回执')
    }else{
      check(prior.digest===digest,'上次发布未决且成品已变，请人工核对')
    }
  }
  // 改版要先发测试端。先在本机确认正式号和查态工具可用，正式交付时再按原绑定复核。
  if(candidate && staging && staging.digest!==digest && prod?.status==='live' &&
     accounts.prod && accounts.prod.accountId!=='explicit')
    await productionReader(accounts.prod.accountId,accounts.prod.profile,accounts.binary)
  // 画封面和上传之前。
  await clearance(dir,g,source,signal,log,!candidate)
  let image:{cover?:Buffer, coverDigest?:string}={}
  if(singleProd){
    const pin=readPin(dir,g.gameId)
    const pinned=pin?.digest ?? prod!.coverDigest
    if(pinned){
      const file=coverFile(dir,pinned), cover=readFileSync(file)
      check(sha(cover)===pinned,'封面存档与摘要不符，停止发布，不会重新生成')
      image={cover,coverDigest:pinned}
    }
  }else{
    image=await ensureCover(dir,g,staging,signal,log)
  }
  for(const prior of [staging,prod]){
    if(prior && prior.status!=='live')check((prior.coverDigest??'')===(image.coverDigest??''),'上次发布未决且封面已更换，请人工核对')
  }
  if(candidate)check(g.stagingOnly ? staging : prod && (staging || singleProd),'改版必须保留原项目绑定')
  const product={dir,candidate,gameId:g.gameId,...g.current,listing,listingDigest,...image}
  const send=async(target:'staging'|'prod', refresh=false)=>{
    signal.throwIfAborted()
    log('正在核对或发布'+(target==='staging'?'测试号':'正式号'))
    const account=accounts[target]
    check(account,'缺少发布账号')
    const result=await publishTarget(product,target,account,accounts.binary,signal,log,waitMs,refresh,undefined,{pace:{idleMs},...(prodOnly?{singleProd:true}:{})})
    check(result.status==='live' && result.step==='release-status' && result.digest===digest &&
      (result.coverDigest??'')===(image.coverDigest??'') && result.listingDigest===listingDigest,'本版尚未确认公开，暂停后续发布')
    return result
  }
  const test=prodOnly ? undefined : await send('staging',prod?.status!=='live'||prod.digest!==digest||prod.coverDigest!==image.coverDigest)
  // 仅测试号到此为止，转正式号要用 publish --prod。
  if(g.stagingOnly)return {staging:test}
  const live=await send('prod',!!candidate)
  if(launch)confirmLaunch(dir,g,live)
  return {staging:test,prod:live}
}
