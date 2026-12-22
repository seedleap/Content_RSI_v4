import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync,mkdtempSync,realpathSync,writeFileSync,readFileSync,rmSync } from 'node:fs'
import { digestSource,sha,writeJSON } from '../workshop/files.ts'
import { deliveryParent } from '../release/parent.ts'
import { captureDelivery } from '../release/recovery.ts'
import type { Receipt } from '../release/index.ts'

test('续排只改变交付父任务，公开任务、签收和交付记录分别验证',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'parent-test-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const prior=randomUUID(),rid=randomUUID(),a=join(dir,'revisions',prior),b=join(dir,'revisions',rid)
  for(const f of [a,b])mkdirSync(join(f,'accepted'),{recursive:true})
  const live:Receipt={gameId:'game',target:'prod',runId:randomUUID(),profile:'profile',projectId:'pid',
    taskId:'live',digest:'base',status:'live',step:'release-status',methodId:'m',checkedAt:'now',releaseId:'old'}
  const old:Receipt={...live,runId:prior,releaseId:'pending',baseTaskId:'live',taskId:'parent',deliveryTaskId:'parent',
    digest:digestSource(join(a,'accepted')),status:'unknown',step:'release'}
  const product={...live,runId:rid,digest:'new',dir,candidate:join(b,'accepted')}
  const log=join(dir,'releases.jsonl'),record=join(a,'superseded.json'),marker=join(b,'delivery-parent.json')
  const ready=async()=>({stage:'ready' as const,observations:[],waitedMs:0})
  const signal=new AbortController().signal
  const read=()=>deliveryParent(product,live,ready,signal)
  assert.equal(await read(),undefined)
  function register(receipt:Receipt){
    writeFileSync(log,JSON.stringify(receipt)+'\n')
    writeJSON(record,{successor:rid,receipt,publicReceipt:live})
    writeJSON(marker,{rid,prior,task:'parent',receiptHash:sha(readFileSync(record))})
  }
  register(old)
  assert.equal(await read(),'parent')
  await assert.rejects(deliveryParent(product,live,undefined,signal))
  await assert.rejects(deliveryParent(product,live,async()=>({stage:'already_visible',observations:[],waitedMs:0}),signal))
  for(const delta of [{runId:rid},{projectId:'other'},{profile:'wrong'},{status:'live' as const},{step:'publish'},
    {resumeBlocked:true},{baseTaskId:'drift'},{deliveryTaskId:'other'},{taskId:'other'},{digest:'mismatch'}]){
    register({...old,...delta})
    await assert.rejects(read())
  }
  register(old)
  writeFileSync(log,JSON.stringify(live)+'\n')
  await assert.rejects(read())
  register(old)
  writeFileSync(join(a,'accepted','extra'),'changed')
  await assert.rejects(read())
})

test('恢复包的本地绑定须以未公开交付为父，不接受父任务作为新任务',()=>{
  const source=realpathSync(mkdtempSync(join(tmpdir(),'delivery-test-')))
  const link=join(source,'.loopit/local')
  try{
    mkdirSync(link,{recursive:true})
    for(const [base,task,blocked] of [['source','fresh',false],['public','fresh',true],['source','source',true],['source','public',true]] as const){
      writeJSON(join(link,'project.json'),{project_id:'project',base_task_id:base})
      writeJSON(join(link,'delivery.json'),{task_id:task})
      const state={projectId:'project',baseTaskId:'public',uploadParentTaskId:'source'} as Receipt
      captureDelivery(source,state)
      assert.equal(!!state.resumeBlocked,blocked)
      if(!blocked)assert.equal(state.deliveryTaskId,task)
    }
  }finally{rmSync(source,{recursive:true,force:true})}
})
