// A single-production migration can have its own already deployed services.
// Only a previous, fully reconciled public source can establish this provenance.
// The editable revision and its evidence are never a source of trust.
import { isDeepStrictEqual as equal } from 'node:util'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { digestSource, nonClientDigest, sha } from './files.ts'
import type { Game, Snapshot } from './ledger.ts'
import type { Receipt } from '../release/index.ts'
import { publicationRev } from '../release/revs.ts'

type Revision = {
  id:string, phase:string, base:Snapshot, prod:Receipt, staging?:Receipt,
  next?:Snapshot, cardHash?:string, restoreFrom?:string|null
}
type Published = {status:string, audit:string, visibility:string, task:string, project:string}
type Pull = {before:Published, after:Published, pulled:{projectId:string,taskId:string},digest:string}

function bytes(file:string) {
  const entry=lstatSync(file)
  if(!entry.isFile() || realpathSync(file)!==file)throw Error('签收记录路径异常')
  return readFileSync(file)
}
function record<T>(file:string):T {
  return JSON.parse(bytes(file).toString('utf8'))
}
function source(dir:string) {
  if(realpathSync(dir)!==dir)throw Error('签收源码路径异常')
  return digestSource(dir)
}
function matches(s:Snapshot, r:Receipt) {
  return s.runId===r.runId && s.digest===r.digest && s.methodId===r.methodId
}
function live(r:Receipt, owner:Receipt) {
  return r.target==='prod' && r.gameId===owner.gameId && r.projectId===owner.projectId &&
    r.profile===owner.profile && r.status==='live' && r.step==='release-status' && !r.resumeBlocked &&
    !!r.releaseId && !!r.taskId && !!r.digest && !!r.methodId
}

// Exact, ordered inheritance. A later client-only revision may follow the chain
// back to the verified pull, but cannot introduce a new service or mix versions.
export function hasPublishedFoundation(current:string, work:string) {
  if(basename(current)!=='current' || current===work)return false
  try{
    const dir=dirname(current)
    const game=record<Game>(join(dir,'game.json'))
    const revision=record<Revision>(join(dir,'revision.json'))
    const owner=record<Receipt>(join(dir,'releases/prod.json'))
    const official=record<{gameId:string,profile:string}>(join(dir,'releases/official.json'))
    if(!owner.projectId || !owner.profile || owner.gameId!==basename(dir) ||
       game.gameId!==owner.gameId || game.status!=='ready' || game.run.phase!=='done' ||
       game.run.runId!==owner.runId || game.run.methodId!==owner.methodId ||
       official.gameId!==game.gameId || official.profile!==owner.profile ||
       !game.current || !matches(game.current,owner) || !matches(revision.base,owner) ||
       revision.staging || lstatSync(join(dir,'releases/staging.json'),{throwIfNoEntry:false}) ||
       revision.restoreFrom!==null || revision.phase!=='editing' ||
       !/^[a-f0-9-]{36}$/.test(revision.id) || revision.id===owner.runId ||
       !equal(revision.prod,owner) || !live(owner,owner) ||
       source(current)!==owner.digest)return false

    // The actual build must be for the active candidate. Keep the entire non-client
    // input (including scripts, patch files, config and locks) fixed for this path.
    const candidate=source(work)
    if(candidate===owner.digest || candidate!==source(join(dir,'revisions',revision.id,'work')))return false
    const stable=nonClientDigest(current)
    if(nonClientDigest(work)!==stable)return false

    const history=bytes(join(dir,'releases.jsonl')).toString('utf8').trim().split('\n')
      .map(line=>JSON.parse(line) as Receipt).filter(row=>row.target==='prod')
    let pos=history.length-1
    let receipt=owner
    const seen=new Set<string>()
    while(pos>=0) {
      const id=receipt.runId
      if(!/^[a-f0-9-]{36}$/.test(id) || seen.has(id) || !live(receipt,owner) ||
         receipt.dock!=='bound' || !equal(history[pos],receipt) || !receipt.publicationRev ||
         receipt.publicationRev!==publicationRev(receipt.digest,id))return false
      seen.add(id)
      const archive=join(dir,'revisions',id)
      const done=record<Revision>(join(archive,'completed.json'))
      const original=join(archive,'work')
      if(done.phase!=='done' || done.id!==id || done.staging || !done.next ||
         !matches(done.next,receipt) || !live(done.prod,owner) || !matches(done.base,done.prod) ||
         done.prod.taskId!==receipt.baseTaskId || done.prod.taskId===receipt.taskId ||
         source(original)!==receipt.digest || nonClientDigest(original)!==stable ||
         source(join(archive,'previous'))!==done.base.digest)return false
      const card=join(archive,'card.json')
      if(done.cardHash || lstatSync(card,{throwIfNoEntry:false}) || lstatSync(join(original,'src/experiment.ts'),{throwIfNoEntry:false})){
        const accepted=record<{project:string,task:string,release:string,publication:string,cardHash:string}>(join(archive,'accepted.json'))
        const raw=bytes(card), plan=JSON.parse(raw.toString('utf8'))
        if(!done.cardHash || sha(raw)!==done.cardHash || accepted.cardHash!==done.cardHash ||
           plan.project!==receipt.projectId || plan.publication!==receipt.publicationRev ||
           accepted.project!==receipt.projectId || accepted.task!==receipt.taskId ||
           accepted.release!==receipt.releaseId || accepted.publication!==receipt.publicationRev)return false
      }
      const reconciliation=join(archive,'evidence','reconciliation')
      const proof=join(reconciliation,'post-verified.json')
      if(lstatSync(proof,{throwIfNoEntry:false})){
        const pull=record<Pull>(proof)
        return equal(record<Receipt>(join(reconciliation,'receipt.json')),receipt) &&
          pull.digest===receipt.digest && pull.pulled.projectId===receipt.projectId &&
          pull.pulled.taskId===receipt.taskId && [pull.before,pull.after].every(check=>
            check.project===receipt.projectId && check.task===receipt.taskId &&
            check.status==='live' && check.audit==='approved' && check.visibility==='public')
      }
      receipt=done.prod
      pos--
      while(pos>=0 && history[pos].status!=='live')pos--
    }
  }catch{
    // Incomplete, malformed, moved or linked archives provide no compatibility grant.
  }
  return false
}
