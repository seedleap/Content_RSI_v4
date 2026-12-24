// Two-round information isolation through the real Codex argument builder and
// process launcher. A fake `codex` is the only executable on PATH. It records
// what each round can observe: arguments, environment, prompt and workspace.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { invoke, runTurns } from '../workshop/codex.ts'
import { digestSource, gamePath, repo } from '../workshop/files.ts'
import { create } from '../workshop/game.ts'
import { readGame } from '../workshop/ledger.ts'

const A='aa000000-0000-4000-8000-000000000001'
const B='bb000000-0000-4000-8000-000000000002'
const review='https://example.org/review/isolation'
const actor={model:'fixture-model',effort:'high'}
const title='尚未公开的标题'
const html=(n:string)=>'<button>'+n+'</button><script>document.querySelector("button").onclick=e=>e.target.innerText+="!"</script>'
const template=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8')
const foundation=/loopit|1214|底座|INTEGRATION|接入/i
const ledger=['game.json','method.json','runs.jsonl','runs','prototype','current','releases','.switch','.writer']
const posix={skip:process.platform==='win32' && 'The fake CLI requires a POSIX shebang'}
const signal=new AbortController().signal
const verified={core:'verified',action:'tap',steps:1} as const
// Values a production shell may hold. None of them may reach a writer.
const secrets={
  OPENAI_API_KEY:'sk-fixture-openai-0000000000', GH_TOKEN:'gh-fixture-token', NODE_OPTIONS:'--require=/nonexistent',
  LOOPIT_HOME:'/fixture/loopit-home', CONTENT_RSI_V4_LOOPIT_BIN:'/fixture/loopit',
  CONTENT_RSI_V4_STAGING_HOME:'/fixture/stage-account', CONTENT_RSI_V4_PROD_HOME:'/fixture/prod-account',
}

type Call={args:string[],cwd:string,prompt:string,env:Record<string,string>,tree:string[],parent:string[],
  prior:Record<string,boolean>,files:Record<string,string>}
type Step={thread?:string,write?:Record<string,string>,read?:string[],message?:string,blind?:boolean}

function fixture(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-phases-')))
  const bin=join(root,'bin'), home=join(root,'home'), games=join(root,'games'), temp=join(root,'tmp')
  for(const path of [bin,home,games,temp])mkdirSync(path)
  const log=join(root,'calls.jsonl'), plan=join(root,'plan.json')
  writeFileSync(join(bin,'codex'),`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path')
const log=${JSON.stringify(log)},planFile=${JSON.stringify(plan)}
if(process.argv[2]==='app-server')process.exit(0)
const plan=JSON.parse(fs.readFileSync(planFile,'utf8'))
const step=plan.shift()
fs.writeFileSync(planFile,JSON.stringify(plan))
if(!step){console.error('error: unexpected Codex call');process.exit(9)}
const args=process.argv.slice(2),cwd=process.cwd(),prompt=fs.readFileSync(0,'utf8')
const tree=[]
const walk=(dir,prefix)=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  if(e.isDirectory())walk(path.join(dir,e.name),prefix+e.name+'/');else tree.push(prefix+e.name)}}
walk(cwd,'')
const before=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').map(s=>JSON.parse(s)):[]
const prior=Object.fromEntries(before.map(c=>[c.cwd,fs.existsSync(c.cwd)]))
const files=Object.fromEntries((step.read||[]).map(f=>[f,fs.existsSync(f)?fs.readFileSync(f,'utf8'):null]))
fs.appendFileSync(log,JSON.stringify({args,cwd,prompt,env:process.env,tree:tree.sort(),
  parent:fs.readdirSync(path.dirname(cwd)).sort(),prior,files})+'\\n')
const at=args.indexOf('resume')
console.log(JSON.stringify({type:'thread.started',thread_id:at<0?step.thread:args[at+1]}))
// Stands in for the viewer: frames of the review went back to this turn.
const viewer=(args.find(a=>a.startsWith('mcp_servers.content_rsi_review.env='))||'').match(/CONTENT_RSI_V4_REVIEW_RECORD=("[^"]*")/)
if(viewer&&!step.blind)fs.appendFileSync(JSON.parse(viewer[1]),JSON.stringify({tool:'review_watch',frames:2,from:0,to:20,duration:60})+'\\n')
for(const [file,body] of Object.entries(step.write||{})){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,body)
}
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:step.message||'ok'}}))
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:3,output_tokens:2}}))
`,{mode:0o700})
  const original=process.env
  process.env={PATH:bin,HOME:home,CODEX_HOME:home,TMPDIR:temp,LANG:'zh_CN.UTF-8',
    CONTENT_RSI_V4_GAMES_DIR:games,...secrets}
  t.after(()=>{
    process.env=original
    rmSync(root,{recursive:true,force:true})
  })
  const calls=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s) as Call):[]
  const queue=(steps:Step[])=>writeFileSync(plan,JSON.stringify(steps))
  return {root,home,games,temp,calls,queue}
}
const option=(call:Call,key:string)=>{
  const value=call.args.find(a=>a.startsWith(key+'='))
  assert.ok(value,'缺少 Codex 选项 '+key)
  return value.slice(key.length+1)
}
const instructions=(call:Call)=>JSON.parse(option(call,'developer_instructions')) as string
const inside=(path:string,root:string)=>path===root || path.startsWith(root+sep)

