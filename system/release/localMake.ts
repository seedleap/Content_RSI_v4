import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { readGame, logState, type Game } from '../workshop/ledger.ts'
import { latest } from './index.ts'

// Only called under the game lock after explicit publish has confirmed the pinned cover and live status.
export function finishLocalMake(dir:string, original:Game):boolean {
  if(original.localOnly!==true || !original.pendingLocalMake || original.problem ||
     lstatSync(join(dir,'origin'),{throwIfNoEntry:false}))return false
  const g=readGame(dir)
  if(JSON.stringify(g)!==JSON.stringify(original))return false
  const current=g.current
  if(g.status!=='ready'||g.run.phase!=='done'||!current||!current.digest||
     g.pendingLocalMake!==g.run.runId||current.runId!==g.run.runId||current.methodId!==g.run.methodId)return false
  const stage=latest(dir,'staging'), prod=latest(dir,'prod')
  if(!stage||!prod||stage.projectId===prod.projectId||stage.profile===prod.profile ||
     stage.coverDigest!==prod.coverDigest||stage.listingDigest!==prod.listingDigest)return false
  for(const receipt of [stage,prod]){
    if(receipt.gameId!==g.gameId||!receipt.taskId||!receipt.projectId||receipt.resumeBlocked||
       receipt.status!=='live'||receipt.step!=='release-status'||
       receipt.runId!==current.runId||receipt.methodId!==current.methodId||receipt.digest!==current.digest)return false
  }
  g.localOnly=false
  delete g.pendingLocalMake
  logState(dir,g,'local-make-published')
  return true
}
