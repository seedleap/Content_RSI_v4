// 标签队列。后台、登录和 Loopit 都是替身，名单在临时目录里，不访问真实服务。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { queue } from '../queue/index.ts'
import { readJSON, repo, sha, writeJSON } from '../workshop/files.ts'

const skip={skip:process.platform==='win32' ? 'POSIX file locks' :
  spawnSync('python3',['--version']).status!==0 && 'python3 unavailable'}
const api='/sources/video/pids'
const others=['another-game','third-game']

function fixture(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-tag-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const games=join(root,'games')
  mkdirSync(join(root,'home'))
  const env={PATH:process.env.PATH!,HOME:join(root,'home'),TMPDIR:root,CONTENT_RSI_V4_GAMES_DIR:games,
    CONTENT_RSI_V4_EXPLORE_TOOL:join(repo,'system/tests/fixtures/explore_pid_queue.py'),
    CONTENT_RSI_V4_EXPLORE_CONFIG:join(root,'admin.json'),LOOPIT_OPS_DATA_DIR:root}
  // 只写已公开作品的档案和两端回执。
  function game(gameId:string, prod={}, extra={}) {
    const dir=join(games,gameId), snap={runId:'run-1',methodId:sha('method'),digest:sha('source')}
    mkdirSync(join(dir,'releases'),{recursive:true})
    writeJSON(join(dir,'game.json'),{schemaVersion:1,gameId,status:'ready',run:{...snap,phase:'done'},current:snap,...extra})
    for(const target of ['staging','prod'])writeJSON(join(dir,'releases',target+'.json'),{...snap,gameId,target,releaseId:'r1',
      taskId:'task',projectId:gameId+'-'+target,profile:sha(target),status:'live',step:'release-status',coverDigest:sha('cover'),
      ...(target==='prod' ? prod : {})})
    return dir
  }
  const list=(change={})=>writeJSON(join(root,'sources.json'),{version:'9007199254740993',pids:others,synced:true,...change})
  const mode=(...steps:string[])=>writeFileSync(join(root,'sources-mode'),steps.join('\n'))
  writeFileSync(join(root,'mode'),'normal')
  writeJSON(join(root,'queue.json'),{version:'1',status:'synced',items:[],pid_count:0})
  list()
  const args=(rest:string[])=>['--experimental-strip-types',join(repo,'system/cli.ts'),...rest]
  function cli(exit:number, ...rest:string[]) {
    const r=spawnSync(process.execPath,args(rest),{cwd:root,env,encoding:'utf8',timeout:60000})
    assert.ifError(r.error)
    assert.equal(r.status,exit,r.stderr+r.stdout)
    assert.doesNotMatch(r.stdout+r.stderr,/secret-must-not-leak|another-game|third-game|rival/)
    return r
  }
  const run=(exit:number, ...rest:string[])=>JSON.parse(cli(exit,...rest).stdout)
  // 名单请求，不含借用登录时读的推荐名单。
  const calls=()=>existsSync(join(root,'calls')) ? readFileSync(join(root,'calls'),'utf8').trim().split('\n').filter(c=>c.includes(api)) : []
  return {root,games,env,game,list,mode,cli,run,args,calls,clear:()=>rmSync(join(root,'calls'),{force:true}),
    remote:()=>readJSON<{version:string,pids:string[],synced:boolean}>(join(root,'sources.json'))}
}
const get='GET '+api, post='POST '+api, retry='POST '+api+'/retry'