// Every round gets the same clean CLI: no project docs, memories, Loopit MCP or
// release credentials, and only the whitelisted environment. Writers run without
// a sandbox or play instructions; the original sentence bounds what they read.
const boundary='请不要查看当前工作目录以外的文件。'
function common(call:Call,home:string,hidden:string[]) {
  assert.equal(call.args[call.args.indexOf('-C')+1],'.')
  assert.ok(!call.args.includes(call.cwd))
  assert.equal(call.args[call.args.indexOf('-m')+1],actor.model)
  assert.equal(call.args.at(-1),'-')
  for(const flag of ['mcp_servers.loopit.enabled=false','project_doc_max_bytes=0','model_reasoning_effort="high"'])
    assert.ok(call.args.includes(flag),flag)
  assert.equal(call.args[call.args.indexOf('--disable')+1],'memories')
  assert.equal(call.args[call.args.indexOf('--sandbox')+1],'danger-full-access')
  assert.ok(!call.args.some(arg=>arg.startsWith('sandbox_workspace_write.')))
  assert.ok(instructions(call).endsWith(boundary))
  for(const key of ['PLAYWRIGHT_HEADLESS_SHELL','npm_config_cache','npm_config_store_dir'])assert.ok(!(key in call.env),key)
  assert.equal(call.env.CODEX_HOME,home)
  for(const key of Object.keys(secrets))assert.ok(!(key in call.env),key+' 不应传给制作会话')
  assert.ok(!Object.keys(call.env).some(key=>/^CONTENT_RSI|^LOOPIT/i.test(key)))
  for(const value of Object.values(secrets))assert.ok(!JSON.stringify(call).includes(value))
  for(const text of [call.prompt,instructions(call)])
    for(const value of hidden)assert.ok(!text.includes(value),'制作会话不应看到 '+value)
}

