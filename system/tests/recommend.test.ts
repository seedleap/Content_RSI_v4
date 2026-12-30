import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { readJSON, repo, sha, writeJSON } from '../workshop/files.ts'

// No test connects to a real account or list.
const skip={skip:process.platform==='win32' ? 'POSIX executable fixtures' :
  spawnSync('python3',['--version']).status!==0 && 'python3 unavailable'}
const apply=['--apply'], query=['--status']
const tail=[{pid:'another-game',vv:87},{pid:'third-game',vv:753}]
const first={pid:'abcdef01-2345-6789-abcd-0123456789ab',vv:500}
const direct=['--pid',first.pid]

test('仓内后台客户端在临时 HOME 里核对投放、标签和加号，所有请求均为替身',skip,t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'v4-admin-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const result=execFileSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',
    "import {adminTool} from './system/recommend/index.ts';console.log(adminTool().tool)"],
    {cwd:repo,env:{HOME:root,PATH:process.env.PATH},encoding:'utf8'})
  assert.equal(result.trim(),join(repo,'system/recommend/admin.py'))
  execFileSync('python3',['-I','-B',join(repo,'system/tests/admin_test.py')],{cwd:root,
    env:{HOME:root,TMPDIR:root,PATH:process.env.PATH},timeout:20000})
})

function fixture(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-recommend-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const games=join(root,'games'), dir=join(games,'demo'), prod=join(root,'prod'), staging=join(root,'staging')
  for(const folder of [join(dir,'releases'),prod,staging,join(root,'home')])mkdirSync(folder,{recursive:true})
  const snap={runId:'run-1',methodId:sha('method'),digest:sha('source')}
  const release={...snap,gameId:'demo',status:'live',step:'release-status',coverDigest:sha('cover')}
  writeJSON(join(dir,'game.json'),{schemaVersion:1,gameId:'demo',status:'ready',run:{...snap,phase:'done'},current:snap})
  const published=(changes={})=>writeJSON(join(dir,'releases/prod.json'),{...release,target:'prod',releaseId:'r1',
    taskId:'task',projectId:first.pid,build:'9007199254740993',buildSource:'publication',profile:sha(prod),...changes})
  const tested=(changes={})=>writeJSON(join(dir,'releases/staging.json'),{...release,target:'staging',releaseId:'s1',
    taskId:'staging-task',projectId:'staging-pid',profile:sha(staging),...changes})
  const response=(changes={})=>writeJSON(join(root,'release.json'),{results:[{projectId:first.pid,status:'live',
    publication:{state:'live',visibility:'public',audit:'approved',task_id:'task',build_id:'9007199254740993',...changes}}]})
  const queue=(items=tail,changes={})=>writeJSON(join(root,'queue.json'),
    {version:'9007199254740999',status:'synced',items,pid_count:items.length,...changes})
  const mode=(s:string)=>writeFileSync(join(root,'mode'),s)
  mode('normal'); published(); tested(); response(); queue()
  const loopit=join(root,'loopit')
  writeFileSync(loopit,[
    '#!'+process.execPath,
    'const fs=require("node:fs"),root=__dirname,args=process.argv.slice(2)',
    'if(process.env.LOOPIT_HOME!==root+"/prod")process.exit(9)',
    'const pid='+JSON.stringify(first.pid),
    'if(args[0]==="projects"){',
    '  console.log("other-project  "+pid)',
    '  if(fs.readFileSync(root+"/mode","utf8")!=="unowned")console.log(pid+"  demo")',
    '  process.exit(0)',
    '}',
    'if(args[0]!=="release-status"||args.at(-1)!==pid)process.exit(9)',
    'fs.appendFileSync(root+"/calls","CHECK\\n")',
    'process.stdout.write(fs.readFileSync(root+"/release.json","utf8"))',
  ].join('\n'),{mode:0o700})
  const env={PATH:process.env.PATH!,HOME:join(root,'home'),TMPDIR:root,CONTENT_RSI_V4_GAMES_DIR:games,
    CONTENT_RSI_V4_STAGING_HOME:staging,CONTENT_RSI_V4_PROD_HOME:prod,CONTENT_RSI_V4_LOOPIT_BIN:loopit,
    CONTENT_RSI_V4_EXPLORE_TOOL:join(repo,'system/tests/fixtures/explore_pid_queue.py'),
    CONTENT_RSI_V4_EXPLORE_CONFIG:join(root,'admin.json'),LOOPIT_OPS_DATA_DIR:root}
  const receipt=join(dir,'recommendations/r1.json')
  const calls=()=>existsSync(join(root,'calls')) ? readFileSync(join(root,'calls'),'utf8').trim().split('\n') : []
  function run(args:string[], error?:RegExp) {
    const r=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),'recommend',...args],
      {cwd:root,env,encoding:'utf8',timeout:20000})
    assert.ifError(r.error)
    assert.doesNotMatch(r.stdout+r.stderr,/secret-must-not-leak|another-game|third-game|other-session/)
    if(error){
      assert.equal(r.status,1,r.stdout)
      assert.match(r.stderr,error)
      return
    }
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  const cli=(args:string[],error?:RegExp)=>run(['demo',...args],error)
  return {dir,games,cli,run,mode,calls,queue,published,tested,response,receipt,
    saved:()=>readJSON<{status:string,vv:number}>(receipt),remote:()=>readJSON<{items:typeof tail}>(join(root,'queue.json')).items}
}

