import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

type Result = { staging?:string; prod?:string; second?:string; cli?:string; error?:string }
const moduleURL = new URL('../release/accounts.ts',import.meta.url).href

// 每次检查启动独立进程，加载模块之前就切到模拟 HOME，不继承宿主的账号环境。
const probe = `
  import { configureAccounts, stagingAccount } from '${moduleURL}'
  const [dir,other,prodUid] = process.argv.slice(1)
  const before=JSON.stringify(process.env)
  try {
    const {staging={},prod={},binary}=other==='staging-only'?stagingAccount():configureAccounts(dir,{singleProd:other==='prod-only',prodUid:prodUid||undefined})
    const second=other&&!other.endsWith('-only')?configureAccounts(other).prod.home:undefined
    console.log(JSON.stringify({staging:staging.home,prod:prod.home,cli:binary,second}))
  } catch(e) { console.log(JSON.stringify({error:String(e)})) }
  if(before!==JSON.stringify(process.env)) throw Error('账号选择污染进程环境')
`

function fixture(t:TestContext) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-fake-accounts-')))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const game=join(home,'sample-game')
  const releases=join(game,'releases')
  const binding=join(releases,'official.json')
  const previous=join(releases,'prod.json')
  const profiles=join(home,'.loopit-profiles')
  const staging=join(profiles,'staging')
  const a=join(profiles,'official'), b=join(profiles,'official-b')
  const privateDir=join(home,'.loopit-publisher-private')
  const configFile=join(privateDir,'official-accounts.json')
  const allocation=join(privateDir,'official-allocation.json')
  const owners=join(privateDir,'owner-bindings.json')
  const bin=join(home,'.loopit-ops/toolkits/current/runtime/bin')
  const cli=join(bin,'launch-loopit')
  for(const dir of [game,privateDir,bin,staging,a,b]) mkdirSync(dir,{recursive:true})
  for(const dir of [staging,a,b]) writeFileSync(join(dir,'credentials.json'),'{"key":"test-only-never-store"}')
  writeFileSync(cli,'#!/bin/sh\nexit 73\n',{mode:0o700})
  const legacy='{"games":{"legacy":{"accountId":"b","projectId":"old"}}}\n'
  for(const f of [allocation,owners]) writeFileSync(f,legacy)
  const accounts:Record<string,{id:string;enabled:boolean;loopitHome:string;uid?:string;env?:string}>={
    a:{id:'a',enabled:true,loopitHome:'official'},
    b:{id:'b',enabled:true,loopitHome:'official-b'}
  }
  function writeConfig() {
    writeFileSync(configFile,JSON.stringify({allocationMode:'random',splitAccounts:Object.keys(accounts),accounts}))
  }
  writeConfig()
  function run(extra:Record<string,string>={},second='',prodUid=''):Result {
    const output=execFileSync(process.execPath,[
      '--no-warnings','--experimental-strip-types','--input-type=module','-e',probe,
      game,second,prodUid
    ],{cwd:home,env:{HOME:home,USERPROFILE:home,TMPDIR:home,PATH:bin,...extra},encoding:'utf8',timeout:10_000})
    for(const f of [allocation,owners]) assert.equal(readFileSync(f,'utf8'),legacy)
    return JSON.parse(output.trim().split('\n').at(-1)!)
  }
  function reserve() {
    const result=run()
    assert.equal(result.error,undefined)
    assert.ok(result.prod===a || result.prod===b)
    assert.equal(result.staging,staging)
    assert.equal(result.cli,cli)
    assert.ok(existsSync(binding))
    const saved=readFileSync(binding,'utf8')
    assert.ok(!saved.includes('test-only-never-store'))
    assert.deepEqual(JSON.parse(saved),{
      gameId:'sample-game',accountId:result.prod===a?'a':'b',
      profile:createHash('sha256').update(result.prod).digest('hex')
    })
    return result.prod
  }
  function seedProd(path:string) {
    const profile=createHash('sha256').update(path).digest('hex')
    mkdirSync(releases,{recursive:true})
    writeFileSync(previous,JSON.stringify({target:'prod',profile,status:'live',releaseId:'prev',gameId:'sample-game',projectId:'project-a'}))
  }
  return {a,b,staging,game,binding,previous,configFile,accounts,run,reserve,seedProd,writeConfig}
}

test('首次正式分配落入配置池，进程重启复用且不改旧分配记录',t=>{
  const f=fixture(t)
  const original=readFileSync(f.configFile,'utf8')
  assert.ok(!existsSync(f.binding))
  const selected=f.reserve()
  assert.equal(f.run().prod,selected)
  assert.equal(f.reserve(),selected)
  assert.equal(readFileSync(f.configFile,'utf8'),original)
})

