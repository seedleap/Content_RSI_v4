import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { digestSource, readJSON, repo, sha } from '../workshop/files.ts'
import type { Receipt } from '../release/index.ts'
import type { Pin } from '../release/pin.ts'
import { testPng } from './png.ts'

const posix = {skip:process.platform === 'win32' && 'POSIX executable fixtures'}
const first = (target:string) => ['link','deploy-colyseus','deploy-dock','publish','release','release-status'].map(op => target+' '+op)
const update = (target:string) => first(target).slice(1)
const id = 'auto-test'

function fixture(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-auto-release-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const games=join(root,'games'), game=join(games,id), current=join(game,'current')
  const bin=join(root,'bin'), log=join(root,'log'), mode=join(root,'mode')
  for(const folder of [bin,join(root,'home'),join(root,'staging'),join(root,'prod'),join(current,'server'),join(current,'public')]) {
    mkdirSync(folder,{recursive:true})
  }
  // No inherited PATH, user home, Loopit account, key or tool configuration.
  const env:Record<string,string>={
    PATH:bin, HOME:join(root,'home'), TMPDIR:root, CONTENT_RSI_V4_GAMES_DIR:games,
    CONTENT_RSI_V4_EXPLORE_TOOL:join(root,'missing.py'),
    CONTENT_RSI_V4_LOOPIT_BIN:join(bin,'fake-loopit'), CONTENT_RSI_V4_REVIEW_WAIT_MS:'0',
    CONTENT_RSI_V4_STAGING_HOME:join(root,'staging'), CONTENT_RSI_V4_PROD_HOME:join(root,'prod'),
  }
  for(const f of ['package.json','pnpm-lock.yaml','server/package.json','server/pnpm-lock.yaml','public/colyseus.json'])
    writeFileSync(join(current,f),'{}')
  mkdirSync(join(current,'backend/src'),{recursive:true})
  writeFileSync(join(current,'backend/src/handler.ts'),'export {}')

  // Only replace the screenshot, model and browser steps inside this isolated CLI process.
  // Each drawing is a distinct picture. The stub decoder accepts any PNG unchanged.
  writeFileSync(join(game,'cover.png'),'external cover must never be read')
  const stub=join(root,'stub-cover.mjs'), hook=join(root,'capture.mjs')
  writeFileSync(stub,`import {appendFileSync,existsSync,readFileSync} from 'node:fs'
import {strict as assert} from 'node:assert'
const root=${JSON.stringify(root)}
export class CoverRejected extends Error {}
export async function generateCover(source,digest,info){
  assert.ok(source.endsWith('/games/${id}/current'))
  assert.match(digest,/^[a-f0-9]{64}$/)
  assert.equal(info.title,'Light Up')
  assert.equal(info.description,'Tap every tile to light up the board.')
  assert.match(info.readme,/点亮所有方块/)
  appendFileSync(root+'/captures','1')
  if(existsSync(root+'/cover-mode'))throw new Error('fixture drawing failed')
  const n=readFileSync(root+'/captures','utf8').length
  return {png:readFileSync(root+'/drawn-'+n+'.png'),threadId:'thread-'+n}
}
export async function normalizeCover(bytes){
  if(bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new CoverRejected('封面需为 PNG、JPEG 或 WebP 图片')
  return bytes
}
`)
  for(const n of [1,2,3,4])writeFileSync(join(root,'drawn-'+n+'.png'),testPng(8,12,{seed:n}))
  writeFileSync(hook,`import {registerHooks} from 'node:module'
import {readFileSync} from 'node:fs'
registerHooks({load(url,context,next){
  if (!url.endsWith('/release/cover.ts')) return next(url,context)
  return {shortCircuit:true,format:'module',source:readFileSync(${JSON.stringify(stub)},'utf8')}
}})`)
  function ready(n:number) {
    writeFileSync(join(current,'README.md'),'点亮所有方块。第 '+n+' 版。')
    writeFileSync(join(current,'release.en.json'), JSON.stringify({title:'Light Up',description:'Tap every tile to light up the board.'}))
    const snapshot={runId:'r'+n,methodId:'a'.repeat(64),digest:digestSource(current)}
    writeFileSync(join(game,'game.json'), JSON.stringify({
      schemaVersion:1,gameId:id,title:'点亮方块',status:'ready',current:snapshot,run:{...snapshot,phase:'done'},
      evidence:{core:'verified',action:'tap',steps:1,share:'verified',digest:snapshot.digest}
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
    // 非工坊旧作验收用 pnpm build，发布构建用 pnpm run build。
    assert.deepEqual(args,op==='build'?['build']:['run','build'])
    // 真实的 pnpm 见到这个变量只跳过 prebuild，见 tested.test.ts。
    const tests=process.env.npm_config_enable_pre_post_scripts!=='false'
    fs.appendFileSync(root+'/builds',(tests?'tested':'reused')+'\\n')
    if(tests&&fs.existsSync(root+'/flaky')){fs.unlinkSync(root+'/flaky');console.error('not ok 1 - a flaky room test');process.exit(1)}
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
const modeFile=root+(target==='staging'?'/mode':'/mode-prod')
let phase=fs.existsSync(modeFile) ? fs.readFileSync(modeFile,'utf8') : 'live'
if(!['link','pull','release-status'].includes(op)){
  assert.deepEqual(JSON.parse(fs.readFileSync(binding,'utf8')),{project_id:projectId,base_task_id:count?task(count):null})
}
switch(op){
  case 'link':
    if(!args.includes('--project')){
      assert.equal(count,0)
      assert.equal(option('--new'),'Light Up')
      assert.ok(!fs.existsSync(root+'/made-'+target),'never a second project')
      fs.writeFileSync(root+'/made-'+target,'')
    }
    fs.mkdirSync('.loopit/local',{recursive:true})
    bind(null)
    break
  case 'pull':
    bind(count?task(count):null)
    if(fs.existsSync(root+'/held-'+target))console.log('A task or a delivery is running for this project. This is the source of the last commit before it.')
    if(!count)console.log('The project has no committed source yet: it starts from the Loopit scaffold (v1).')
    console.log('Pulled 2 files. The next delivery is based on task '+(count?task(count):'(none)')+'.')
    break
  case 'deploy-colyseus':
    fs.writeFileSync(delivery,JSON.stringify({task_id:deployment.taskId}))
    out({kind:'game.colyseus',status:'registered',projectId,deployment})
    break
  case 'deploy-dock':
    assert.equal(JSON.parse(fs.readFileSync(delivery)).task_id,deployment.taskId)
    if(phase==='dock-error'){out({isError:true}); break}
    if(phase==='lost-once'&&!fs.existsSync(root+'/lost-'+target)){
      fs.writeFileSync(root+'/lost-'+target,'')
      console.error('loopit: fetch failed test-private-marker')
      process.exit(1)
    }
    if(phase==='wrong-task')deployment.taskId='unrelated'
    out({kind:'game.dock',status:'ready',projectId,deployment:{...deployment,healthFingerprint:'ok',functionUrl}})
    break
  case 'publish':
    assert.equal(JSON.parse(fs.readFileSync(delivery)).task_id,deployment.taskId)
    fs.writeFileSync('dist/dock-binding.json',JSON.stringify({schemaVersion:1,projectId,
      formal:{functionUrl:phase==='wrong-binding'?'wrong':functionUrl}}))
    if(phase==='cut-once'&&!fs.existsSync(root+'/lost-'+target)){
      fs.writeFileSync(root+'/lost-'+target,'')
      console.error('Delivery x holds the project until it is finished.\\nTool call /tools/request failed: tool_unavailable - fetch failed\\nloopit: fetch failed test-private-marker')
      process.exit(1)
    }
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
      assert.equal(option('--allow-remix'),'true')
      // Both accounts always receive the pinned cover, byte for byte.
      const pin=JSON.parse(fs.readFileSync(root+'/games/${id}/releases/cover.json','utf8'))
      const sent=require('node:crypto').createHash('sha256').update(fs.readFileSync(option('--cover'))).digest('hex')
      assert.equal(sent,pin.digest)
      fs.appendFileSync(root+'/sent',target+' '+sent+'\\n')
    } else assert.equal(option('--project'),projectId)
    if(phase==='unknown'){console.error('test-private-marker');process.exit(2)}
    if(!count){out([{projectId,status:'draft',publication:{state:'draft'}}]);break}
    if(phase==='lost-once'||phase==='cut-once')phase='live'
    const publication={state:phase,task_id:task(count),build_id:'b'+count,published_at:'2026-12-14T12:00:00Z'}
    const results=[{projectId,status:phase,publication}]
    out(op==='release'?{results}:results)
    break
  }
  default: throw new Error('unexpected call '+op)
}
`, {mode:0o700})
  }
  function cli(...args:string[]) {
    const result=spawnSync(process.execPath,[
      '--experimental-strip-types','--import',hook,join(repo,'system/cli.ts'),...args
    ],{cwd:root, env, encoding:'utf8', timeout:20000})
    assert.ifError(result.error)
    return result
  }
  function invoke(success:boolean) {
    const result=cli('publish',id)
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
  const builds=()=>readFileSync(join(root,'builds'),'utf8').trim().split('\n')
  const receipt=(target:string)=>readJSON<Receipt>(join(game,'releases',target+'.json'))
  const pin=()=>readJSON<Pin>(join(game,'releases','cover.json'))
  const sent=()=>readFileSync(join(root,'sent'),'utf8').trim().split('\n')
  return {root,invoke,cli,env,game,current,ready,writes,platform,builds,receipt,pin,sent,
    captures:()=>existsSync(join(root,'captures'))?readFileSync(join(root,'captures'),'utf8'):'',
    setPhase:(phase:string,target='staging')=>writeFileSync(target==='staging'?mode:mode+'-prod',phase)}
}

test('指定了正式号的作品禁止被自定义发布账号覆盖',posix,t=>{
  const f=fixture(t)
  writeFileSync(join(f.game,'game.json'),JSON.stringify({...record(f),prodUid:'123456'}))
  assert.match(f.invoke(false).problem,/不能使用 --prod-uid/)
  assert.deepEqual(f.platform(),[])
  assert.ok(!existsSync(join(f.game,'releases/official.json')))
})

test('publish goes straight to one official account, binds one project once and never touches staging',posix,t=>{
  const f=fixture(t)
  // The staging account is not needed at all.
  delete f.env.CONTENT_RSI_V4_STAGING_HOME
  const row=f.invoke(true)
  assert.deepEqual([row.releases.staging,row.releases.prod.status,row.stagingOnly],[null,'live',undefined])
  assert.deepEqual(f.platform(),first('prod'))
  const pin=f.pin(), before=f.writes()
  assert.equal(pin.source,'ai')
  f.invoke(true)
  assert.deepEqual(f.writes(),before)
  const v2=f.ready(2)
  f.invoke(true)
  assert.deepEqual(f.writes().slice(before.length),update('prod').slice(0,-1))
  const r=f.receipt('prod')
  assert.deepEqual([r.projectId,r.status,r.dock,r.taskId,r.runId,r.digest,r.coverDigest],
    ['prod-project','live','bound','prod-task-2',v2.runId,v2.digest,pin.digest])
  assert.equal(f.captures(),'1')
  assert.deepEqual(f.sent(),Array(2).fill('prod '+pin.digest))
  assert.ok(!existsSync(join(f.game,'releases/staging.json')))
})

test('the first official release still needs every project file and the English listing',posix,t=>{
  for(const file of ['server/package.json','public/colyseus.json','release.en.json']){
    const f=fixture(t)
    rmSync(join(f.current,file))
    const path=join(f.game,'game.json'), g=readJSON<Record<string,object>>(path), digest=digestSource(f.current)
    writeFileSync(path,JSON.stringify({...g,current:{...g.current,digest},evidence:{...g.evidence,digest}}))
    assert.ok(f.invoke(false).problem.includes(file),file)
    assert.deepEqual(f.platform(),[])
  }
})

test('the official account may never be the staging one',posix,t=>{
  const f=fixture(t)
  f.env.CONTENT_RSI_V4_PROD_HOME=f.env.CONTENT_RSI_V4_STAGING_HOME
  assert.match(f.invoke(false).problem,/测试与正式账号目录必须分开/)
  assert.deepEqual(f.platform(),[])
})

test('a game that went to staging first keeps both projects, and updates go to staging and then prod',posix,t=>{
  const f=fixture(t)
  both(f)
  const initial=[...first('staging'),'staging release-status',...first('prod')]
  assert.deepEqual(f.platform(),initial)
  const before=f.writes()
  f.invoke(true)
  assert.deepEqual(f.writes(),before)
  const v2=f.ready(2)
  f.invoke(true)
  // Drawn once before the first release, then reused by both accounts and the update.
  assert.equal(f.captures(),'1')
  const pin=f.pin()
  assert.equal(pin.source,'ai')
  assert.equal(pin.threadId,'thread-1')
  assert.equal(pin.digest,sha(testPng(8,12,{seed:1})))
  assert.deepEqual(f.sent(),['staging','prod','staging','prod'].map(target=>target+' '+pin.digest))
  assert.ok(existsSync(join(f.game,'releases','covers',pin.digest+'.png')))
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
    assert.equal(r.coverDigest,pin.digest)
  }
})

for(const phase of ['dock-error','wrong-task','wrong-binding']){
  test('Creator stops the delivery before public release on '+phase,posix,t=>{
    const f=fixture(t)
    f.setPhase(phase,'prod')
    f.invoke(false)
    const uploaded=phase==='wrong-binding'
    assert.deepEqual(f.platform(),first('prod').slice(0,uploaded?4:3))
    const receipt=f.receipt('prod')
    assert.equal(receipt.step,uploaded?'publish':'deploy-dock')
    assert.equal(receipt.resumeBlocked,true)
    f.invoke(false)
    assert.deepEqual(f.platform(),first('prod').slice(0,uploaded?4:3))
  })
}

test('a first upload lost on either account is repeated once in the same project after a read-only check',posix,t=>{
  const f=fixture(t)
  f.env.CONTENT_RSI_V4_RETRY_WAIT_MS='0'
  f.setPhase('lost-once')
  f.setPhase('lost-once','prod')
  writeFileSync(join(f.root,'held-prod'),'')
  run(f,0,'publish',id,'--staging-only')
  const row=run(f,1,'publish',id,'--prod')
  const look=(target:string)=>['release-status','link','pull','release-status'].map(op=>target+' '+op)
  const cut=(target:string)=>first(target).slice(0,3)
  const staging=[...cut('staging'),...look('staging'),...update('staging')]
  assert.deepEqual(f.platform(),[...staging,'staging release-status',...cut('prod'),...look('prod')])
  assert.equal(row.releases.staging.status,'live')
  assert.equal(row.releases.prod.next,'upload')
  assert.match(row.problem,/没有重传也没有取消/)
  assert.equal(f.receipt('staging').repeat,'used')
  // 平台释放后，同一命令先核对再重传，不新建项目，也不动已公开的测试号。
  rmSync(join(f.root,'held-prod'))
  const before=f.platform().length
  f.invoke(true)
  assert.deepEqual(f.platform().slice(before),['staging release-status',...look('prod'),...update('prod')])
  assert.equal(f.receipt('prod').digest,f.receipt('staging').digest)
  assert.equal(f.captures(),'1')
})

test('files cut off on either account are sent again at once, and queue ping reads the last public game',posix,t=>{
  const f=fixture(t)
  f.setPhase('cut-once')
  f.setPhase('cut-once','prod')
  both(f)
  const again=(target:string)=>first(target).toSpliced(4,0,target+' publish')
  assert.deepEqual(f.platform(),[...again('staging'),'staging release-status',...again('prod')])
  for(const target of ['staging','prod'] as const)
    assert.deepEqual([f.receipt(target).status,f.receipt(target).retried,f.receipt(target).repeat],['live',['upload'],undefined])
  const before=f.platform().length
  const reached=f.cli('queue','ping')
  assert.deepEqual([reached.status,JSON.parse(reached.stdout),f.platform().slice(before)],[0,{reached:true},['prod release-status']])
  f.setPhase('unknown','prod')
  const lost=f.cli('queue','ping')
  assert.equal(lost.status,1)
  assert.match(lost.stderr,/loopit release-status 执行失败/)
})

for(const phase of ['in_review','unknown']){
  test('publish waits for the original official task after '+phase,posix,t=>{
    const f=fixture(t)
    f.setPhase(phase,'prod')
    f.invoke(false)
    const initial=phase==='in_review'?first('prod'):first('prod').slice(0,-1)
    assert.deepEqual(f.platform(),initial)
    assert.equal(f.receipt('prod').status,phase)
    f.invoke(false)
    assert.deepEqual(f.platform(),[...initial,'prod release-status'])
    f.setPhase('live','prod')
    f.invoke(true)
    assert.deepEqual(f.platform(),[...initial,'prod release-status','prod release-status'])
    assert.equal(f.receipt('prod').status,'live')
  })
  test('a game already on its way to staging waits for that task before prod after '+phase,posix,t=>{
    const f=fixture(t)
    f.setPhase(phase)
    run(f,1,'publish',id,'--staging-only')
    const initial=phase==='in_review'?first('staging'):first('staging').slice(0,-1)
    assert.deepEqual(f.platform(),initial)
    assert.equal(f.receipt('staging').status,phase)
    run(f,1,'publish',id,'--prod')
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

test('a missing account prevents writes to either environment',posix,t=>{
  const f=fixture(t)
  const {CONTENT_RSI_V4_STAGING_HOME:staging,CONTENT_RSI_V4_PROD_HOME:prod}=f.env
  delete f.env.CONTENT_RSI_V4_PROD_HOME
  f.invoke(false)
  assert.deepEqual(f.platform(),[])
  run(f,0,'publish',id,'--staging-only')
  // Both are needed once the game has a staging project.
  const before=f.platform()
  assert.equal(run(f,1,'publish',id,'--prod').publication,'incomplete')
  delete f.env.CONTENT_RSI_V4_STAGING_HOME
  f.env.CONTENT_RSI_V4_PROD_HOME=prod
  f.invoke(false)
  assert.deepEqual(f.platform(),before)
  f.env.CONTENT_RSI_V4_STAGING_HOME=staging
  f.invoke(true)
})

test('构建过程篡改副本时不能触达发布平台',posix,t=>{
  const f=fixture(t)
  f.setPhase('change')
  f.invoke(false)
  assert.deepEqual(f.platform(),[])
  assert.equal(JSON.parse(readFileSync(join(f.game,'releases.jsonl'),'utf8')).status,'failed')
})

test('未决发布不能套用到新的签收版本',posix,t=>{
  const f=fixture(t)
  f.setPhase('unknown','prod')
  f.invoke(false)
  const before=f.platform()
  f.ready(2)
  f.setPhase('live','prod')
  f.invoke(false)
  assert.deepEqual(f.platform(),before)
})

test('已固定的封面被改动后不重新生成，也不触发新提交',posix,t=>{
  const f=fixture(t)
  f.invoke(true)
  const before=f.platform()
  writeFileSync(join(f.game,'releases','covers',f.pin().digest+'.png'),'changed')
  const row=f.invoke(false)
  assert.match(row.problem,/封面存档与摘要不符/)
  assert.deepEqual(f.platform(),before)
  assert.equal(f.captures(),'1')
})

test('绘制失败时不触达平台，也不固定封面，下次发布重新绘制',posix,t=>{
  const f=fixture(t)
  writeFileSync(join(f.root,'cover-mode'),'fail')
  const row=f.invoke(false)
  assert.match(row.problem,/fixture drawing failed/)
  assert.deepEqual(f.platform(),[])
  assert.ok(!existsSync(join(f.game,'releases','cover.json')))
  rmSync(join(f.root,'cover-mode'))
  f.invoke(true)
  assert.equal(f.captures(),'11')
  assert.equal(f.pin().digest,sha(testPng(8,12,{seed:2})))
  assert.equal(f.receipt('prod').coverDigest,f.pin().digest)
})

test('提前画好的封面不联系平台，重复执行不再画，发布时直接用',posix,t=>{
  const f=fixture(t)
  writeFileSync(join(f.root,'cover-mode'),'fail')
  const failed=f.cli('cover',id,'--ensure')
  assert.equal(failed.status,1)
  assert.match(JSON.parse(failed.stdout).problem,/fixture drawing failed/)
  rmSync(join(f.root,'cover-mode'))
  const ready=f.cli('cover',id,'--ensure')
  assert.equal(ready.status,0,ready.stderr)
  assert.deepEqual([JSON.parse(ready.stdout).publication,JSON.parse(ready.stdout).cover.digest],['local-only',f.pin().digest])
  const pin=f.pin()
  assert.equal(f.cli('cover',id,'--ensure').status,0)
  assert.deepEqual([f.pin(),f.captures(),f.platform()],[pin,'11',[]])
  f.invoke(true)
  assert.equal(f.captures(),'11')
  assert.equal(f.receipt('prod').coverDigest,pin.digest)
  // 只有正式号回执又没有封面记录的旧作，不替它另画一张。
  rmSync(join(f.game,'releases/cover.json'))
  assert.match(JSON.parse(f.cli('cover',id,'--ensure').stdout).problem,/沿用线上封面/)
  assert.equal(f.captures(),'11')
})

for(const targets of [['prod'],['staging','prod']])
test('只有人工指定才换封面，换后按更新流程换上且不再绘制 '+targets.join('、'),posix,t=>{
  const f=fixture(t)
  if(targets.length>1)both(f)
  else f.invoke(true)
  const first=f.pin(), initial=f.platform()
  const manual=join(f.root,'manual.png')
  writeFileSync(manual,testPng(8,12,{seed:9}))
  for(const args of [['cover',id],['cover',id,manual,'--redraw'],['cover',id,'--force'],['cover',id,join(f.root,'missing.png')],
    ['cover',id,join(f.game,'README.md')]]){
    assert.equal(f.cli(...args).status,1,args.join(' '))
  }
  assert.deepEqual(f.pin(),first)

  const changed=f.cli('cover',id,manual)
  assert.equal(changed.status,0,changed.stderr)
  const row=JSON.parse(changed.stdout)
  assert.equal(row.publication,'incomplete')
  assert.equal(row.cover.source,'manual')
  assert.equal(row.cover.digest,sha(testPng(8,12,{seed:9})))
  assert.match(changed.stderr,targets.length>1 ? /运行 publish 后两端按更新流程同步/ : /运行 publish 后按更新流程换上/)
  assert.deepEqual(f.platform(),initial)
  assert.equal(f.pin().replaces,first.digest)

  f.invoke(true)
  assert.equal(f.captures(),'1')
  assert.deepEqual(f.platform().slice(initial.length).filter(c=>!c.endsWith(' release-status')),
    targets.flatMap(update).filter(c=>!c.endsWith(' release-status')))
  assert.deepEqual(f.sent().slice(targets.length),targets.map(target=>target+' '+row.cover.digest))
  for(const target of targets)assert.equal(f.receipt(target).coverDigest,row.cover.digest)
  const done=f.writes()
  f.invoke(true)
  assert.deepEqual(f.writes(),done)

  // The same picture again changes nothing. A redraw is a new explicit request.
  const pinned=f.pin()
  assert.match(f.cli('cover',id,manual).stderr,/未更换/)
  assert.deepEqual(f.pin(),pinned)
  const redrawn=JSON.parse(f.cli('cover',id,'--redraw').stdout)
  assert.equal(f.captures(),'11')
  assert.equal(redrawn.cover.source,'ai')
  assert.equal(f.pin().replaces,row.cover.digest)
  assert.equal(readFileSync(join(f.game,'releases','covers.jsonl'),'utf8').trim().split('\n').length,3)
})

test('有未确认的发布时拒绝换封面',posix,t=>{
  const f=fixture(t)
  f.setPhase('unknown','prod')
  f.invoke(false)
  const before=f.pin(), calls=f.platform()
  const manual=join(f.root,'manual.png')
  writeFileSync(manual,testPng(8,12,{seed:9}))
  const refused=f.cli('cover',id,manual)
  assert.equal(refused.status,1)
  assert.match(JSON.parse(refused.stdout).problem,/未确认的发布/)
  assert.deepEqual(f.pin(),before)
  assert.deepEqual(f.platform(),calls)
})

test('换封面后正式号中断，续发只查原任务，状态不误报冲突',posix,t=>{
  const f=fixture(t)
  both(f)
  const manual=join(f.root,'manual.png')
  writeFileSync(manual,testPng(8,12,{seed:9}))
  assert.equal(f.cli('cover',id,manual).status,0)
  const next=f.pin().digest
  f.setPhase('unknown','prod')
  const row=f.invoke(false)
  assert.equal(row.releases.staging.coverDigest,next)
  assert.equal(row.releases.staging.status,'live')
  assert.equal(row.releases.prod.status,'unknown')
  const status=JSON.parse(f.cli('status',id).stdout)
  assert.equal(status.publication,'incomplete')
  assert.equal(status.problem,undefined)
  const writes=f.writes()
  f.setPhase('live','prod')
  f.invoke(true)
  assert.deepEqual(f.writes(),writes)
  assert.equal(f.receipt('prod').coverDigest,next)
  assert.equal(f.captures(),'1')
})

test('旧作品沿用首发截图并补记封面，不重新绘制',posix,t=>{
  const f=fixture(t)
  both(f)
  const {digest}=f.pin(), covers=join(f.game,'releases','covers')
  // The layout written before AI covers: a bare digest file and no cover record.
  renameSync(join(covers,digest+'.png'),join(covers,digest))
  for(const file of ['cover.json','covers.jsonl'])rmSync(join(f.game,'releases',file))
  const writes=f.writes()
  f.invoke(true)
  assert.deepEqual(f.writes(),writes)
  assert.equal(f.captures(),'1')
  assert.equal(f.pin().source,'legacy')
  assert.equal(f.pin().digest,digest)
  f.ready(2)
  f.invoke(true)
  assert.deepEqual(f.sent().slice(2),['staging','prod'].map(target=>target+' '+digest))
})

// 公开之后的推荐和标签登记。后台和两份名单都是替身。
const python=process.platform==='win32' ? '' : spawnSync('python3',['-c','import sys;print(sys.executable)'],{encoding:'utf8'}).stdout?.trim()
const tagging={skip:!python && 'python3 unavailable'}
function tagged(t:TestContext) {
  const f=fixture(t), api='/sources/video/pids'
  writeFileSync(join(f.root,'bin/python3'),'#!/bin/sh\nexec "'+python+'" "$@"\n',{mode:0o700})
  Object.assign(f.env,{CONTENT_RSI_V4_EXPLORE_TOOL:join(repo,'system/tests/fixtures/explore_pid_queue.py'),
    CONTENT_RSI_V4_EXPLORE_CONFIG:join(f.root,'admin.json'),LOOPIT_OPS_DATA_DIR:f.root})
  writeFileSync(join(f.root,'release.json'),JSON.stringify({results:[{projectId:'prod-project'}]}))
  writeFileSync(join(f.root,'queue.json'),JSON.stringify({version:'1',status:'synced',items:[],pid_count:0}))
  writeFileSync(join(f.root,'sources.json'),JSON.stringify({version:'0',pids:null,synced:true}))
  const turn=(...args:string[])=>assert.equal(f.cli('tag',...args).status,0)
  const phase=(...steps:string[])=>writeFileSync(join(f.root,'sources-mode'),steps.join('\n'))
  // 推荐名单的替身也读 mode 文件，live 对它就是正常。
  f.setPhase('live')
  return {...f,turn,phase,api,remote:()=>readJSON<{pids:string[]|null}>(join(f.root,'sources.json')).pids,
    recommendations:()=>readJSON<{items:{pid:string,vv:number}[]}>(join(f.root,'queue.json')).items,
    requests:()=>existsSync(join(f.root,'calls')) ? readFileSync(join(f.root,'calls'),'utf8').trim().split('\n') : []}
}

test('正式号上线后自动申请 500 VV，重复发布和查询不重复申请',tagging,t=>{
  const f=tagged(t)
  f.invoke(true)
  assert.deepEqual(f.recommendations(),[{pid:'prod-project',vv:500}])
  const before=f.requests()
  assert.deepEqual(before,['GET','GET','PUT','GET'])
  f.invoke(true)
  run(f,0,'status',id)
  assert.deepEqual(f.requests(),before)
  assert.equal(run(f,0,'recommend',id,'--apply').externalWrites,0)
})

test('单正式号旧作按迭代 Skill 验收并发布，签收后给新版本申请推荐',tagging,t=>{
  const skill=readFileSync(join(repo,'.agents/skills/loopit-content-iteration/SKILL.md'),'utf8')
  const prefix='npm run -s revise -- "$GAME" '
  const command=skill.split('`').find(s=>s.startsWith(prefix) && s.includes('--check') && s.includes('--publish'))
  assert.ok(command,'迭代 Skill 中缺少普通改版验收并发布的命令')
  const args=command.slice(prefix.length).split(/\s+/)
  const f=tagged(t), base=f.ready(1)
  delete f.env.CONTENT_RSI_V4_STAGING_HOME
  run(f,0,'cover',id,'--ensure')
  writeFileSync(join(f.root,'prod/state'),'1')
  writeFileSync(join(f.game,'releases/prod.json'),JSON.stringify({...base,gameId:id,target:'prod',profile:sha(f.env.CONTENT_RSI_V4_PROD_HOME),
    projectId:'prod-project',taskId:'prod-task-1',releaseId:'old',status:'live',step:'release-status',coverDigest:f.pin().digest}))
  const {work}=run(f,0,'revise',id,'--plain')
  writeFileSync(join(work,'README.md'),'点亮所有方块。第二版。')
  writeFileSync(join(work,'package.json'),JSON.stringify({scripts:{build:'echo ok'}}))
  const before=f.platform()
  writeFileSync(join(f.root,'flaky'),'')
  assert.match(run(f,1,'revise',id,...args).stderr,/pnpm build 未完成/)
  assert.deepEqual(f.platform(),before)
  assert.equal(run(f,0,'revise',id,'--status').phase,'editing')
  assert.deepEqual(f.requests(),[])
  const done=run(f,0,'revise',id,...args)
  assert.equal(done.phase,'done')
  assert.equal(done.releases[0].candidate,true)
  assert.equal(done.releases[0].status,'live')
  assert.deepEqual(f.builds(),['tested','tested','tested'])
  assert.deepEqual(f.recommendations(),[{pid:'prod-project',vv:500}])
  const rec=run(f,0,'recommend',id)
  assert.deepEqual([rec.build,rec.status],['b2','synced'])
})

test('推荐写入后断线不影响正式发布，续发不重投',tagging,t=>{
  const f=tagged(t)
  const tool=f.env.CONTENT_RSI_V4_EXPLORE_TOOL
  f.env.CONTENT_RSI_V4_EXPLORE_TOOL=join(f.root,'missing.py')
  assert.equal(f.invoke(true).publication,'live')
  f.env.CONTENT_RSI_V4_EXPLORE_TOOL=tool
  f.setPhase('lost-reply')
  const row=run(f,0,'publish',id)
  assert.equal(row.publication,'live')
  assert.match(row.stderr,/推荐结果未确认.*recommend auto-test --status/)
  f.setPhase('live')
  f.invoke(true)
  assert.equal(run(f,0,'recommend',id,'--status').status,'synced')
  assert.equal(f.requests().filter(x=>x==='PUT').length,1)
})

test('总开关默认关闭时发布不登记标签，打开后续发补上，且只登记一次正式号',{skip:posix.skip||tagging.skip},t=>{
  const f=tagged(t)
  assert.equal(f.invoke(true).tag,undefined)
  assert.equal(f.remote(),null)
  f.turn('--on','--api',f.api)
  const row=f.invoke(true)
  assert.deepEqual([row.tag.status,row.tag.source,row.tag.projectId,row.tag.next],['synced','video','prod-project',undefined])
  assert.deepEqual(f.remote(),['prod-project'])
  const before=f.requests()
  assert.equal(f.invoke(true).tag.status,'synced')
  assert.deepEqual(f.requests(),before,'已登记的不再联网')
  assert.equal(JSON.parse(f.cli('status',id).stdout).tag.status,'synced')
})

test('登记失败时仍算发布成功，提示补交命令，补交后恢复',{skip:posix.skip||tagging.skip},t=>{
  const f=tagged(t)
  f.turn('--on','--api',f.api)
  f.phase('403')
  const published=f.cli('publish',id), row=JSON.parse(published.stdout)
  assert.deepEqual([published.status,row.publication,row.problem],[0,'live',undefined])
  assert.deepEqual([row.tag.status,row.tag.next],['failed','npm run -s v4 -- tag '+id])
  assert.match(row.tag.problem,/HTTP 403/)
  assert.match(published.stderr,/作品已公开，标签队列未登记完成.*npm run -s v4 -- tag auto-test/)
  const sent=f.platform()
  assert.equal(JSON.parse(f.cli('tag',id).stdout).status,'synced')
  assert.deepEqual(f.remote(),['prod-project'])
  assert.deepEqual(f.platform(),sent,'补交不碰发布平台')
  // 设置文件损坏也不影响公开结果。
  rmSync(join(f.game,'tag.json'))
  writeFileSync(join(f.root,'games/.tag.json'),'{')
  assert.equal(f.invoke(true).publication,'live')
})

test('未公开的不登记，单作关闭后记在档案里，之后续发也不登记',{skip:posix.skip||tagging.skip},t=>{
  const f=tagged(t)
  f.turn('--on','--api',f.api)
  f.setPhase('in_review','prod')
  assert.equal(f.invoke(false).tag,undefined)
  assert.deepEqual(f.requests(),[])
  f.setPhase('live','prod')
  const off=f.cli('publish',id,'--no-tag')
  assert.equal(off.status,0,off.stderr)
  assert.deepEqual(JSON.parse(off.stdout).tag,{status:'off'})
  assert.deepEqual(f.invoke(true).tag,{status:'off'})
  assert.deepEqual(f.recommendations(),[{pid:'prod-project',vv:500}])
  assert.equal(f.remote(),null)
  // 仍可单独补交。
  assert.equal(JSON.parse(f.cli('tag',id).stdout).status,'synced')
})

test('no game is made public before two signed-out players pass the share page check',posix,t=>{
  const f=fixture(t), file=join(f.game,'game.json')
  const record=readJSON<{evidence:Record<string,unknown>,current:{digest:string}}>(file)
  const {share:_,...older}=record.evidence
  // Signed off before the check existed: publishing runs it on a copy. This fixture has no playable room.
  for(const evidence of [older,undefined,{...record.evidence,digest:'0'.repeat(64)}]){
    writeFileSync(file,JSON.stringify({...record,evidence}))
    assert.match(f.invoke(false).problem,/未登录分享页自测未通过，不能公开/)
    assert.match(JSON.parse(f.cli('cover',id,'--ensure').stdout).problem,/未登录分享页自测未通过，不能公开/)
    assert.deepEqual(readJSON<{evidence?:unknown}>(file).evidence,evidence)
  }
  // Nothing was drawn or sent to either account.
  assert.equal(f.captures(),'')
  assert.deepEqual(f.platform(),[])
  writeFileSync(file,JSON.stringify(record))
  f.invoke(true)
  const sent=f.writes()
  // The same build already public is only checked again, also without the record.
  writeFileSync(file,JSON.stringify({...record,evidence:older}))
  f.invoke(true)
  assert.deepEqual(f.writes(),sent)
})

// 仅测试号写进作品档案，转正式号只认 publish --prod。
const record=(f:ReturnType<typeof fixture>)=>readJSON<Record<string,unknown>>(join(f.game,'game.json'))
const run=(f:ReturnType<typeof fixture>,exit:number,...args:string[])=>{
  const r=f.cli(...args)
  assert.equal(r.status,exit,r.stderr+r.stdout)
  return {...(r.stdout ? JSON.parse(r.stdout) : {}),stderr:r.stderr}
}

// 先发测试号、再转正式号，之后两端同步。
const both=(f:ReturnType<typeof fixture>)=>{
  run(f,0,'publish',id,'--staging-only')
  assert.equal(run(f,0,'publish',id,'--prod').publication,'live')
}

test('仅测试号的作品只联系测试号，重复发布和续作都不碰正式号，--prod 之后才发正式号',posix,t=>{
  const f=fixture(t)
  // 仅测试号不需要也不分配正式号。
  const prodHome=f.env.CONTENT_RSI_V4_PROD_HOME
  delete f.env.CONTENT_RSI_V4_PROD_HOME
  const row=run(f,0,'publish',id,'--staging-only')
  assert.deepEqual([row.publication,row.stagingOnly,row.releases.staging.status,row.releases.prod],['staging-live',true,'live',null])
  assert.match(row.stderr,/正式号没有发布.*publish auto-test --prod/)
  assert.deepEqual(f.platform(),first('staging'))
  assert.equal(record(f).stagingOnly,true)
  assert.ok(!existsSync(join(f.game,'releases/official.json')))
  f.env.CONTENT_RSI_V4_PROD_HOME=prodHome
  // 不带选项也只核对测试号。
  assert.equal(run(f,0,'publish',id).publication,'staging-live')
  // 固定的工坊版本留到正式号公开，只发了测试号时不放开。
  const version={id:'0123456789ab',commit:'c'.repeat(40)}
  writeFileSync(join(f.game,'game.json'),JSON.stringify({...record(f),localOnly:false,version}))
  assert.equal(run(f,0,'resume',id).publication,'staging-live')
  assert.equal(run(f,0,'status',id).publication,'staging-live')
  assert.deepEqual(record(f).version,version)
  assert.ok(f.platform().every(call=>call.startsWith('staging ')))
  assert.deepEqual(f.writes(),first('staging').slice(0,-1))
  // 新版本同样只更新测试号。
  const {stagingOnly}=record(f)
  f.ready(2)
  writeFileSync(join(f.game,'game.json'),JSON.stringify({...record(f),stagingOnly}))
  assert.equal(run(f,0,'publish',id).publication,'staging-live')
  assert.equal(f.receipt('staging').taskId,'staging-task-2')

  // 正式号中途没有确认，之后不带选项的 publish 接着核对，不再要求重复授权。
  const before=f.platform().length
  f.setPhase('in_review','prod')
  const half=run(f,1,'publish',id,'--prod')
  assert.deepEqual([half.publication,half.stagingOnly,half.releases.prod.status],['incomplete',undefined,'in_review'])
  assert.deepEqual(f.platform().slice(before),['staging release-status',...first('prod')])
  assert.equal(record(f).stagingOnly,false)
  // 正式号有了回执就不能再改回仅测试号。
  const calls=f.platform()
  assert.match(run(f,1,'publish',id,'--staging-only').stderr,/正式号已有发布记录/)
  assert.deepEqual(f.platform(),calls)
  f.setPhase('live','prod')
  assert.equal(f.invoke(true).publication,'live')
  assert.equal(f.captures(),'1')
  assert.equal(f.receipt('prod').digest,f.receipt('staging').digest)
})

test('仅测试号的作品改版后更新原测试项目，不碰正式号，之后仍可转正式号',posix,t=>{
  const f=fixture(t)
  run(f,0,'publish',id,'--staging-only')
  const first=f.receipt('staging'), before=f.platform().length
  const {work}=run(f,0,'revise',id,'--plain')
  writeFileSync(join(work,'README.md'),readFileSync(join(work,'README.md'),'utf8')+'\nSecond round.\n')
  // 验收另有测试，这里直接写成已通过。
  const file=join(f.game,'revision.json'), r=readJSON<{id:string,base:object}>(file), digest=digestSource(work)
  writeFileSync(file,JSON.stringify({...r,phase:'checked',next:{...r.base,runId:r.id,digest},evidence:{core:'verified',action:'tap',steps:1,share:'verified'}}))
  const done=run(f,0,'revise',id,'--publish')
  assert.equal(done.phase,'done')
  assert.ok(f.platform().slice(before).every(call=>call.startsWith('staging ')))
  const next=f.receipt('staging')
  assert.deepEqual([next.projectId,next.digest,next.baseTaskId],[first.projectId,digest,first.taskId])
  assert.ok(!existsSync(join(f.game,'releases/prod.json')))
  const row=run(f,0,'status',id)
  assert.deepEqual([row.publication,row.stagingOnly],['staging-live',true])
  assert.equal(run(f,0,'publish',id,'--prod').publication,'live')
  assert.equal(f.receipt('prod').digest,digest)
})

test('本地制作的作品发到正式号后解除本地限制，没确认公开时不解除',posix,t=>{
  const f=fixture(t)
  writeFileSync(join(f.game,'game.json'),JSON.stringify({...record(f),localOnly:true,pendingLocalMake:'r1'}))
  f.setPhase('in_review','prod')
  assert.equal(f.invoke(false).localOnly,true)
  f.setPhase('live','prod')
  assert.deepEqual([f.invoke(true).localOnly,record(f).pendingLocalMake],[false,undefined])
  assert.ok(f.platform().every(call=>call.startsWith('prod ')))
})

test('还没发过测试号的作品转正式号时直接发正式号',posix,t=>{
  const f=fixture(t)
  writeFileSync(join(f.game,'game.json'),JSON.stringify({...record(f),stagingOnly:true}))
  assert.equal(run(f,0,'publish',id,'--prod').publication,'live')
  assert.deepEqual(f.platform(),first('prod'))
})

test('续作可以改为仅测试号，本地制作的作品发到测试号后解除本地限制',posix,t=>{
  const f=fixture(t), base=record(f)
  const save=(extra:object)=>writeFileSync(join(f.game,'game.json'),JSON.stringify({...base,...extra}))
  // 只做本地的不能靠续作公开。
  save({localOnly:true,pendingLocalMake:'r1'})
  assert.match(run(f,1,'resume',id,'--staging-only').stderr,/只做本地成品/)
  assert.equal(record(f).stagingOnly,undefined)
  const row=run(f,0,'publish',id,'--staging-only')
  assert.deepEqual([row.publication,row.localOnly,record(f).pendingLocalMake],['staging-live',false,undefined])
  rmSync(join(f.game,'releases'),{recursive:true})
  rmSync(join(f.game,'releases.jsonl'))
  for(const file of ['staging/state','made-staging'])rmSync(join(f.root,file))
  // 由队列派发的签收后仍等队列安排，选择已经写好。
  save({localOnly:false,queue:'0001'})
  assert.equal(run(f,0,'resume',id,'--staging-only').publication,'local-only')
  assert.equal(record(f).stagingOnly,true)
  save({localOnly:false})
  assert.equal(run(f,0,'resume',id,'--staging-only').publication,'staging-live')
  assert.ok(f.platform().every(call=>call.startsWith('staging ')))
})

test('仅测试号的拒绝情形都不联系平台',posix,t=>{
  const f=fixture(t), base=record(f)
  assert.match(run(f,1,'publish',id,'--staging-only','--prod').stderr,/只能选一个/)
  assert.equal(record(f).stagingOnly,undefined)
  // 测试号目录误配成正式号。
  f.env.CONTENT_RSI_V4_PROD_HOME=f.env.CONTENT_RSI_V4_STAGING_HOME
  assert.match(run(f,1,'publish',id,'--staging-only').problem,/测试与正式账号目录必须分开/)
  f.env.CONTENT_RSI_V4_PROD_HOME=join(f.root,'prod')
  const save=(extra:object)=>writeFileSync(join(f.game,'game.json'),JSON.stringify({...base,...extra}))
  save({launchTrial:{runId:'r1',hash:'x',clientHashes:{}}})
  assert.match(run(f,1,'publish',id,'--staging-only').stderr,/首发实验要在正式号上进行/)
  save({stagingOnly:true,status:'failed'})
  assert.match(run(f,1,'publish',id,'--prod').stderr,/还没有验收通过的成品/)
  assert.equal(record(f).stagingOnly,true)
  assert.deepEqual(f.platform(),[])
})

test('仅测试号公开后不登记标签，转正式号后才登记正式号',{skip:posix.skip||tagging.skip},t=>{
  const f=tagged(t)
  f.turn('--on','--api',f.api)
  assert.equal(run(f,0,'publish',id,'--staging-only').tag,undefined)
  assert.match(run(f,1,'tag',id).stderr,/正式号尚未确认公开/)
  assert.deepEqual(f.requests(),[])
  assert.equal(run(f,0,'publish',id,'--prod').tag.status,'synced')
  assert.deepEqual(f.remote(),['prod-project'])
  assert.deepEqual(f.recommendations(),[{pid:'prod-project',vv:500}])
})

// 构建前的检查和测试，同一成品只跑一次。
const checked={scripts:{prebuild:'pnpm --dir server install --prod=false --frozen-lockfile && pnpm typecheck && pnpm test && pnpm lint',build:'vite build'}}
function scripted(t:TestContext, pkg:object=checked) {
  const f=fixture(t)
  writeFileSync(join(f.current,'package.json'),JSON.stringify(pkg))
  f.ready(1)
  return f
}

test('两端共用一次测试结果，换封面重发也沿用，换了成品才重测',posix,t=>{
  const f=scripted(t)
  both(f)
  assert.deepEqual(f.builds(),['tested','reused'])
  const manual=join(f.root,'manual.png')
  writeFileSync(manual,testPng(8,12,{seed:9}))
  assert.equal(f.cli('cover',id,manual).status,0)
  f.invoke(true)
  assert.deepEqual(f.builds().slice(2),['reused','reused'])
  f.ready(2)
  f.invoke(true)
  assert.deepEqual(f.builds().slice(4),['tested','reused'])
})

test('先发测试号、之后另行转正式号，仍沿用当时的测试结果',posix,t=>{
  const f=scripted(t)
  run(f,0,'publish',id,'--staging-only')
  const row=run(f,0,'publish',id,'--prod')
  assert.equal(row.publication,'live')
  assert.match(row.stderr,/沿用本成品 \S+Z 通过的类型检查和测试，只重新构建/)
  assert.deepEqual(f.builds(),['tested','reused'])
})

test('测试没通过不留记录，记录损坏或对不上就重测',posix,t=>{
  const f=scripted(t), file=join(f.game,'releases/tested.json')
  writeFileSync(join(f.root,'flaky'),'')
  assert.match(f.invoke(false).problem,/a flaky room test/)
  assert.ok(!existsSync(file))
  assert.deepEqual(f.platform(),[])
  run(f,0,'publish',id,'--staging-only')
  assert.deepEqual(f.builds(),['tested','tested'])
  const passed=readJSON<object>(file)
  for(const bad of ['{',JSON.stringify({...passed,digest:'0'.repeat(64)}),JSON.stringify({...passed,runId:'other'}),JSON.stringify({...passed,node:'v1.0.0'})]){
    writeFileSync(file,bad)
    // 正式号的构建失败，不会触达平台，可以反复试。
    writeFileSync(join(f.root,'flaky'),'')
    assert.equal(run(f,1,'publish',id,'--prod').publication,'incomplete')
    assert.equal(f.builds().at(-1),'tested',bad)
  }
  assert.ok(f.platform().every(call=>call.startsWith('staging ')))
  f.invoke(true)
  assert.equal(f.builds().at(-1),'tested')
})

test('作品自己加了构建前后的步骤时，两端照旧各跑一整套',posix,t=>{
  for(const scripts of [{...checked.scripts,prebuild:checked.scripts.prebuild+' && node make-levels.mjs'},{...checked.scripts,postbuild:'node pack.mjs'}]){
    const f=scripted(t,{scripts})
    both(f)
    assert.deepEqual(f.builds(),['tested','tested'])
    assert.ok(!existsSync(join(f.game,'releases/tested.json')))
  }
})
