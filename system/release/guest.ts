import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { verifyShare } from '../workshop/check.ts'
import { assertDigest, copySource } from '../workshop/files.ts'
import { heavy } from '../workshop/heavy.ts'
import { evidenceOf, logState, type Game } from '../workshop/ledger.ts'
import { keepScene, sceneDir } from '../workshop/scene.ts'
import { install } from '../workshop/preview.ts'
import { environmentFailure, isLate, type Report } from '../workshop/runtime.ts'
import { latest } from './index.ts'

// 公开前的硬门槛：没登录的外部玩家能从分享页打开、同房、互见和操作。没有手动放行的选项。
// 正式号已经公开的同一成品只是核对回执或换封面，不再拦。不在 1214 底座上的外来旧作没有可测的房间页，按原来的验收。
export function cleared(dir:string, g:Game) {
  const e = evidenceOf(g), prod = latest(dir,'prod')
  return e?.share==='verified' || (e?.core==='verified' && e.action==='legacy-build') ||
    (prod?.status==='live' && prod.digest===g.current?.digest)
}

// 这道门槛之前签收的成品没有记录，发布时在临时副本里补验一次，通过后记进档案。成品不能再改，
// 所以这里不要求 together 钩子。首个核心操作原先就未证实、由人工确认过的，也不在这里再要求一次。
// 改版候选还没换成当前版本，keep 为假时只带在这次发布里，由改版流程换版时一起写入。
export async function clearance(dir:string, g:Game, source:string, signal:AbortSignal, log:Report, keep=true) {
  if (cleared(dir,g)) return
  const {digest} = g.current!, seen = evidenceOf(g)
  log('本作还没有未登录分享页的验收记录，发布前补验')
  const temp = realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-guest-')))
  const scene = (e:unknown,retried=false) => {
    if (!signal.aborted && !environmentFailure(e)) keepScene(e,{temp,source,into:sceneDir(dir,g),gameId:g.gameId,retried},log)
  }
  try {
    copySource(source,temp)
    assertDigest(temp,digest)
    await heavy(dirname(dir),signal,log,async () => {
      await install(temp,signal)
      await install(join(temp,'server'),signal)
      const examine = () => verifyShare(temp,signal,log,{hook:false,core:seen?.core==='verified'})
      await examine().catch(e => {
        if (signal.aborted || !isLate(e)) throw e
        scene(e,true)
        log('分享页试玩超时，可能是本机太慢，原样重试一次')
        return examine()
      })
    })
  } catch (e) {
    scene(e)
    throw e
  } finally { rmSync(temp,{recursive:true,force:true}) }
  g.evidence = {...(seen ?? {core:'unverified' as const,problem:'缺少验收证据'}),share:'verified',digest}
  if (keep) logState(dir,g,'guest-share')
}
