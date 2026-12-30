// Two-round information isolation through the real session dispatch and process
// launcher. A fake hub in a temporary home is the only thing that can run. It records
// what each round can observe: arguments, environment, prompt and workspace.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openMaterials } from '../material/store.ts'
import { digestSource, gamePath, repo } from '../workshop/files.ts'
import { create } from '../workshop/game.ts'
import { readGame, readMethod } from '../workshop/ledger.ts'
import { invoke } from '../workshop/opus.ts'
import { runTurns } from '../workshop/produce.ts'
import { boundary, fakeHub, split } from './fake-hub.ts'
import { asked, putMaterial } from './material-kit.ts'

const A='aa000000-0000-4000-8000-000000000001'
const B='bb000000-0000-4000-8000-000000000002'
const review='https://example.org/review/isolation'
const actor={model:'claude-fixture',effort:'high'}
const title='尚未公开的标题'
const html=(n:string)=>'<button>'+n+'</button><script>document.querySelector("button").onclick=e=>e.target.innerText+="!"</script>'
const template=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8')
const foundation=/loopit|1214|foundation|integrat/i
const ledger=['game.json','method.json','runs.jsonl','runs','prototype','current','releases','.switch','.writer']
const posix={skip:process.platform==='win32' && 'The fake home requires POSIX'}
const signal=new AbortController().signal
const verified={core:'verified',action:'tap',steps:1} as const
// Values a production shell may hold. None of them may reach a writer.
const secrets={
  OPENAI_API_KEY:'sk-fixture-openai-0000000000', GH_TOKEN:'gh-fixture-token', NODE_OPTIONS:'--require=/nonexistent',
  LOOPIT_HOME:'/fixture/loopit-home', CONTENT_RSI_V4_LOOPIT_BIN:'/fixture/loopit',
  CONTENT_RSI_V4_STAGING_HOME:'/fixture/stage-account', CONTENT_RSI_V4_PROD_HOME:'/fixture/prod-account',
}

type Call={args:string[],cwd:string,prompt:string,env:Record<string,string>,review?:Record<string,string>,tree:string[],parent:string[],
  prior:Record<string,boolean>,files:Record<string,string>}
type Step={thread?:string,write?:Record<string,string>,read?:string[],message?:string,blind?:boolean,drop?:string[]}

function fixture(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-phases-')))
  const bin=join(root,'bin'), home=join(root,'home'), games=join(root,'games'), temp=join(root,'tmp')
  for(const path of [bin,home,games,temp])mkdirSync(path)
  const log=join(root,'calls.jsonl'), plan=join(root,'plan.json')
  const original=process.env
  process.env={PATH:bin,HOME:home,CODEX_HOME:home,TMPDIR:temp,LANG:'zh_CN.UTF-8',
    CONTENT_RSI_V4_GAMES_DIR:games,...secrets}
  t.after(()=>{
    process.env=original
    rmSync(root,{recursive:true,force:true})
  })
  fakeHub(home,`
const log=${JSON.stringify(log)},planFile=${JSON.stringify(plan)}
const plan=JSON.parse(fs.readFileSync(planFile,'utf8'))
const step=plan.shift()
fs.writeFileSync(planFile,JSON.stringify(plan))
if(!step){console.error(JSON.stringify({error:'unexpected session'}));process.exit(9)}
const tree=[]
const walk=(dir,prefix)=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  if(prefix+e.name==='.tmp')continue
  if(e.isDirectory())walk(path.join(dir,e.name),prefix+e.name+'/');else tree.push(prefix+e.name)}}
walk(cwd,'')
const before=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').map(s=>JSON.parse(s)):[]
const prior=Object.fromEntries(before.map(c=>[c.cwd,fs.existsSync(c.cwd)]))
const files=Object.fromEntries((step.read||[]).map(f=>[f,fs.existsSync(f)?fs.readFileSync(f,'utf8'):null]))
fs.appendFileSync(log,JSON.stringify({args,cwd,prompt,env:process.env,review,tree:tree.sort(),
  parent:fs.readdirSync(path.dirname(cwd)).sort(),prior,files})+'\\n')
const id=session??step.thread
started(id)
if(!step.blind)look()
for(const [file,body] of Object.entries(step.write||{})){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,body)
}
for(const name of step.drop||[])fs.rmSync(name,{recursive:true})
finished(id,step.message||'ok',{input_tokens:3,output_tokens:2})
`,true)
  const calls=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s) as Call):[]
  const queue=(steps:Step[])=>writeFileSync(plan,JSON.stringify(steps))
  return {root,home,games,temp,calls,queue}
}
const option=(call:Call,key:string)=>{
  const at=call.args.indexOf('--'+key)
  return at<0?undefined:call.args[at+1]
}
const instructions=(call:Call)=>split(call.prompt).note
const request=(call:Call)=>split(call.prompt).request
const inside=(path:string,root:string)=>path===root || path.startsWith(root+sep)