test('round one sees only the review, round two only the prototype and foundation, both in one session',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001',title})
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
  for(const call of [first,second,repair])common(call,f.home,hidden)

  // Round one: a fresh session in an empty folder outside the repository and
  // the game library. It has the review link and nothing about the foundation.
  assert.ok(!first.args.includes('resume'))
  assert.deepEqual(first.tree,[])
  assert.deepEqual(first.parent,['work'])
  for(const root of [repo,f.games])assert.ok(!inside(first.cwd,root),'首轮工作区位于 '+root)
  for(const value of [g.gameId,g.run.runId,title])assert.ok(!first.cwd.includes(value))
  assert.equal(first.prompt,template('create').replace('{{review_url}}',review))
  assert.equal(first.prompt.split(review).length,2)
  for(const text of [first.prompt,instructions(first)])assert.doesNotMatch(text,foundation)
  assert.ok(!first.prompt.includes(template('integrate').trim().slice(0,24)))
  assert.match(instructions(first),/观看测评原视频.*看不到视频画面时停止/)
  const record=join(dir,'runs',g.run.runId,'review.jsonl')
  const viewer=(call:Call)=>option(call,'mcp_servers.content_rsi_review.env')
  assert.ok(viewer(first).includes('CONTENT_RSI_V4_REVIEW_URL='+JSON.stringify(review)))
  assert.ok(viewer(first).includes('CONTENT_RSI_V4_REVIEW_RECORD='+JSON.stringify(record)))

  // Round two: the same session continues on a copy of the sealed prototype
  // with the foundation installed. The prompt does not repeat the review link,
  // but the viewer can show it again. The draft is gone and the ledger is not
  // part of the workspace.
  assert.deepEqual(second.args.slice(-3),['resume',A,'-'])
  assert.notEqual(second.cwd,first.cwd)
  assert.deepEqual(second.prior,{[first.cwd]:false})
  assert.equal(second.files['index.html'],html('甲'))
  assert.ok(second.tree.includes('loopit/INTEGRATION.md'))
  assert.ok(!second.tree.some(file=>ledger.includes(file.split('/')[0])),'接入工作区含制作记录')
  assert.equal(second.prompt,template('integrate').trim())
  assert.doesNotMatch(second.prompt,/https?:\/\/example\.org\b/i)
  assert.match(instructions(second),/loopit\//)
  assert.match(instructions(second),/回看测评原视频/)
  assert.doesNotMatch(instructions(second),/看不到视频画面时停止/)
  for(const call of [second,repair]){
    assert.ok(viewer(call).includes('CONTENT_RSI_V4_REVIEW_URL='+JSON.stringify(review)))
    assert.ok(viewer(call).includes('CONTENT_RSI_V4_REVIEW_RECORD='+JSON.stringify(record)))
    assert.notEqual(viewer(call),viewer(first),'每个回合用新的观看窗口')
  }
  assert.equal(readFileSync(record,'utf8').trim().split('\n').length,3)

  // The repair stays in round two: same session, same copy, the check result only.
  assert.deepEqual(repair.args.slice(-3),['resume',A,'-'])
  assert.equal(repair.cwd,second.cwd)
  assert.equal(repair.files['loopit/NOTES.md'],'integrated')
  assert.match(repair.prompt,/needs fix: 缺少游戏专属的双端同步测试/)
  assert.doesNotMatch(repair.prompt,/https?:\/\/example\.org\b/i)
  assert.equal(instructions(repair),instructions(second))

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

test('a production recorded with the older multiplayer round gets its verbatim prompt on the prototype copy, and the foundation only arrives with integration',posix,async t=>{
  const f=fixture(t)
  const g=create(f.games,review,actor,{id:'game_1217_0001',multiplayer:true})
  const dir=gamePath(f.games,g.gameId)
  f.queue([
    {thread:A,write:{'index.html':html('甲')}},
    {write:{'index.html':html('联机'),'lan.mjs':'export {}'},read:['index.html']},
    {read:['index.html','lan.mjs']},
  ])
  const ready=await runTurns(dir,g,signal,()=>{},invoke,async()=>verified)
  const [first,joined,last]=f.calls()
  assert.equal(f.calls().length,3)
  for(const call of [first,joined,last])common(call,f.home,[g.gameId,g.run.runId,f.games])
  const wanted=template('multiplayer').trim()
  assert.equal(first.prompt,template('create').replace('{{review_url}}',review))
  assert.deepEqual(joined.args.slice(-3),['resume',A,'-'])
  assert.equal(joined.prompt,wanted)
  assert.deepEqual(joined.tree,['index.html'])
  assert.equal(joined.files['index.html'],html('甲'))
  for(const text of [joined.prompt,instructions(joined)])assert.doesNotMatch(text,foundation)
  // Integration keeps its own prompt and works on the multiplayer version in the same folder.
  assert.deepEqual(last.args.slice(-3),['resume',A,'-'])
  assert.equal(last.prompt,template('integrate').trim())
  assert.equal(last.cwd,joined.cwd)
  assert.deepEqual([last.files['index.html'],last.files['lan.mjs']],[html('联机'),'export {}'])
  assert.ok(last.tree.includes('loopit/INTEGRATION.md'))
  // The sealed prototype is still round one.
  assert.equal(readFileSync(join(dir,'prototype','index.html'),'utf8'),html('甲'))
  assert.equal(digestSource(join(dir,'prototype')),ready.prototype?.digest)
  assert.equal(ready.status,'ready')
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
  assert.ok(!create2.args.includes('resume'))
  assert.notEqual(create2.cwd,create1.cwd)
  assert.deepEqual(create2.tree,[])
  assert.deepEqual(create2.parent,['work'])
  assert.equal(create2.prior[create1.cwd],false)
  assert.equal(create2.prompt,create1.prompt)
  const {args,cwd,prompt,env,tree,parent}=create2
  for(const value of ['game_1217_0001',A,one])
    assert.ok(!JSON.stringify({args,cwd,prompt,env,tree,parent}).includes(value),'第二款首轮看到了 '+value)
  assert.deepEqual(integrate2.args.slice(-3),['resume',B,'-'])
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