test('预检只读本机，默认 500 VV，拒绝无效参数、未上线、成品不符和测试项目',skip,t=>{
  const f=fixture(t)
  const pre=f.cli([])
  assert.deepEqual([pre.mode,pre.vv,pre.status,pre.projectId,pre.build],['preflight',500,null,first.pid,'9007199254740993'])
  assert.equal(f.cli(['--vv','250']).vv,250)
  for(const vv of ['0','1.5','01','2147483648'])f.cli(['--vv',vv],/--vv/)
  f.cli(['--status','--apply'],/不能同时/)
  f.cli(['--status','--vv','500'],/额度/)
  f.cli(['--execute'],/Unknown option|--execute/)
  f.cli(['extra'],/recommend/)
  f.published({status:'in_review'})
  f.cli(apply,/正式版/)
  f.published({runId:'old'})
  f.cli(apply,/成品/)
  f.published()
  f.tested({projectId:first.pid.toUpperCase()})
  f.cli(apply,/冲突/)
  f.tested()
  f.published({profile:'other'})
  f.cli(apply,/账号/)
  assert.deepEqual(f.calls(),[])
  assert.ok(!existsSync(f.receipt))
})

test('申请前重新核验构建与审核，排除测试项目和不完整名单',skip,t=>{
  const f=fixture(t)
  f.response({build_id:'different'})
  f.cli(apply,/构建号/)
  f.response({audit:'rejected'})
  f.cli(apply,/审核/)
  f.response()
  f.mode('staging')
  f.cli(apply,/名单/)
  f.mode('normal')
  f.queue(tail,{pid_count:3})
  f.cli(apply,/名单/)
  f.queue(tail,{status:'syncing'})
  f.cli(query,/名单/)
  assert.ok(!existsSync(f.receipt))
  assert.ok(!f.calls().includes('PUT'))
})

test('首次申请置顶且保留其他作品顺序和额度，同一正式发布只提交一次',skip,t=>{
  const f=fixture(t)
  const res=f.cli(apply)
  assert.deepEqual([res.status,res.externalWrites,res.queueVersion],['synced',1,'9007199254741000'])
  assert.deepEqual(f.remote(),[first,...tail])
  const again=f.cli(apply)
  assert.deepEqual([again.status,again.externalWrites],['synced',0])
  assert.equal(f.cli([]).status,'synced')
  f.cli([...apply,'--vv','501'],/额度/)
  f.cli(['--vv','501'],/额度/)
  assert.deepEqual(f.calls(),['CHECK','GET','GET','PUT','GET'])
  const status=f.cli(query)
  assert.deepEqual([status.status,status.currentVv,status.vv],['synced',500,500])
  assert.doesNotMatch(readFileSync(f.receipt,'utf8'),/another-game|third-game|secret/)
})

test('名单已有本项目时不置顶、不补量、不改额',skip,t=>{
  const f=fixture(t)
  f.queue([...tail,{...first,vv:250}])
  f.cli(apply,/其他额度/)
  assert.ok(!existsSync(f.receipt))
  assert.equal(f.cli([...apply,'--vv','250']).status,'already_present')
  assert.equal(f.cli(query).currentVv,250)
  assert.ok(!f.calls().includes('PUT'))
  assert.deepEqual(f.remote(),[...tail,{...first,vv:250}])
})

test('远端名单已有历史测试项目时，正式项目仍可申请推荐并保留原有尾部',skip,t=>{
  const f=fixture(t), existing=[...tail,{pid:'staging-pid',vv:500}]
  f.queue(existing)
  const res=f.cli(apply)
  assert.deepEqual([res.status,res.externalWrites],['synced',1])
  assert.deepEqual(f.remote(),[first,...existing])
})