// Every round gets the game's own model and only the whitelisted environment, never the
// release credentials. The original sentence bounds what it reads.
function common(call:Call,hidden:string[]) {
  assert.equal(option(call,'cwd'),call.cwd)
  assert.equal(option(call,'model'),actor.model)
  assert.equal(option(call,'effort'),actor.effort)
  assert.ok(instructions(call).endsWith(boundary))
  for(const key of Object.keys(secrets))assert.ok(!(key in call.env),key+' 不应传给制作会话')
  assert.ok(!Object.keys(call.env).some(key=>/^CONTENT_RSI|^LOOPIT|^CODEX/i.test(key)))
  for(const value of Object.values(secrets))assert.ok(!JSON.stringify(call).includes(value))
  for(const value of hidden)assert.ok(!call.prompt.includes(value),'制作会话不应看到 '+value)
}

test('round one sees only the review, round two only the prototype and foundation, both in one session',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001'})
  g.title=title
  const dir=gamePath(f.games,g.gameId)
  f.queue([
    {thread:A,write:{'index.html':html('甲')}},
    {write:{'loopit/NOTES.md':'integrated'},read:['index.html']},
    {write:{'loopit/NOTES.md':'repaired'},read:['loopit/NOTES.md']},
  ])
  let checks=0
  const ready=await runTurns(dir,g,signal,()=>{},invoke,async()=>{
    if(++checks===1)throw new Error('needs fix: 缺少游戏专属的双端同步测试')
    return verified
  })
  const [first,second,repair]=f.calls()
  assert.equal(f.calls().length,3)
  const hidden=[g.gameId,g.run.runId,title,f.games,secrets.CONTENT_RSI_V4_STAGING_HOME,secrets.CONTENT_RSI_V4_PROD_HOME]
  for(const call of [first,second,repair])common(call,hidden)

  // Round one: a fresh session in an empty folder outside the repository and
  // the game library. It has the review link and nothing about the foundation.
  assert.equal(first.args[0],'run')
  assert.deepEqual(first.tree,[])
  assert.deepEqual(first.parent,['work'])
  for(const root of [repo,f.games])assert.ok(!inside(first.cwd,root),'首轮工作区位于 '+root)
  for(const value of [g.gameId,g.run.runId,title])assert.ok(!first.cwd.includes(value))
  assert.equal(request(first),template('create').replace('{{review_url}}',review))
  assert.equal(first.prompt.split(review).length,2)
  assert.doesNotMatch(first.prompt,foundation)
  assert.ok(!first.prompt.includes(template('integrate').trim().slice(0,24)))
  assert.match(instructions(first),/review\.mjs watch .*watch the review/)
  const record=join(dir,'runs',g.run.runId,'review.jsonl')

  // Round two: the same session continues on a copy of the sealed prototype
  // with the foundation installed. The prompt does not repeat the review link,
  // but the viewer can show it again. The draft is gone and the ledger is not
  // part of the workspace.
  assert.deepEqual([second.args[0],option(second,'session')],['reply',A])
  assert.notEqual(second.cwd,first.cwd)
  assert.deepEqual(second.prior,{[first.cwd]:false})
  assert.equal(second.files['index.html'],html('甲'))
  assert.ok(second.tree.includes('loopit/INTEGRATION.md'))
  assert.ok(second.tree.includes('loopit/scripts/audio.mjs'))
  assert.doesNotMatch(first.prompt,/pnpm -s audio/)
  assert.match(second.prompt,/you can use `pnpm -s audio`.*Codex.*sound effects and background music/i)
  assert.ok(!second.tree.some(file=>ledger.includes(file.split('/')[0])),'接入工作区含制作记录')
  assert.equal(request(second),template('integrate').trim())
  assert.doesNotMatch(second.prompt,/https?:\/\/example\.org\b/i)
  assert.match(instructions(second),/loopit\//)
  for(const call of [first,second,repair]){
    assert.equal(call.review?.CONTENT_RSI_V4_REVIEW_URL,review)
    assert.equal(call.review?.CONTENT_RSI_V4_REVIEW_RECORD,record)
  }
  assert.equal(readFileSync(record,'utf8').trim().split('\n').length,3)

  // The repair stays in round two: same session, same copy, the check result only.
  assert.deepEqual([repair.args[0],option(repair,'session')],['reply',A])
  assert.equal(repair.cwd,second.cwd)
  assert.equal(repair.files['loopit/NOTES.md'],'integrated')
  assert.match(repair.prompt,/needs fix: 缺少游戏专属的双端同步测试/)
  assert.doesNotMatch(repair.prompt,/https?:\/\/example\.org\b/i)
  assert.match(instructions(repair),/Modify only the files inside loopit\//)

  assert.equal(ready.status,'ready')
  assert.equal(ready.threadId,A)
  assert.equal(ready.run.repairs,1)
  assert.equal(ready.run.inputTokens,9)
  assert.equal(readFileSync(join(dir,'prototype','index.html'),'utf8'),html('甲'))
  assert.equal(digestSource(join(dir,'prototype')),ready.prototype?.digest)
  assert.ok(!existsSync(join(dir,'prototype','loopit')))
  assert.equal(readFileSync(join(dir,'current','NOTES.md'),'utf8'),'repaired')
  assert.equal(readGame(dir).draft,undefined)
  assert.ok(!existsSync(dirname(first.cwd)))
})

// Douyin gives pictures only. They stand in for the link in round one and stay out of the game.
test('a prepared material sits in the first workspace as files and never reaches the prototype',posix,async t=>{
  const f=fixture(t), link='https://www.douyin.com/video/7687137164085206122'
  const materials=join(f.root,'materials'), store=openMaterials(materials)
  putMaterial(materials,link,{title:'小狗游泳',description:'第一次下水'})
  const from=store.reference(store.list()[0])!
  const g=create(f.games,from,actor,{id:'game_1217_0001'}), dir=gamePath(f.games,g.gameId)
  assert.deepEqual([g.url,g.material],['',{id:'douyin-7687137164085206122',url:link,files:['reference','reference.json']}])
  // 作品自己存了一份，素材库清掉也能接着做。
  rmSync(materials,{recursive:true})
  f.queue([
    {thread:A,write:{'index.html':html('甲')},read:['reference/00000500.jpg','reference.json']},
    {write:{'loopit/NOTES.md':'integrated'}},
  ])
  await runTurns(dir,g,signal,()=>{},invoke,async()=>verified)
  const [first,second]=f.calls()
  for(const call of [first,second])common(call,[g.gameId,f.games,link])
  assert.deepEqual(first.tree,['reference.json','reference/00000000.jpg','reference/00000500.jpg','reference/00001000.jpg'])
  assert.equal(first.files['reference/00000500.jpg'],'frame 500')
  assert.deepEqual(JSON.parse(first.files['reference.json']),{title:'小狗游泳',description:'第一次下水',duration:1.2,every:0.5})
  assert.equal(request(first),asked(template('create'),['reference']))
  for(const call of [first,second])assert.equal(call.review,undefined,'不给网页观看命令')
  assert.ok(!second.tree.some(file=>file.startsWith('reference')))
  assert.deepEqual(readdirSync(join(dir,'prototype')),['index.html'])
  assert.ok(existsSync(join(dir,'reference/00001000.jpg')))
  const file=join(dir,'game.json'), saved=JSON.parse(readFileSync(file,'utf8'))
  writeFileSync(file,JSON.stringify({...saved,material:{...saved.material,files:['../reference']}}))
  assert.throws(()=>readGame(dir),/素材档案不匹配/)
})

test('a merged production builds on the foundation in one isolated round, then only checks and repairs',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001',merged:true})
  g.title=title
  const dir=gamePath(f.games,g.gameId)
  f.queue([
    {thread:A,write:{'loopit/NOTES.md':'made'}},
    {write:{'loopit/NOTES.md':'repaired'},read:['loopit/NOTES.md']},
  ])
  let checks=0
  const ready=await runTurns(dir,g,signal,()=>{},invoke,async()=>{
    if(++checks===1)throw new Error('needs fix: 缺少双端同步测试')
    return verified
  })
  const [first,repair]=f.calls()
  assert.equal(f.calls().length,2)
  for(const call of [first,repair])common(call,[g.gameId,g.run.runId,title,f.games])

  // One new session outside the repository and the library. Its folder holds the foundation and nothing else.
  assert.equal(first.args[0],'run')
  assert.deepEqual(first.parent,['work'])
  for(const root of [repo,f.games])assert.ok(!inside(first.cwd,root),'首轮工作区位于 '+root)
  assert.ok(first.tree.includes('loopit/INTEGRATION.md') && first.tree.every(file=>file.startsWith('loopit/')))
  assert.equal(request(first),template('merged').trim().replace('{{review_url}}',review))
  assert.equal(first.review?.CONTENT_RSI_V4_REVIEW_URL,review)
  assert.deepEqual([Object.hasOwn(readMethod(dir,g.run.methodId),'integrate'),readGame(dir).merged],[false,true])

  // No integration turn. The repair goes back to that session, on the copy in work/.
  assert.deepEqual([repair.args[0],option(repair,'session'),repair.cwd],['reply',A,join(dir,'work')])
  assert.equal(repair.files['loopit/NOTES.md'],'made')
  assert.match(repair.prompt,/needs fix: 缺少双端同步测试/)
  const actions=readFileSync(join(dir,'runs.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line).action)
  assert.ok(!actions.includes('integrate'))
  assert.equal(ready.status,'ready')
  assert.equal(ready.run.repairs,1)
  // The seal is the first delivery itself, and signing takes the repaired copy.
  assert.equal(readFileSync(join(dir,'prototype','loopit','NOTES.md'),'utf8'),'made')
  assert.equal(digestSource(join(dir,'prototype')),ready.prototype?.digest)
  assert.equal(readFileSync(join(dir,'current','NOTES.md'),'utf8'),'repaired')
  assert.ok(!existsSync(dirname(first.cwd)))
})

test('the same review made twice opens a new session that cannot see the earlier game',posix,async t=>{
  const f=fixture(t)
  const make=async(id:string,thread:string,body:string)=>{
    const g=create(f.games,review,actor,{id})
    const dir=gamePath(f.games,id)
    f.queue([{thread,write:{'index.html':body}},{read:['index.html']}])
    await runTurns(dir,g,signal,()=>{},invoke,async()=>verified)
    return dir
  }
  const one=await make('game_1217_0001',A,html('一'))
  const sealed=readFileSync(join(one,'game.json'))
  const two=await make('game_1217_0002',B,html('二'))
  const [create1,integrate1,create2,integrate2]=f.calls()
  assert.equal(f.calls().length,4)
  assert.equal(create2.args[0],'run')
  assert.notEqual(create2.cwd,create1.cwd)
  assert.deepEqual(create2.tree,[])
  assert.deepEqual(create2.parent,['work'])
  assert.equal(create2.prior[create1.cwd],false)
  assert.equal(request(create2),request(create1))
  const {args,cwd,prompt,env,tree,parent}=create2
  for(const value of ['game_1217_0001',A,one])
    assert.ok(!JSON.stringify({args,cwd,prompt,env,tree,parent}).includes(value),'第二款首轮看到了 '+value)
  assert.deepEqual([integrate2.args[0],option(integrate2,'session')],['reply',B])
  assert.notEqual(integrate2.cwd,integrate1.cwd)
  assert.equal(integrate2.files['index.html'],html('二'))
  assert.deepEqual(readFileSync(join(one,'game.json')),sealed)
  assert.equal(readGame(two).threadId,B)
  const first=readGame(one)
  assert.equal(readFileSync(join(one,'prototype','index.html'),'utf8'),html('一'))
  assert.equal(digestSource(join(one,'prototype')),first.prototype?.digest)
  assert.equal(digestSource(join(one,'current')),first.current?.digest)
})

test('round one cannot hand in foundation files, so nothing is sealed or integrated',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001'})
  const dir=gamePath(f.games,g.gameId)
  f.queue([{thread:A,write:{'index.html':html('甲'),'loopit/INTEGRATION.md':'early'}}])
  await assert.rejects(runTurns(dir,g,signal,()=>{},invoke,async()=>verified),/预留的 loopit/)
  assert.equal(f.calls().length,1)
  assert.equal(readGame(dir).status,'blocked')
  assert.ok(!existsSync(join(dir,'prototype')))
  assert.ok(!existsSync(join(dir,'work')))
})

// No browser, entry file or launch check stands between round one and the seal.
// Whatever the session left is sealed as is and handed to the same session.
test('round one is sealed as handed in, without an index.html or a browser check',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001'})
  const dir=gamePath(f.games,g.gameId)
  const files={'game/main.js':'export const play=()=>"tap"','game/notes.md':'自由试玩记录'}
  f.queue([{thread:A,write:files},{read:Object.keys(files)}])
  const ready=await runTurns(dir,g,signal,()=>{},invoke,async()=>verified)
  const [first,second]=f.calls()
  assert.equal(f.calls().length,2)
  assert.deepEqual(second.files,files)
  assert.equal(ready.status,'ready')
  assert.ok(!existsSync(join(dir,'prototype','index.html')))
  for(const [file,body] of Object.entries(files))assert.equal(readFileSync(join(dir,'prototype',file),'utf8'),body)
  assert.equal(digestSource(join(dir,'prototype')),ready.prototype?.digest)
  assert.ok(!existsSync(dirname(first.cwd)))
})

