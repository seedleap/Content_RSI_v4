import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Receipt } from '../release/index.ts'
import { captureDelivery, inspectInterruption } from '../release/recovery.ts'
import { digestSource, readJSON, repo, sha, writeJSON } from '../workshop/files.ts'

const posix={skip:process.platform==='win32' && 'POSIX executable fixtures'}
const probe=['release-status','link','pull','release-status']

test('first upload can be inspected after a hard stop with only the pre-upload receipt',async t=>{
  const temp=mkdtempSync(join(tmpdir(),'Content_RSI_v4-pending-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  const local=join(temp,'.loopit','local')
  mkdirSync(local,{recursive:true})
  const state:Receipt={gameId:'first-game',releaseId:'r1',runId:'run01',profile:'staging',
    methodId:'method1',digest:'game1',coverDigest:'cover1',target:'staging',projectId:'first-project',
    step:'publish',status:'pending',baseTaskId:null,checkedAt:'2026-12-14T12:00:00Z'}
  writeJSON(join(local,'project.json'),{project_id:state.projectId,base_task_id:null})
  writeFileSync(join(local,'delivery.json'),'{"task_id":90071992547409931234,"other":"private-fixture"}')
  captureDelivery(temp,state)
  assert.equal(state.deliveryTaskId,'90071992547409931234')
  assert.equal(state.taskId,undefined)
  assert.doesNotMatch(JSON.stringify(state),/private-fixture/)
  const calls:string[]=[]
  const result=await inspectInterruption(temp,join(temp,'no-history'),state,async(cwd,op)=>{
    calls.push(op)
    if(op==='release-status')return JSON.stringify([{projectId:state.projectId,status:'draft',publication:{state:'draft'}}])
    const dir=join(cwd,'.loopit','local')
    if(op==='link')mkdirSync(dir,{recursive:true})
    writeJSON(join(dir,'project.json'),{project_id:state.projectId,base_task_id:op==='pull'?state.deliveryTaskId:null})
    return op==='pull'?'Pulled 2 files. The next delivery is based on task '+state.deliveryTaskId+'.':''
  })
  assert.equal(result.state,'committed')
  assert.deepEqual(calls,probe)
})

// All child processes use a private HOME and an isolated PATH with exactly two fake tools.
function interrupted(t:TestContext,failure='interrupted'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-interrupted-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const gameId='interrupted',games=join(root,'games'),dir=join(games,gameId),src=join(dir,'current')
  const bin=join(root,'bin'),prod=join(root,'prod'),archive=join(dir,'releases')
  const env={HOME:join(root,'home'),TMPDIR:root,PATH:bin,CONTENT_RSI_V4_GAMES_DIR:games,
    CONTENT_RSI_V4_EXPLORE_TOOL:join(root,'missing.py'),
    CONTENT_RSI_V4_LOOPIT_BIN:join(bin,'fake-loopit'),CONTENT_RSI_V4_PROD_HOME:prod,
    CONTENT_RSI_V4_STAGING_HOME:join(root,'staging')}
  for(const path of [bin,prod,env.HOME,env.CONTENT_RSI_V4_STAGING_HOME,archive,join(src,'server'),join(src,'public')])
    mkdirSync(path,{recursive:true})
  for(const file of ['package.json','pnpm-lock.yaml','server/package.json','server/pnpm-lock.yaml','public/colyseus.json'])
    writeFileSync(join(src,file),'{}')
  writeFileSync(join(src,'README.md'),'Dodge the obstacles and race through the valley.')
  writeJSON(join(src,'release.en.json'),{title:'Valley',description:'Race through the valley.'})
  const cover=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBApvy8ZAAAAAASUVORK5CYII=','base64')
  mkdirSync(join(archive,'covers'))
  writeFileSync(join(archive,'covers',sha(cover)),cover)
  const record=join(dir,'game.json'),file=join(archive,'prod.json'),history=join(dir,'releases.jsonl')
  const script=`#!${process.execPath}
const fs=require('node:fs'),assert=require('node:assert/strict')
const root=${JSON.stringify(root)},args=process.argv.slice(2),op=args[0]
const mode=fs.readFileSync(root+'/mode','utf8'),log=root+'/calls'
const option=k=>args[args.indexOf(k)+1],projectId='prod-project'
const task='delivery-2'
if(process.env.LOOPIT_HOME===root+'/staging'){
  assert.equal(op,'release-status')
  assert.equal(option('--project'),'test-project')
  console.log(JSON.stringify([{projectId:'test-project',status:'live',publication:{state:'live',task_id:'test-task'}}]))
  process.exit(0)
}
assert.ok(process.cwd().startsWith(root+'/')&&!process.cwd().startsWith(root+'/games/'))
fs.appendFileSync(log,op+'\\n')
const binding='.loopit/local/project.json',read=()=>JSON.parse(fs.readFileSync(binding,'utf8'))
const bind=base_task_id=>fs.writeFileSync(binding,JSON.stringify({project_id:projectId,base_task_id}))
const out=x=>console.log(JSON.stringify(x))
if(op==='install'||op==='run'){
  assert.equal(process.env.LOOPIT_HOME,undefined)
  if(op==='run'){fs.mkdirSync('dist');fs.writeFileSync('dist/index.html','ok')}
  process.exit(0)
}
assert.equal(process.env.LOOPIT_HOME,root+'/prod')
switch(op){
  case 'deploy-colyseus':
    assert.deepEqual(read(),{project_id:projectId,base_task_id:'delivery-1'})
    fs.writeFileSync('.loopit/local/delivery.json',JSON.stringify({
      task_id:task,idempotency_key:'fixture-private-marker',extra:'fixture-private-marker'}))
    if(mode==='deploy-lost')process.exit(23)
    out({kind:'game.colyseus',status:'registered',projectId,deployment:{deployed:true,projectId,taskId:task}});break
  case 'publish':
    if(mode==='rejected'){console.error('source_changed fixture-private-marker');process.exit(23)}
    if(mode==='conflict'){
      fs.unlinkSync('.loopit/local/delivery.json')
      bind('other-task');out({kind:'game.publication',status:'published',projectId,task_id:'other-task'});break
    }
    console.error('ECONNRESET fixture-private-marker');process.exit(23)
  case 'link':
    assert.equal(option('--project'),projectId);assert.deepEqual(fs.readdirSync('.'),[])
    fs.mkdirSync('.loopit/local',{recursive:true});bind(null);break
  case 'pull':{
    const task=mode==='different'?'unrelated':mode==='unchanged'?'delivery-1':'delivery-2'
    bind(task)
    if(mode==='busy')console.log('A task or a delivery is running for this project. This is the source of the last commit before it.')
    if(mode==='uncommitted')console.log('The project also has uncommitted work from a failed or cancelled cloud task. It is not part of this source.')
    console.log('Pulled 2 files. The next delivery is based on task '+task+'.')
    break
  }
  case 'release':
    assert.deepEqual(read(),{project_id:projectId,base_task_id:task})
    assert.equal(option('--description'),'Race through the valley.')
    assert.equal(option('--visibility'),'public')
    assert.equal(option('--allow-remix'),'false')
    assert.ok(fs.existsSync(option('--cover')))
    if(mode==='lost-response')process.exit(24)
    break
  case 'release-status':assert.equal(option('--project'),projectId);break
  default:throw Error('Unexpected operation')
}
if(op==='release'||op==='release-status'){
  const calls=fs.readFileSync(log,'utf8').trim().split('\\n')
  const changed=mode==='drift'&&calls.at(-2)==='pull'
  const task_id=calls.includes('release')?task:changed?'different':'delivery-1'
  out([{projectId:mode==='wrong-project'?'elsewhere':projectId,status:'live',publication:{state:'live',task_id,visibility:'public'}}])
}
`
  for(const path of [join(bin,'pnpm'),env.CONTENT_RSI_V4_LOOPIT_BIN])writeFileSync(path,script,{mode:0o700})
  const calls=()=>readFileSync(join(root,'calls'),'utf8').trim().split('\n')
  const receipt=()=>readJSON<Receipt>(file)
  function invoke(mode:string,ok:boolean){
    writeFileSync(join(root,'mode'),mode)
    const r=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),
      'publish',gameId],{env,cwd:root,encoding:'utf8',timeout:20000})
    assert.ifError(r.error)
    assert.doesNotMatch(r.stdout+r.stderr+readFileSync(history,'utf8')+readFileSync(file,'utf8'),/fixture-private-marker|idempotency_key/)
    assert.equal(r.status,ok?0:1,mode+' '+r.stderr)
    assert.equal(JSON.parse(r.stdout).publication,ok?'live':'incomplete',r.stdout)
  }
  const current={runId:'revision2',methodId:'a'.repeat(64),digest:digestSource(src)}
  const game={schemaVersion:1,gameId,status:'ready',current,run:{...current,phase:'done'},
    evidence:{core:'verified',action:'tap',steps:1,share:'verified',digest:current.digest}}
  writeJSON(record,game)
  const common={gameId,...current,coverDigest:sha(cover),status:'live',step:'release-status',
    listingDigest:sha(JSON.stringify(readJSON(join(src,'release.en.json'))))}
  const prior={...common,runId:'revision1',digest:'b'.repeat(64),releaseId:'p1',target:'prod',profile:sha(prod),
    projectId:'prod-project',taskId:'delivery-1'}
  writeJSON(file,prior)
  writeFileSync(history,JSON.stringify(prior)+'\n')
  writeJSON(join(archive,'staging.json'),{...common,releaseId:'s2',target:'staging',
    profile:sha(env.CONTENT_RSI_V4_STAGING_HOME),projectId:'test-project',taskId:'test-task'})
  invoke(failure,false)
  const deployed=failure!=='deploy-lost'
  assert.deepEqual(calls(),['install','install','run','deploy-colyseus',...(deployed?['publish']:[])])
  const pending=receipt()
  assert.equal(pending.status,'unknown')
  assert.equal(pending.step,deployed?'publish':'deploy-colyseus')
  assert.equal(pending.baseTaskId,'delivery-1')
  assert.equal(pending.deliveryTaskId,'delivery-2')
  assert.equal(pending.taskId,undefined)
  if(failure!=='conflict')assert.equal(pending.diagnostic?.exitCode,23)
  assert.deepEqual(JSON.parse(readFileSync(history,'utf8').trim().split('\n').at(-1)!),pending)
  return {invoke,calls,receipt,pending,record,game}
}