test('自动登记默认关闭，总开关和接口路径存在本机游戏库，只收站内路径',skip,t=>{
  const f=fixture(t)
  assert.deepEqual(f.run(0,'tag'),{enabled:false})
  assert.match(f.cli(1,'tag','--on').stderr,/--api/)
  for(const bad of ['https://example.org/pids','//example.org/pids','/a/../b','/a?x=1','pids',''])
    assert.match(f.cli(1,'tag','--on','--api='+bad).stderr,/--api 需要以/,bad)
  assert.deepEqual(f.run(0,'tag'),{enabled:false})
  assert.deepEqual(f.run(0,'tag','--api',api),{enabled:false,api})
  assert.deepEqual(f.run(0,'tag','--on'),{enabled:true,api})
  assert.deepEqual(f.run(0,'tag','--off'),{enabled:false,api})
  for(const bad of [['--on','--off'],['--status'],['demo','--on'],['demo','demo'],['demo','--api',api]])f.cli(1,'tag',...bad)
  assert.deepEqual(f.run(0,'tag'),{enabled:false,api})
  assert.deepEqual(f.calls(),[])
})

test('单独补交把正式号 PID 追加到名单，重复执行不再写入，查询只读',skip,t=>{
  const f=fixture(t), dir=f.game('demo')
  assert.match(f.cli(1,'tag','demo').stderr,/尚未设置接口路径/)
  assert.ok(!existsSync(join(dir,'tag.json')))
  f.run(0,'tag','--api',api)
  // 总开关关着也能单独补交。
  const seen=f.run(0,'tag','demo','--status')
  assert.deepEqual([seen.projectId,seen.listed,seen.synced],['demo-prod',false,false])
  assert.equal(f.run(0,'status','demo').tag,undefined)
  const done=f.run(0,'tag','demo')
  assert.deepEqual([done.status,done.source,done.projectId,done.version,done.problem],['synced','video','demo-prod','9007199254740994',undefined])
  assert.deepEqual(f.remote().pids,[...others,'demo-prod'])
  assert.deepEqual(f.calls(),[get,get,post,get])
  f.clear()
  assert.equal(f.run(0,'tag','demo').status,'synced')
  assert.equal(f.run(0,'tag','demo','--status').synced,true)
  assert.deepEqual(f.calls(),[get,get])
  assert.equal(f.run(0,'status','demo').tag.status,'synced')
  assert.doesNotMatch(readFileSync(join(dir,'tag.json'),'utf8'),/another-game|secret/)
})

test('未公开、测试号冲突或正在操作的作品不登记',skip,t=>{
  const f=fixture(t)
  f.run(0,'tag','--api',api)
  f.game('review',{status:'in_review'})
  assert.match(f.cli(1,'tag','review').stderr,/尚未确认公开/)
  f.game('mixed',{projectId:'MIXED-staging'})
  assert.match(f.cli(1,'tag','mixed').stderr,/冲突/)
  const busy=f.game('busy')
  writeJSON(join(busy,'.writer'),{pid:process.pid,token:'busy'})
  assert.match(f.cli(1,'tag','busy').stderr,/原操作仍在运行/)
  f.cli(1,'tag','missing')
  assert.deepEqual(f.calls(),[])
})

test('版本冲突、答复丢失、响应外层和推荐待同步都以重新读到的名单为准',skip,t=>{
  const f=fixture(t)
  f.run(0,'tag','--api',api)
  const cases:[string,string[],string[]][]=[
    ['conflict',['','rival'],[get,post+' rival',get,post,get]],
    ['lost',['','lost'],[get,post+' lost',get]],
    ['dropped',['','down'],[get,post+' down',get,post,get]],
    ['outage',['502'],[get+' 502',get,post,get]],
    ['wrapped',['wrapped'],[get+' wrapped',post,get]],
    // 已存入名单但没同步到推荐，只重发当前版本，不再追加。
    ['unsynced',['','unsynced'],[get,post+' unsynced',get,retry,get]],
  ]
  for(const [name,steps,expected] of cases){
    f.game(name)
    f.clear()
    f.mode(...steps)
    assert.equal(f.run(0,'tag',name).status,'synced',name)
    assert.deepEqual(f.calls(),expected,name)
    assert.equal(f.remote().pids.filter(p=>p===name+'-prod').length,1,name)
  }
  assert.deepEqual(f.remote().pids.slice(0,2),others)
})