test('a round one that leaves no source file is not sealed or integrated',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001'})
  const dir=gamePath(f.games,g.gameId)
  f.queue([{thread:A,write:{'node_modules/x/index.js':'cache only'}}])
  await assert.rejects(runTurns(dir,g,signal,()=>{},invoke,async()=>verified),/没有可封存的源文件/)
  assert.equal(f.calls().length,1)
  assert.equal(readGame(dir).status,'blocked')
  assert.ok(!existsSync(join(dir,'prototype')))
  assert.ok(!existsSync(join(dir,'work')))
})

test('a merged round one that never saw the review or lost loopit/ is not sealed',posix,async t=>{
  const f=fixture(t)
  for(const [id,step,reason] of [
    ['game_1217_0001',{blind:true,write:{'loopit/NOTES.md':'made'}},/首轮没有拿到测评视频画面/],
    ['game_1217_0002',{write:{'index.html':html('甲')},drop:['loopit']},/缺少 loopit\/，没有可验收的游戏/],
  ] as const){
    const g=create(f.games,review,actor,{id,merged:true})
    const dir=gamePath(f.games,id)
    f.queue([{thread:A,...step} as Step])
    await assert.rejects(runTurns(dir,g,signal,()=>{},invoke,async()=>verified),reason)
    assert.equal(readGame(dir).status,'blocked')
    assert.ok(!existsSync(join(dir,'prototype')) && !existsSync(join(dir,'work')))
  }
})

test('a first round that never received review frames stops before the seal, whatever it reports',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001'})
  const dir=gamePath(f.games,g.gameId)
  f.queue([{thread:A,write:{'index.html':html('甲')},blind:true,message:'原型已完成'}])
  await assert.rejects(runTurns(dir,g,signal,()=>{},invoke,async()=>verified),
    /测评无法观看：首轮没有拿到测评视频画面，会话没有调用观看工具/)
  assert.equal(f.calls().length,1)
  assert.equal(readGame(dir).status,'blocked')
  assert.equal(readFileSync(join(dir,'runs',g.run.runId,'review.jsonl'),'utf8'),'')
  assert.ok(!existsSync(join(dir,'prototype')))
  assert.ok(!existsSync(join(dir,'work')))
})
