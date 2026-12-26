// 发到哪一步。只发测试号的选择写在作品档案里，制作、续作、发布和批量队列都照它执行，
// 转正式号只能由 publish --prod 明确提出。都在作品写锁内调用。
import { logState, type Game } from '../workshop/ledger.ts'
import { latest } from './index.ts'
import { check } from './loopit.ts'

export function keepToStaging(dir:string, g:Game) {
  if (g.stagingOnly) return
  check(!latest(dir,'prod'),'正式号已有发布记录，不能改为仅测试号')
  check(!g.launchTrial,'首发实验要在正式号上进行，不能仅发测试号')
  g.stagingOnly = true
  logState(dir,g,'staging-only')
}
// 先记下再发布。中途断开后，不带选项的 publish 就能接着办完正式号。
export function allowProd(dir:string, g:Game) {
  check(g.status==='ready' && g.current && g.run.phase==='done','还没有验收通过的成品，不能转正式号')
  if (g.stagingOnly===false) return
  g.stagingOnly = false
  logState(dir,g,'prod-allowed')
}