test('权限不足、名单已满、响应不符和一直未同步都留下原因，可再次补交',skip,t=>{
  const f=fixture(t)
  f.run(0,'tag','--api',api)
  f.game('demo')
  const refused:[string[],RegExp][]=[
    [['403'],/HTTP 403.*权限/],[['','403'],/HTTP 403.*权限/],[['401'],/HTTP 401/],[['404'],/--api/],[['odd'],/响应与接口说明不符/],
    [['','400'],/拒绝登记/],[Array(6).fill('down'),/连接中断/],
  ]
  for(const [steps,problem] of refused){
    f.mode(...steps)
    const row=f.run(1,'tag','demo')
    assert.equal(row.status,'failed',steps.join())
    assert.match(row.problem,problem)
    assert.match(f.run(0,'status','demo').tag.next,/tag demo$/)
  }
  assert.deepEqual(f.remote().pids,others)
  f.list({pids:Array.from({length:5000},(_,n)=>'p'+n)})
  f.mode()
  f.clear()
  assert.match(f.run(1,'tag','demo').problem,/已满/)
  assert.deepEqual(f.calls(),[get])
  f.list({pids:[...others,'demo-prod'],synced:false})
  f.mode(...Array(5).fill(['','unsynced']).flat())
  const stuck=f.run(1,'tag','demo')
  assert.deepEqual([stuck.status,stuck.problem],['unsynced','已存入来源名单，但推荐同步待确认'])
  f.mode()
  assert.equal(f.run(0,'tag','demo').status,'synced')
})

test('本机请求出错单独说明，不当作断线，也不重试',skip,t=>{
  const f=fixture(t)
  f.run(0,'tag','--api',api)
  f.game('demo')
  f.mode('','broken')
  const row=f.run(1,'tag','demo')
  assert.equal(row.status,'failed')
  assert.match(row.problem,/本机推荐工具/)
  assert.doesNotMatch(row.problem,/连接中断/)
  assert.deepEqual(f.calls(),[get,post+' broken'])
  assert.deepEqual(f.remote().pids,others)
  assert.equal(f.run(0,'tag','demo').status,'synced')
})

test('多款同时登记互不覆盖',skip,async t=>{
  const f=fixture(t), ids=['one','two','three']
  f.run(0,'tag','--api',api)
  ids.forEach(id=>f.game(id))
  const codes=await Promise.all(ids.map(id=>new Promise(done=>
    spawn(process.execPath,f.args(['tag',id]),{cwd:f.root,env:f.env,stdio:'ignore'}).once('exit',done))))
  assert.deepEqual(codes,[0,0,0])
  assert.deepEqual(f.remote().pids.toSorted(),[...others,...ids.map(id=>id+'-prod')].toSorted())
})

test('整批关闭写进每个条目，已公开但没登记完的在队列状态里单列',skip,async t=>{
  const f=fixture(t), signal=new AbortController().signal
  mkdirSync(f.games)
  const ask=(...args:string[])=>queue(f.games,args,signal,()=>{}) as Promise<any>
  await ask('add','https://example.org/1','https://example.org/2','--no-tag','--blind')
  await ask('add','https://example.org/3')
  const item=(n:number)=>join(f.games,'.queue/items/000'+n+'.json')
  assert.deepEqual([1,2,3].map(n=>readJSON<{options:{noTag?:true}}>(item(n)).options.noTag),[true,true,undefined])
  assert.equal('untagged' in await ask('status'),false)
  for(const [n,status] of [[1,'synced'],[2,'failed'],[3,undefined]] as const){
    const gameId='game_1217_000'+n, dir=f.game(gameId)
    writeJSON(item(n),{...readJSON<object>(item(n)),state:'live',gameId})
    if(status)writeJSON(join(dir,'tag.json'),{gameId,source:'video',status,problem:status==='failed' ? '后台登录未通过' : undefined})
  }
  const report=await ask('status')
  assert.deepEqual(report.untagged,[{item:'0002',gameId:'game_1217_0002',status:'failed',problem:'后台登录未通过',next:'npm run -s v4 -- tag game_1217_0002'}])
  assert.deepEqual(report.attention,[])
})