for(const failure of ['conflict','rejected','deploy-lost']){
  test('keeps the original delivery but refuses review after '+failure,posix,t=>{
    const f=interrupted(t,failure)
    if(failure==='conflict')assert.equal(f.pending.diagnostic?.reason,'validation')
    if(failure==='rejected')assert.equal(f.pending.diagnostic?.detail,'source_changed …')
    const before=f.calls()
    f.invoke('committed',false)
    assert.deepEqual(f.calls(),before)
    assert.deepEqual(f.receipt(),f.pending)
  })
}

test('resume sends only the verified committed upload for review, once',posix,t=>{
  const f=interrupted(t)
  for(const mode of ['busy','uncommitted','unchanged','different','wrong-project','drift']){
    const before=f.calls().length
    f.invoke(mode,false)
    assert.deepEqual(f.calls().slice(before),probe.slice(0,f.calls().length-before))
    assert.deepEqual(f.receipt(),f.pending)
  }
  const start=f.calls().length
  writeJSON(f.record,{...f.game,current:{...f.game.current,runId:'different-run'}})
  f.invoke('committed',false)
  writeJSON(f.record,f.game)
  assert.equal(f.calls().length,start)
  f.invoke('committed',true)
  assert.deepEqual(f.calls().slice(start),[...probe,'release','release-status'])
  assert.equal(f.receipt().status,'live')
  assert.equal(f.receipt().taskId,'delivery-2')
  f.invoke('committed',true)
  assert.equal(f.calls().filter(op=>op==='release').length,1)
})

test('a lost review response during recovery can only be checked, never submitted again',posix,t=>{
  const f=interrupted(t)
  f.invoke('lost-response',false)
  assert.equal(f.receipt().step,'release')
  assert.equal(f.receipt().taskId,'delivery-2')
  f.invoke('committed',true)
  assert.equal(f.receipt().status,'live')
  assert.equal(f.calls().filter(op=>op==='release').length,1)
})