test('写入后断线不自动重发，查询核对整张名单后补记同步',skip,t=>{
  const f=fixture(t)
  f.mode('lost-reply')
  f.cli(apply,/未确认/)
  assert.equal(f.saved().status,'unknown')
  f.mode('normal')
  f.cli(apply,/未确认/)
  f.cli([],/未确认/)
  assert.equal(f.cli(query).status,'synced')
  assert.equal(f.saved().status,'synced')
  assert.equal(f.calls().filter(x=>x==='PUT').length,1)
})

test('回读缺少其他作品时保持未确认，不记成功',skip,t=>{
  const f=fixture(t)
  f.mode('lost-tail')
  f.cli(apply,/回读/)
  f.mode('normal')
  assert.equal(f.cli(query).status,'unknown')
  f.cli(apply,/禁止重复/)
  assert.equal(f.calls().filter(x=>x==='PUT').length,1)
})

test('名单版本冲突或平台 409 拒绝时未写入，可重新申请且只写一次',skip,t=>{
  const f=fixture(t)
  f.mode('conflict')
  f.cli(apply,/版本已变化，未写入推荐/)
  assert.equal(f.saved().status,'not_submitted')
  f.mode('refused')
  f.cli(apply,/未写入推荐/)
  assert.equal(f.cli(query).status,'not_submitted')
  assert.deepEqual(f.remote(),[{pid:'other-session',vv:14},...tail])
  f.mode('normal')
  assert.equal(f.cli(apply).status,'synced')
  assert.deepEqual(f.remote(),[first,{pid:'other-session',vv:14},...tail])
  assert.equal(f.calls().filter(x=>x==='PUT').length,2)
})

test('区分 Cloudflare 1010 与普通 403，读取失败不提交、不泄露响应',skip,t=>{
  const f=fixture(t)
  f.mode('cloudflare')
  f.cli(query,/HTTP 403，Cloudflare 1010/)
  f.mode('denied')
  f.cli(apply,/HTTP 403）/)
  assert.deepEqual(f.calls(),['CHECK','GET','CHECK','GET'])
  assert.ok(!existsSync(f.receipt))
})

test('申请与查询不抢占进行中的作品写锁',skip,t=>{
  const f=fixture(t)
  const lock=join(f.dir,'.writer')
  writeJSON(lock,{pid:process.pid,token:'busy'})
  f.cli(apply,/原操作仍在运行/)
  f.cli(query,/原操作仍在运行/)
  assert.equal(f.cli([]).mode,'preflight')
  assert.equal(readJSON<{token:string}>(lock).token,'busy')
  assert.deepEqual(f.calls(),[])
})

test('只给 PID 就能预检、申请和查询，不依赖本地作品，重复申请不重写',skip,t=>{
  const f=fixture(t)
  rmSync(f.games,{recursive:true})
  assert.equal(f.run(direct).vv,500)
  f.run(['--pid','../demo','--apply'],/PID|pid/)
  f.run([...direct,...direct,...apply],/只接受/)
  f.cli([...direct,...apply],/只接受/)
  f.run([...direct,'--vv','0',...apply],/--vv/)
  assert.ok(!existsSync(f.games))
  assert.deepEqual(f.calls(),[])
  const res=f.run(['--pid',first.pid.toUpperCase(),'--vv','320',...apply])
  assert.deepEqual([res.status,res.projectId,res.externalWrites],['synced',first.pid,1])
  assert.deepEqual(f.remote(),[{pid:first.pid,vv:320},...tail])
  assert.equal(f.run([...direct,...query]).currentVv,320)
  assert.equal(f.run([...direct,...apply]).externalWrites,0)
  assert.equal(f.calls().filter(x=>x==='PUT').length,1)
  assert.ok(!existsSync(f.dir))
})

test('PID 不属于正式号、审核不通过、测试项目或已在名单时都不写入',skip,t=>{
  const f=fixture(t), send=[...direct,...apply]
  f.mode('unowned')
  f.run(send,/正式号/)
  f.mode('normal')
  f.response({audit:'rejected'})
  f.run(send,/审核/)
  f.response({visibility:'private'})
  f.run(send,/公开/)
  f.response()
  f.mode('staging')
  f.run(send,/名单/)
  f.mode('normal')
  f.queue([...tail,first])
  f.run([...send,'--vv','250'],/其他额度/)
  assert.equal(f.run(send).status,'already_present')
  assert.deepEqual(f.remote(),[...tail,first])
  assert.ok(!f.calls().includes('PUT'))
})

test('PID 写入后断线只允许查询补记，同一构建不重复写',skip,t=>{
  const f=fixture(t)
  f.mode('lost-reply')
  f.run([...direct,...apply],/--pid .* --status/)
  f.mode('normal')
  f.run([...direct,...apply],/禁止重复/)
  assert.equal(f.run([...direct,...query]).status,'synced')
  assert.equal(f.calls().filter(x=>x==='PUT').length,1)
})
