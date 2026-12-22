import {test} from 'node:test'
import assert from 'node:assert/strict'
import {CommandFailure,releaseResult,uncertainUpload} from '../release/diagnostics.ts'
import {verifyReleaseLink,publicBeforeRelease} from '../release/loopit.ts'
test('同一正式端提交后的只读查态只认原基线或当前精确任务',()=>{
 const pid='test',base={projectId:pid,taskId:'1'},next={projectId:pid,taskId:'2'}
 function data(task_id:string,state='live',override={}){
   return JSON.stringify({results:[{projectId:pid,status:state,publication:{project_id:pid,visibility:'public',allow_remix:false,task_id,state,...override}}]})
 }
 assert.equal(publicBeforeRelease(data('1'),base,next),'baseline')
 assert.equal(publicBeforeRelease(data('2'),base,next),'live')
 assert.equal(publicBeforeRelease(data('2','in_review'),base,next),'in_review')
 for(const invalid of [data('3'),data('1','in_review'),data('2','live',{project_id:'other'}),data('2','live',{allow_remix:true}),data('2','live',{visibility:'private'}),'{}'])
    assert.throws(()=>publicBeforeRelease(invalid,base,next))
})
test('Dock 类型、部署和健康错误只记分类，不保留原始路径和消息',()=>{
 for(const [text,label] of [['Dock backend type-check failed: TS2307 @supabase/supabase-js','typecheck_dependency'],['Dock health check failed','health'],['Dock deployment failed','deployment']]){
   const err=new CommandFailure('loopit','deploy-dock',451,{code:1,stderr:text+' /private/internal'})
   assert.equal(err.diagnostic.dockFailure,label)
   assert.doesNotMatch(String(err),/internal|supabase/)
   assert.equal(uncertainUpload(err.diagnostic),false)
 }
})
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
test('final link matches one committed task on both new and existing projects',t=>{
 const root=mkdtempSync(join(tmpdir(),'link-fixture-'))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 mkdirSync(join(root,'.loopit/local'),{recursive:true})
 writeFileSync(join(root,'.loopit/local/project.json'),JSON.stringify({project_id:'test-project',base_task_id:'222'}))
 const ok={projectId:'test-project',taskId:'222',deliveryTaskId:'222',baseTaskId:'111'}
 verifyReleaseLink(root,ok)
 verifyReleaseLink(root,{...ok,baseTaskId:null})
 for(const drift of [{projectId:'other'},{taskId:'333'},{deliveryTaskId:'444'},{baseTaskId:'222'},{taskId:undefined}])
   assert.throws(()=>verifyReleaseLink(root,{...ok,...drift}),/交付任务/)
})
const doc={summary:{total:1,live:0,in_review:0,private:0,failed:1,unknown:0},results:[{projectId:'one',status:'failed',workspace:'/private/test-private',error:{code:'REVIEW_REJECTED',message:'test-private EACCES HTTP 400',retryable:true}}]}
test('bound one-row result and privacy',()=>{
 const e=new CommandFailure('loopit','release',459,{code:1,stdout:JSON.stringify(doc)},'command','one')
 assert.deepEqual(e.diagnostic.releaseResult,{code:'REVIEW_REJECTED',status:'failed'})
 assert.doesNotMatch(String(e)+JSON.stringify(e),/test-private|EACCES|HTTP 400|retryable/)
 assert.equal(uncertainUpload(e.diagnostic),false)
})
test('no detail from wrong binding or conflicting counts',()=>{
 assert.equal(releaseResult(JSON.stringify(doc),'two'),undefined)
 assert.equal(releaseResult(JSON.stringify(doc)),undefined)
 assert.equal(releaseResult(JSON.stringify({...doc,results:[...doc.results,...doc.results]}),'one'),undefined)
 assert.equal(releaseResult(JSON.stringify({...doc,summary:{...doc.summary,live:1}}),'one'),undefined)
 assert.equal(releaseResult('{','one'),undefined)
})
test('unknown code and unknown state remain diagnostic only',()=>{
 const msg=JSON.stringify({...doc,summary:{...doc.summary,failed:0,unknown:1},results:[{projectId:'one',status:'unknown',error:{code:'private_user_payload'}}]})
 assert.deepEqual(releaseResult(msg,'one'),{code:'UNCLASSIFIED',status:'unknown'})
})
