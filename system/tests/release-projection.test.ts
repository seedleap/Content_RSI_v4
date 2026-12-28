import {test} from 'node:test'
import assert from 'node:assert/strict'
import {CommandFailure,releaseResult,uncertainUpload} from '../release/diagnostics.ts'
import {verifyReleaseLink,publicBeforeRelease} from '../release/loopit.ts'
test('同一正式端提交后的只读查态只认原基线或当前精确任务',()=>{
 const pid='test',base={projectId:pid,taskId:'1'},next={projectId:pid,taskId:'2'}
 function data(task_id:string,state='live',override={}){
   return JSON.stringify({results:[{projectId:pid,status:state,publication:{project_id:pid,visibility:'public',allow_remix:true,task_id,state,...override}}]})
 }
 assert.equal(publicBeforeRelease(data('1'),base,next),'baseline')
 assert.equal(publicBeforeRelease(data('1','live',{allow_remix:false}),base,next),'baseline')
 assert.equal(publicBeforeRelease(data('2'),base,next),'live')
 assert.equal(publicBeforeRelease(data('2','in_review'),base,next),'in_review')
 assert.equal(publicBeforeRelease(data('2','live',{allow_remix:undefined,allowRemix:true}),base,next),'live')
 for(const flags of [{allow_remix:false},{allow_remix:undefined},{allowRemix:false},{allow_remix:false,allowRemix:true},{allow_remix:'true'}])
   assert.throws(()=>publicBeforeRelease(data('2','live',flags),base,next),/Remix/)
 for(const invalid of [data('3'),data('1','in_review'),data('2','live',{project_id:'other'}),data('2','live',{visibility:'private'}),'{}'])
    assert.throws(()=>publicBeforeRelease(invalid,base,next))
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
const doc={summary:{total:1,live:0,in_review:0,private:0,failed:1,unknown:0},results:[{projectId:'one',status:'failed',workspace:'/private/test-private',error:{code:'REVIEW_REJECTED',message:'account test-private EACCES HTTP 400',retryable:true}}]}
test('bound one-row result and privacy',()=>{
 const e=new CommandFailure('loopit','release',459,{code:1,stdout:JSON.stringify(doc)},'command','one')
 assert.deepEqual(e.diagnostic.releaseResult,{code:'REVIEW_REJECTED',status:'failed',detail:'account … EACCES HTTP 400'})
 // 只有这一行自己的状态算数，说明文字不参与判断。
 assert.equal(e.diagnostic.httpStatus,undefined)
 assert.equal(e.diagnostic.rejected,undefined)
 assert.doesNotMatch(String(e)+JSON.stringify(e),/test-private|retryable/)
 assert.equal(uncertainUpload(e.diagnostic),false)
})
test('no detail from wrong binding or conflicting counts',()=>{
 assert.equal(releaseResult(JSON.stringify(doc),'two'),undefined)
 assert.equal(releaseResult(JSON.stringify(doc)),undefined)
 assert.equal(releaseResult(JSON.stringify({...doc,results:[...doc.results,...doc.results]}),'one'),undefined)
 assert.equal(releaseResult(JSON.stringify({...doc,summary:{...doc.summary,live:1}}),'one'),undefined)
 assert.equal(releaseResult('{','one'),undefined)
})
test('only exact known publication preconditions become a block reason',()=>{
 const read=(message:string,project='one')=>releaseResult(JSON.stringify({...doc,results:[{
   projectId:'one',status:'failed',error:{code:'NOT_PUBLISHABLE',message,fix:'private',retryable:true}
 }]}),project)
 const running='A newer version of this game is still being built or delivered.'
 const base={status:'failed',code:'NOT_PUBLISHABLE'}
 assert.deepEqual(read(running),{...base,blockReason:'task_running'})
 assert.deepEqual(read('The build of this version is still being prepared.'),{...base,blockReason:'artifacts_pending'})
 for(const reason of ['no_build','task_deleted','artifacts_invalid','task_failed','multiplayer_required'])
   assert.deepEqual(read('This game has no playable build to publish ('+reason+').'),{...base,blockReason:reason})
 for(const message of [running+' later','This game has no playable build to publish (other).'])
   assert.deepEqual(read(message),{...base,detail:message})
 assert.equal(read(running,'elsewhere'),undefined)
})
test('service codes are normalized, odd codes are dropped and messages are redacted',()=>{
 const fixture=(code:unknown,message='',status='failed')=>new CommandFailure('loopit','release',425,{code:1,stdout:JSON.stringify({
   ...doc,summary:{...doc.summary,failed:0,[status]:1},results:[{projectId:'one',status,error:{code,message,fix:'do not expose me'}}]
 })},'command','one')
 const a=fixture('HTTP_422','Cover missing: /private/secret')
 assert.match(String(a),/release 执行失败（failed，HTTP_422，Cover missing: …，退出码 1/)
 assert.equal(fixture('project-busy').diagnostic.releaseResult?.code,'PROJECT_BUSY')
 assert.deepEqual(fixture('session 1b9d6bcd','no permission for user alice','unknown').diagnostic.releaseResult,
   {status:'unknown',detail:'no permission for user …'})
 assert.doesNotMatch(JSON.stringify(a)+String(a),/do not expose|secret/i)
 assert.equal(uncertainUpload(a.diagnostic),false)
})