test('指定正式号按长 UID 精确匹配，异常不分号，不改已有绑定',t=>{
  const f=fixture(t), uid='9007199254740993', other='9007199254740992'
  Object.assign(f.accounts.a,{uid:other,env:'prod'})
  Object.assign(f.accounts.b,{uid,env:'prod'})
  const pick=(id=uid)=>f.run({},'prod-only',id)
  for(const state of [{enabled:false},{enabled:true,env:'staging'},{env:'prod',uid:other}]){
    Object.assign(f.accounts.b,state)
    f.writeConfig()
    assert.match(pick().error??'',/唯一启用/)
    assert.ok(!existsSync(f.binding))
  }
  assert.match(pick(other).error??'',/唯一启用/)
  assert.match(f.run({CONTENT_RSI_V4_GAMES_DIR:f.game},'prod-only',uid).error??'',/自定义游戏库/)
  f.accounts.b.uid=uid
  f.writeConfig()
  assert.equal(pick().prod,f.b)
  const binding=readFileSync(f.binding,'utf8')
  assert.equal(JSON.parse(binding).accountId,'b')
  assert.match(pick(other).error??'',/首次分配/)
  f.accounts.b.enabled=false
  f.writeConfig()
  assert.match(pick().error??'',/唯一启用/)
  assert.equal(readFileSync(f.binding,'utf8'),binding)
})

test('同一进程连续处理两款作品，第二款使用自己的正式账号',t=>{
  const f=fixture(t)
  f.seedProd(f.a)
  const second=join(f.game,'other')
  mkdirSync(join(second,'releases'),{recursive:true})
  writeFileSync(join(second,'releases','official.json'),JSON.stringify({
    accountId:'b',gameId:'other',profile:createHash('sha256').update(f.b).digest('hex')
  }))
  const r=f.run({},second)
  assert.equal(r.error,undefined)
  assert.equal(r.prod,f.a)
  assert.equal(r.second,f.b)
})

test('原正式回执的 profile 能恢复对应账号，不覆盖原回执',t=>{
  const f=fixture(t)
  f.seedProd(realpathSync(f.b))
  const old=readFileSync(f.previous,'utf8')
  assert.equal(f.reserve(),f.b)
  assert.equal(readFileSync(f.previous,'utf8'),old)
})

test('旧回执的 profile 与池内账号均不匹配时，拒绝随机重绑',t=>{
  const f=fixture(t)
  f.seedProd(join(f.game,'retired-profile'))
  assert.ok(f.run().error)
  assert.ok(!existsSync(f.binding))
})

for(const reason of ['停用','移除','凭据缺失']) test('已绑定账号'+reason+'时保留原绑定并停止',t=>{
  const f=fixture(t)
  const selected=f.reserve()
  const key=selected===f.a?'a':'b'
  const binding=readFileSync(f.binding,'utf8')
  if(reason==='停用') f.accounts[key].enabled=false
  if(reason==='移除') delete f.accounts[key]
  if(reason==='凭据缺失') rmSync(join(selected,'credentials.json'))
  f.writeConfig()
  assert.ok(f.run().error)
  assert.equal(readFileSync(f.binding,'utf8'),binding)
})

test('指定游戏库或任何一个手动账号目录时，禁止混入宿主默认账号',t=>{
  const f=fixture(t)
  writeFileSync(f.configFile,'invalid config must not be read')
  for(const key of ['CONTENT_RSI_V4_GAMES_DIR','CONTENT_RSI_V4_STAGING_HOME','CONTENT_RSI_V4_PROD_HOME']){
    const result=f.run({[key]:f.game})
    assert.match(result.error??'',/CONTENT_RSI_V4_(STAGING|PROD)_HOME/)
    assert.ok(!existsSync(f.binding))
  }
  const both={CONTENT_RSI_V4_STAGING_HOME:f.staging,CONTENT_RSI_V4_PROD_HOME:f.staging}
  assert.match(f.run(both).error??'',/账号目录必须分开/)
  assert.equal(f.run({...both,CONTENT_RSI_V4_PROD_HOME:f.a}).prod,f.a)
})

test('手工指定正式号不能改变测试号送审前已选好的账号',t=>{
  const f=fixture(t)
  const selected=f.reserve()
  const other=selected===f.a?f.b:f.a
  const override=(home:string)=>f.run({CONTENT_RSI_V4_STAGING_HOME:f.staging,CONTENT_RSI_V4_PROD_HOME:home})
  assert.match(override(other).error??'',/与首次分配/)
  assert.equal(override(selected).prod,selected)
  assert.equal(f.reserve(),selected)
})

test('只发正式号不需要测试号能登录，但正式号仍不能指向测试号目录',{skip:process.platform==='win32'},t=>{
  const f=fixture(t), pick=()=>f.run({},'prod-only')
  rmSync(join(f.staging,'credentials.json'))
  const r=pick()
  assert.deepEqual([r.error,r.staging],[undefined,undefined])
  assert.ok(r.prod===f.a || r.prod===f.b)
  assert.equal(pick().prod,r.prod)
  rmSync(f.staging,{recursive:true})
  symlinkSync(r.prod!,f.staging)
  assert.match(pick().error??'',/账号目录必须分开/)
})

test('仅测试号只取测试号，不分配正式号，测试号目录指向正式号时拒绝',{skip:process.platform==='win32'},t=>{
  const f=fixture(t), pick=()=>f.run({},'staging-only')
  const r=pick()
  assert.deepEqual([r.error,r.staging,r.prod],[undefined,f.staging,undefined])
  assert.ok(!existsSync(f.binding))
  rmSync(f.staging,{recursive:true})
  symlinkSync(f.b,f.staging)
  assert.match(pick().error??'',/账号目录必须分开/)
  // 读不到正式号配置就无法核对，也停下。
  rmSync(f.configFile)
  assert.match(pick().error??'',/缺少正式号随机分配配置/)
})
