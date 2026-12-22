import {test} from 'node:test'
import assert from 'node:assert/strict'
import {classifyReadiness,pollReadiness} from '../release/readiness.ts'
const id={pid:'p',account:'a',task:'new',base:'old'}
const ready=()=>({live:{ok:true,owned:true,pid:'p',account:'a',head:{baseTaskId:'new',busy:false,uncommitted:false},
 publication:{projectId:'p',taskId:'old',visibility:'public',state:'live',auditStatus:'approved'}},
 delivery:{ok:true,taskId:'new',projectId:'p',status:'succeeded'}})
test('head updated while delivery is still running: wait for exact idle commit',async()=>{
 let count=0
 const answer=await pollReadiness(id,async()=>{
  const data=ready()
  if(count===0)data.delivery.status='running'
  data.live.head.busy=count++<2
  return data
 },new AbortController().signal,[1,1])
 assert.equal(answer.stage,'ready')
 assert.deepEqual(answer.observations,['delivery_in_progress','head_not_ready','ready'])
})
test('drift, unknown and aborted reads never turn into permission to submit',async()=>{
 const list=[ready(),ready(),ready(),ready(),ready(),ready()]
 list[0].live.owned=false
 list[1].live.account='changed'
 list[2].live.head.baseTaskId='other'
 list[3].delivery.projectId='other'
 list[4].live.publication.taskId='third'
 list[5].live.publication.visibility='private'
 for(const pair of list) assert.notEqual(classifyReadiness(id,pair),'ready')
 const result=await pollReadiness(id,async()=>{throw Error('private detail')},new AbortController().signal,[1])
 assert.equal(result.stage,'unverified')
 assert.doesNotMatch(JSON.stringify(result),/private/)
 await assert.rejects(pollReadiness(id,async()=>ready(),AbortSignal.abort(),[]))
})
test('already visible never schedules a second release; failed deliveries stop',()=>{
 const r=ready()
 r.live.publication.taskId='new'
 for(const state of ['live','in_review']){
  r.live.publication.state=state
  assert.equal(classifyReadiness(id,r),'already_visible')
 }
 const blocked=ready()
 blocked.delivery.status='failed'
 assert.equal(classifyReadiness(id,blocked),'delivery_failed')
})
test('renewed delivery waits for the exact upload parent, never sends the parent itself',async()=>{
 const expected={...id,parent:'uploaded'}
 const start=ready()
 start.live.head.baseTaskId='uploaded'
 start.delivery.status='running'
 assert.equal(classifyReadiness(id,start),'drift')
 assert.equal(classifyReadiness(expected,start),'delivery_in_progress')
 const pending=structuredClone(start)
 pending.delivery.status='succeeded'
 assert.equal(classifyReadiness(expected,pending),'head_not_ready')
 const queue=[start,pending,ready()]
 const result=await pollReadiness(expected,async()=>queue.shift()!,new AbortController().signal,[1,1])
 assert.deepEqual(result.observations,['delivery_in_progress','head_not_ready','ready'])
 for(const head of ['old','third']){
   pending.live.head.baseTaskId=head
   assert.equal(classifyReadiness(expected,pending),'drift')
 }
 const changed=ready()
 changed.live.publication.taskId='uploaded'
 assert.equal(classifyReadiness(expected,changed),'drift')
 assert.equal(classifyReadiness({...id,parent:'new'},ready()),'drift')
})
