import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { digestSource, readJSON, repo } from '../workshop/files.ts'
import type { Receipt } from '../release/index.ts'

const posix = {skip:process.platform === 'win32' && 'POSIX executable fixtures'}
const first = (target:string) => ['link','deploy-colyseus','deploy-dock','publish','release','release-status'].map(op => target+' '+op)
const update = (target:string) => first(target).slice(1)

function fixture(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-auto-release-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const games=join(root,'games'), id='auto-test', game=join(games,id), current=join(game,'current')
  const bin=join(root,'bin'), log=join(root,'log'), mode=join(root,'mode')
  const cover=join(root,'captured.png')
  for(const folder of [bin,join(root,'home'),join(root,'staging'),join(root,'prod'),join(current,'server'),join(current,'public')]) {
    mkdirSync(folder,{recursive:true})
  }
  // No inherited PATH, user home, Loopit account, key or tool configuration.
  const env:Record<string,string>={
    PATH:bin, HOME:join(root,'home'), TMPDIR:root, CONTENT_RSI_V4_GAMES_DIR:games,
    CONTENT_RSI_V4_LOOPIT_BIN:join(bin,'fake-loopit'), CONTENT_RSI_V4_REVIEW_WAIT_MS:'0',
    CONTENT_RSI_V4_STAGING_HOME:join(root,'staging'), CONTENT_RSI_V4_PROD_HOME:join(root,'prod'),
  }
  for(const f of ['package.json','pnpm-lock.yaml','server/package.json','server/pnpm-lock.yaml','public/colyseus.json'])
    writeFileSync(join(current,f),'{}')
  mkdirSync(join(current,'backend/src'),{recursive:true})
  writeFileSync(join(current,'backend/src/handler.ts'),'export {}')
  writeFileSync(cover,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBApvy8ZAAAAAASUVORK5CYII=','base64'))

  // Only replace the browser capture inside this isolated CLI process.
  writeFileSync(join(game,'cover.png'),'external cover must never be read')
  const hook=join(root,'capture.mjs')
  writeFileSync(hook,`import {registerHooks} from 'node:module'
registerHooks({load(url,context,next){
  if (!url.endsWith('/release/cover.ts')) return next(url,context)
  return {shortCircuit:true,format:'module',source:\`import {copyFileSync,appendFileSync} from "node:fs";
    export function captureCover(_src,path){
      appendFileSync(\${JSON.stringify(process.env.TMPDIR+'/captures')},"1");
      copyFileSync(\${JSON.stringify(process.env.TMPDIR+'/captured.png')},path);
    }\`}
}})`)
  function ready(n:number) {
    writeFileSync(join(current,'README.md'),'点亮所有方块。第 '+n+' 版。')
    writeFileSync(join(current,'release.en.json'), JSON.stringify({title:'Light Up',description:'Tap every tile to light up the board.'}))
    const snapshot={runId:'r'+n,methodId:'a'.repeat(64),digest:digestSource(current)}
    writeFileSync(join(game,'game.json'), JSON.stringify({
      schemaVersion:1,gameId:id,title:'点亮方块',status:'ready',current:snapshot,run:{...snapshot,phase:'done'}
    }))
    return snapshot
  }
  ready(1)
  for(const tool of ['pnpm','fake-loopit']){
    writeFileSync(join(bin,tool),`#!${process.execPath}
const fs = require('node:fs'), assert = require('node:assert/strict')
const root = ${JSON.stringify(root)}, tool = ${JSON.stringify(tool)}
const args = process.argv.slice(2), op = args[0]
const target = process.env.LOOPIT_HOME?.split('/').pop() || 'local'
fs.appendFileSync(root+'/log',target+' '+op+'\\n')
assert.equal(process.env.PATH, root+'/bin')
assert.ok(!process.cwd().startsWith(root+'/games/'))
if(tool==='pnpm'){
  assert.equal(target,'local')
  if(op==='install') assert.ok(args.includes('--frozen-lockfile'))
  else {
    assert.deepEqual(args,['run','build'])
    if(fs.existsSync(root+'/mode')&&fs.readFileSync(root+'/mode','utf8')==='change')fs.writeFileSync('README.md','changed')
    fs.mkdirSync('dist')
    fs.writeFileSync('dist/index.html','test build')
  }
  process.exit(0)
}
assert.ok(['staging','prod'].includes(target))
assert.equal(process.env.LOOPIT_HOME, root+'/'+target)
const option=k=>args[args.indexOf(k)+1]
const stateFile=process.env.LOOPIT_HOME+'/state'
const count=fs.existsSync(stateFile)?Number(fs.readFileSync(stateFile,'utf8')):0
const projectId=target+'-project'
const task=n=>target+'-task-'+n
const binding='.loopit/local/project.json'
const delivery='.loopit/local/delivery.json'
const functionUrl='https://example.org/dock/'+projectId
const deployment={deployed:true,projectId,taskId:task(count+1)}
const bind=base_task_id=>fs.writeFileSync(binding,JSON.stringify({project_id:projectId,base_task_id}))
const out=obj=>console.log(JSON.stringify(obj))
const phase=target==='staging' && fs.existsSync(root+'/mode') ? fs.readFileSync(root+'/mode','utf8') : 'live'
if(op!=='link' && op!=='release-status'){
  assert.deepEqual(JSON.parse(fs.readFileSync(binding,'utf8')),{project_id:projectId,base_task_id:count?task(count):null})
}
switch(op){
  case 'link':
    assert.equal(count,0)
    assert.equal(option('--new'),'Light Up')
    fs.mkdirSync('.loopit/local',{recursive:true})
    bind(null)
    break
  case 'deploy-colyseus':
    fs.writeFileSync(delivery,JSON.stringify({task_id:deployment.taskId}))
    out({kind:'game.colyseus',status:'registered',projectId,deployment})
    break
  case 'deploy-dock':
    assert.equal(JSON.parse(fs.readFileSync(delivery)).task_id,deployment.taskId)
    if(phase==='dock-error'){out({isError:true}); break}
    if(phase==='wrong-task')deployment.taskId='unrelated'
    out({kind:'game.dock',status:'ready',projectId,deployment:{...deployment,healthFingerprint:'ok',functionUrl}})
    break
  case 'publish':
    assert.equal(JSON.parse(fs.readFileSync(delivery)).task_id,deployment.taskId)
    fs.writeFileSync('dist/dock-binding.json',JSON.stringify({schemaVersion:1,projectId,
      formal:{functionUrl:phase==='wrong-binding'?'wrong':functionUrl}}))
    fs.unlinkSync(delivery)
    bind(task(count+1))
    fs.writeFileSync(stateFile,String(count+1))
    out({kind:'game.publication',status:'published',projectId,task_id:task(count+1)})
    break
  case 'release':
  case 'release-status': {
    if(op==='release'){
      assert.equal(option('--description'),'Tap every tile to light up the board.')
      assert.equal(option('--visibility'),'public')
      assert.equal(option('--allow-remix'),'false')
      assert.deepEqual(fs.readFileSync(option('--cover')),fs.readFileSync(${JSON.stringify(cover)}))
    } else assert.equal(option('--project'),projectId)
    if(phase==='unknown'){console.error('test-private-marker');process.exit(2)}
    const publication={state:phase,task_id:task(count),build_id:'b'+count,published_at:'2026-12-14T12:00:00Z'}
    const results=[{projectId,status:phase,publication}]
    out(op==='release'?{results}:results)
    break
  }
  default: throw new Error('unexpected call '+op)
}
`, {mode:0o700})
  }
  function invoke(success:boolean) {
    const result=spawnSync(process.execPath,[
      '--experimental-strip-types','--import',hook,join(repo,'system/cli.ts'),'publish',id
    ],{cwd:root, env, encoding:'utf8', timeout:20000})
    assert.ifError(result.error)
    assert.notEqual(result.status,null)
    assert.doesNotMatch(result.stderr+result.stdout,/test-private-marker/)
    assert.equal(result.status===0,success,result.stderr+result.stdout)
    const row=JSON.parse(result.stdout)
    assert.equal(row.gameId,id)
    assert.equal(row.publication,success?'live':'incomplete')
    return row
  }
  const calls=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n'):[]
  const platform=()=>calls().filter(c=>!c.startsWith('local '))
  const writes=()=>platform().filter(c=>!c.endsWith(' release-status'))
  const receipt=(target:string)=>readJSON<Receipt>(join(game,'releases',target+'.json'))
  return {invoke,env,game,ready,writes,platform,receipt,captures:()=>readFileSync(join(root,'captures'),'utf8'),setPhase:(phase:string)=>writeFileSync(mode,phase)}
}

test('publish stages first, binds two new projects once, reuses both on updates and deduplicates',posix,t=>{
  const f=fixture(t)
  f.invoke(true)
  const initial=[...first('staging'),...first('prod')]
  assert.deepEqual(f.platform(),initial)
  const before=f.writes()
  f.invoke(true)
  assert.deepEqual(f.writes(),before)
  const v2=f.ready(2)
  f.invoke(true)
  assert.equal(f.captures(),'1')
  const extra=f.platform().slice(initial.length).filter(c=>!c.endsWith(' release-status'))
  assert.deepEqual(extra,[...update('staging'),...update('prod')].filter(c=>!c.endsWith(' release-status')))
  for(const target of ['staging','prod']){
    const r=f.receipt(target)
    assert.equal(r.projectId,target+'-project')
    assert.equal(r.status,'live')
    assert.equal(r.dock,'bound')
    assert.equal(r.taskId,target+'-task-2')
    assert.equal(r.runId,v2.runId)
    assert.equal(r.digest,v2.digest)
  }
})

for(const phase of ['dock-error','wrong-task','wrong-binding']){
  test('Creator stops the delivery before public release on '+phase,posix,t=>{
    const f=fixture(t)
    f.setPhase(phase)
    f.invoke(false)
    const uploaded=phase==='wrong-binding'
    assert.deepEqual(f.platform(),first('staging').slice(0,uploaded?4:3))
    const receipt=f.receipt('staging')
    assert.equal(receipt.step,uploaded?'publish':'deploy-dock')
    assert.equal(receipt.resumeBlocked,true)
    f.invoke(false)
    assert.deepEqual(f.platform(),first('staging').slice(0,uploaded?4:3))
  })
}

for(const phase of ['in_review','unknown']){
  test('publish waits for the original staging task after '+phase,posix,t=>{
    const f=fixture(t)
    f.setPhase(phase)
    f.invoke(false)
    const initial=phase==='in_review'?first('staging'):first('staging').slice(0,-1)
    assert.deepEqual(f.platform(),initial)
    assert.equal(f.receipt('staging').status,phase)
    f.invoke(false)
    assert.deepEqual(f.platform(),[...initial,'staging release-status'])
    f.setPhase('live')
    f.invoke(true)
    const done=[...initial,'staging release-status','staging release-status',...first('prod')]
    assert.deepEqual(f.platform(),done)
    assert.equal(f.receipt('staging').status,'live')
    assert.equal(f.receipt('prod').status,'live')
    const writes=f.writes()
    f.invoke(true)
    assert.deepEqual(f.writes(),writes)
  })
}

for(const account of ['CONTENT_RSI_V4_STAGING_HOME','CONTENT_RSI_V4_PROD_HOME']){
  test('missing '+account+' prevents writes to either environment',posix,t=>{
    const f=fixture(t)
    delete f.env[account]
    f.invoke(false)
    assert.deepEqual(f.platform(),[])
  })
}

test('构建过程篡改副本时不能触达发布平台',posix,t=>{
  const f=fixture(t)
  f.setPhase('change')
  f.invoke(false)
  assert.deepEqual(f.platform(),[])
  assert.equal(JSON.parse(readFileSync(join(f.game,'releases.jsonl'),'utf8')).status,'failed')
})

test('未决发布不能套用到新的签收版本',posix,t=>{
  const f=fixture(t)
  f.setPhase('unknown')
  f.invoke(false)
  const before=f.platform()
  f.ready(2)
  f.setPhase('live')
  f.invoke(false)
  assert.deepEqual(f.platform(),before)
})

test('首发截图被改动后不能重截图并触发新提交',posix,t=>{
  const f=fixture(t)
  f.invoke(true)
  const before=f.platform()
  writeFileSync(join(f.game,'releases','covers',f.receipt('staging').coverDigest),'changed')
  f.invoke(false)
  assert.deepEqual(f.platform(),before)
  assert.equal(f.captures(),'1')
})
