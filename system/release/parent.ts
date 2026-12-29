import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertDigest, readJSON, sha } from '../workshop/files.ts'
import type { Receipt, Product } from './index.ts'
import type { productionReader } from './readiness.ts'

type Reader=Awaited<ReturnType<typeof productionReader>>
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
function requireThat(value:unknown):asserts value{
  if(!value)throw Error('续排原单、公开基线或云端交付头不符，未发起交付')
}
function exact(file:string){
  requireThat(lstatSync(file).isFile() && realpathSync(file)===resolve(file))
  return file
}
// The host checks this before creating a successor with a failed intermediate upload.
export const supportsInterruptedUploadParent=true

type Pin={rid:string,prior:string,task:string,receiptHash:string}
type Archive={successor:string,receipt:Receipt,publicReceipt:Receipt,kind?:string}

// Only a committed upload can be the parent. An interrupted child is retained
// as evidence, never reused as a parent or silently skipped in the journal.
function trace(product:Product,live:Receipt){
  const revisions=join(product.dir,'revisions')
  const rows=readFileSync(exact(join(product.dir,'releases.jsonl')),'utf8').trim().split('\n')
    .filter(Boolean).map(line=>JSON.parse(line) as Receipt)
    .filter(x=>x.target==='prod' && (x.status!=='failed'||x.taskId||x.deliveryTaskId))
  const failed:Receipt[]=[]
  const visited=new Set<string>()
  let id=product.runId, parent:string|undefined
  while(true){
    requireThat(!visited.has(id))
    visited.add(id)
    const dir=join(revisions,id)
    const pin=readJSON<Pin>(exact(join(dir,'delivery-parent.json')))
    requireThat(pin.rid===id && uuid.test(pin.prior) && !visited.has(pin.prior) &&
      pin.task && pin.task!==live.taskId && (!parent||parent===pin.task))
    parent=pin.task
    const prior=join(revisions,pin.prior)
    const archived=exact(join(prior,'superseded.json'))
    const record=readJSON<Archive>(archived)
    const old=record.receipt
    requireThat(record.successor===id && pin.receiptHash===sha(readFileSync(archived)) &&
      isDeepStrictEqual(record.publicReceipt,live) && old.target==='prod' && old.gameId===live.gameId &&
      old.runId===pin.prior && old.projectId===live.projectId && old.profile===live.profile &&
      old.status==='unknown' && !old.resumeBlocked && old.baseTaskId===live.taskId &&
      !existsSync(join(prior,'accepted.json')) && isDeepStrictEqual(rows.pop(),old))
    assertDigest(join(prior,'accepted'),old.digest)
    if(record.kind!=='failed_upload_parent'){
      requireThat(['release','release-preflight'].includes(old.step) && old.taskId===parent &&
        old.deliveryTaskId===parent && old.digest!==product.digest)
      return {parent,old,failed}
    }
    requireThat(isDeepStrictEqual(readJSON(exact(join(dir,'recovery.json'))),record) &&
      old.step==='publish' && old.dock==='bound' && old.uploadParentTaskId===parent &&
      !old.taskId && !old.listingDigest && !old.coverDigest && old.deliveryTaskId &&
      old.deliveryTaskId!==parent && old.deliveryTaskId!==live.taskId &&
      old.releaseId!==live.releaseId && old.digest!==product.digest &&
      !rows.some(x=>x.runId===old.runId || x.deliveryTaskId===old.deliveryTaskId) &&
      !failed.some(x=>x.deliveryTaskId===old.deliveryTaskId))
    failed.push(old)
    id=pin.prior
  }
}

export async function deliveryParent(product:Product, live:Receipt, reader:Reader|undefined, signal:AbortSignal){
  if(!product.candidate || !uuid.test(product.runId))return
  const folder=join(product.dir,'revisions',product.runId)
  if(!lstatSync(join(folder,'delivery-parent.json'),{throwIfNoEntry:false}))return
  requireThat(reader && resolve(product.candidate)===resolve(folder,'accepted') && live.status==='live' &&
    live.step==='release-status' && live.gameId===product.gameId && live.taskId && live.target==='prod')
  const chain=trace(product,live)
  for(const failed of chain.failed){
    signal.throwIfAborted()
    // Supply the original delivery ID to the read-only probe. The stored
    // receipt deliberately has no committed task ID.
    const result=await reader({...failed,taskId:failed.deliveryTaskId},signal)
    requireThat(result.stage==='delivery_failed')
  }
  requireThat((await reader(chain.old,signal)).stage==='ready')
  signal.throwIfAborted()
  if(chain.failed.length)requireThat(isDeepStrictEqual(trace(product,live),chain))
  return chain.parent
}
