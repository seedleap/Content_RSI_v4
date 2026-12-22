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
// The public receipt remains the old live task. Only the Creator upload link
// uses the newer, already committed source. A marker alone is never sufficient.
export async function deliveryParent(product:Product, live:Receipt, reader:Reader, signal:AbortSignal){
  if(!product.candidate || !uuid.test(product.runId))return
  const folder=join(product.dir,'revisions',product.runId)
  const marker=join(folder,'delivery-parent.json')
  if(!lstatSync(marker,{throwIfNoEntry:false}))return
  const pin=readJSON<{rid:string,prior:string,task:string,receiptHash:string}>(exact(marker))
  requireThat(reader && pin.rid===product.runId && uuid.test(pin.prior) && pin.prior!==pin.rid &&
    resolve(product.candidate)===resolve(folder,'accepted') && live.status==='live' &&
    live.step==='release-status' && live.gameId===product.gameId && live.taskId && live.target==='prod')
  const prior=join(product.dir,'revisions',pin.prior)
  const archived=exact(join(prior,'superseded.json'))
  const record=readJSON<{successor:string,receipt:Receipt,publicReceipt:Receipt}>(archived)
  const old=record.receipt
  requireThat(record.successor===pin.rid && pin.receiptHash===sha(readFileSync(archived)) &&
    isDeepStrictEqual(record.publicReceipt,live) && old.target==='prod' && old.gameId===live.gameId &&
    old.runId===pin.prior && old.projectId===live.projectId && old.profile===live.profile &&
    old.status==='unknown' && !old.resumeBlocked && ['release','release-preflight'].includes(old.step) &&
    old.baseTaskId===live.taskId && pin.task && pin.task!==live.taskId && old.taskId===pin.task &&
    old.deliveryTaskId===pin.task && old.digest!==product.digest && !existsSync(join(prior,'accepted.json')))
  const rows=readFileSync(exact(join(product.dir,'releases.jsonl')),'utf8').trim().split('\n')
    .filter(Boolean).map(line=>JSON.parse(line) as Receipt)
  requireThat(isDeepStrictEqual(rows.findLast(x=>x.target==='prod' && x.status!=='failed'),old))
  assertDigest(join(prior,'accepted'),old.digest)
  requireThat((await reader(old,signal)).stage==='ready')
  signal.throwIfAborted()
  return pin.task
}
