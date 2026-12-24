import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { repo, writeJSON } from '../workshop/files.ts'
import { bind, create, reviewLink } from '../workshop/game.ts'
import { logState } from '../workshop/ledger.ts'
import { openDraft } from '../workshop/workspace.ts'
import { reviewSocket } from '../review/client.ts'
import { fakeReview, watchable } from './fake-review.ts'

const id='game_1217_0001'
const url='https://example.org/review'
const actor={model:'stub',effort:'high'}

function sandbox(t:TestContext) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'v4-cli-')))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const games=join(home,'games'), game=join(games,id), room=join(home,'check-room.mjs')
  mkdirSync(games)
  writeFileSync(room,"console.log('TWO-PLAYER CHECK PASSED')")
  // The workshop browser is a stand-in that answers make's probe. The fake sessions only pass the profile on.
  const profile=join(home,'review-profile')
  const review=fakeReview(profile,join(home,'probe.json'))
  t.after(()=>review.stop())
  const env:Record<string,string>={HOME:home,PATH:home,TMPDIR:home,CONTENT_RSI_V4_GAMES_DIR:games,CONTENT_RSI_V4_ROOM_CHECK:room,
    CONTENT_RSI_V4_REVIEW_PROFILE:profile}
  // Only the fixture executable is on PATH. No external model or platform can run.
  function cli(exit:number, ...args:string[]) {
    const result=spawnSync(process.execPath,['--experimental-strip-types','--import',new URL('./fixtures/legacy-codex.ts',import.meta.url).href,join(repo,'system/cli.ts'),...args],{
      cwd:home,encoding:'utf8',timeout:20000,env,
    })
    assert.ifError(result.error)
    assert.equal(result.status,exit,result.stderr+' '+result.stdout)
    return result
  }
  return {home,games,game,cli,env,review}
}

test('the CLI exposes its operations and rejects unsupported options before creation',t=>{
  const {cli,game}=sandbox(t)
  const usage=cli(0,'--help').stdout
  for (const verb of ['make','resume','wait','check','status','play','publish','cover','recommend','login','revise','blind']) assert.match(usage,new RegExp('  '+verb+' '))
  assert.match(cli(1,'make',url,'--card',' ').stderr,/缺少实验草稿路径/)
  cli(1,'make',url,'--id',id,'--notify')
  cli(1,'make',url,'--id','../escape')
  cli(1,'make',url,'--local-only','false')
  cli(1,'publish',id,'--target','prod')
  cli(1,'resume',id,'--local-only')
  cli(1,'resume',id,'--detach','--local-only')
  cli(1,'make',url,'--id',id,'--detach','extra')
  cli(1,'wait',id)
  cli(1,'wait','..')
  cli(1,'wait','--after','1')
  cli(1,'resume','..')
  cli(1,'check',id,'--publish')
  cli(1,'status','..')
  cli(1,'cover',id,'--redraw')
  cli(1,'cover','..','--redraw')
  cli(1,'blind',id,'--publish')
  cli(1,'blind',id,'--status')
  cli(1,'blind','..')
  assert.ok(!existsSync(game))
})

test('the make-game skill routes dispatch through real commands and keeps AGENTS.md short',t=>{
  const {cli}=sandbox(t)
  const usage=cli(0,'--help').stdout
  const text=(path:string)=>readFileSync(join(repo,path),'utf8').replaceAll('\r\n','\n')
  const dir='.agents/skills/loopit-make-game'
  const skill=text(dir+'/SKILL.md'), agents=text('AGENTS.md')
  assert.match(skill,/^---\nname: loopit-make-game\ndescription: \S[^\n]*\n---\n/)
  assert.match(text(dir+'/agents/openai.yaml'),/\$loopit-make-game/)
  assert.ok(agents.includes(dir+'/SKILL.md'))
  assert.ok(!agents.includes('npm run -s v4'),'AGENTS.md 只指向 Skill，不重复命令')
  // Every dispatched command and option must still exist, so the skill cannot drift from the CLI.
  const spans=[...skill.matchAll(/`([^`\n]+)`/g)].map(m=>m[1])
  const commands=spans.filter(s=>s.startsWith('npm run -s v4 -- '))
  for (const verb of ['make','resume','wait','check','status','play','publish','login'])
    assert.ok(commands.some(s=>s.split(' ')[5]===verb),verb)
  for (const s of commands) assert.match(usage,new RegExp('  '+s.split(' ')[5]+' '),s)
  const options=spans.filter(s=>!s.startsWith('python3 ')).flatMap(s=>s.match(/--[a-z][a-z-]*/g)??[])
  assert.ok(options.includes('--local-only') && options.includes('--card'))
  // Dispatch runs in the background and the skill waits milestone by milestone.
  for (const option of ['--detach','--after','--timeout']) assert.ok(options.includes(option),option)
  assert.ok(commands.some(s=>/^npm run -s v4 -- make .* --detach$/.test(s)) && commands.some(s=>/^npm run -s v4 -- resume <编号> --detach$/.test(s)))
  assert.ok(commands.includes('npm run -s v4 -- wait <编号> --after <序号>'))
  for (const option of options) assert.ok(usage.includes(option),option)
  const preflight=spans.find(s=>s.startsWith('python3 system/feedback.py plan --first --card '))
  assert.ok(preflight && text('system/feedback.py').includes("'--first'"))
  // Fields the report relies on are the ones status prints.
  const cli_=text('system/cli.ts')
  for (const field of ['publication','releases','acceptance','play','resume','problem','blind','seq','milestones','running','result','background'])
    assert.ok(skill.includes('`'+field) && cli_.includes(field),field)
  // Blind play of a signed game is routed by the iteration skill, through the real command.
  const iteration=text('.agents/skills/loopit-content-iteration/SKILL.md')
  const blind=[...iteration.matchAll(/`(npm run -s v4 -- blind [^`]+)`/g)].map(m=>m[1])
  assert.ok(blind.length && blind.every(s=>s.startsWith('npm run -s v4 -- blind "$GAME"')),'迭代 Skill 应给出 blind 命令')
  assert.match(usage,/  blind <编号> /)
  // The outer layer prepares the revision copy first. blind itself neither checks nor publishes.
  assert.match(iteration,/blind "\$GAME"`[^|\n]*revise[^|\n]*--plain/)
})

test('make rejects invalid inputs and ambiguous links before starting a game',t=>{
  const {home,games,cli}=sandbox(t)
  const file=join(home,'review.txt')
  writeFileSync(file,url)
  cli(1,'make',file)
  cli(1,'make',url,url)
  cli(1,'make',url+'\n'+url)
  cli(1,'make',url+','+url)
  const invalid=cli(1,'make',url+'?token=do-not-print')
  assert.doesNotMatch(invalid.stdout+invalid.stderr,/do-not-print/)
  assert.deepEqual(readdirSync(games),[])
})

test('make stops before any model call or new game when the official room check is missing', {skip:process.platform==='win32'},t=>{
  const {home,games,cli,env}=sandbox(t)
  writeFileSync(join(home,'codex'),`#!${process.execPath}
require('node:fs').writeFileSync(__dirname+'/called','yes')
`,{mode:0o700})
  delete env.CONTENT_RSI_V4_ROOM_CHECK
  assert.match(cli(1,'make',url,'--local-only').stderr,/check-room\.mjs/)
  env.CONTENT_RSI_V4_ROOM_CHECK='relative/check-room.mjs'
  cli(1,'make',url)
  assert.deepEqual(readdirSync(games),[])
  assert.ok(!existsSync(join(home,'called')))
})

// The review is watched in the workshop's own browser. When a short look cannot play it,
// nothing is created and no model is called, and an unfinished round one is not resumed.
test('make and a first-round resume stop before any model call when the review cannot be watched', {skip:process.platform==='win32'},t=>{
  const {home,games,game,cli,review}=sandbox(t)
  writeFileSync(join(home,'codex'),`#!${process.execPath}
require('node:fs').writeFileSync(__dirname+'/called','yes')
`,{mode:0o700})
  writeFileSync(join(home,'probe.json'),JSON.stringify({error:'测评页面没有出现可播放的视频：视频去哪了呢？'}))
  assert.match(cli(1,'make',url,'--local-only').stderr,/测评无法观看：测评页面没有出现可播放的视频：视频去哪了呢？/)
  assert.deepEqual(readdirSync(games),[])
  // An unfinished round one needs the review again. Its record is left as it was.
  const g=create(games,url,actor,{id,localOnly:true})
  // The draft lives under the CLI's temporary directory, as make would have left it.
  const temp=process.env.TMPDIR
  process.env.TMPDIR=home
  try { openDraft(game,g) } finally { if (temp===undefined) delete process.env.TMPDIR; else process.env.TMPDIR=temp }
  bind(g,'11111111-2222-3333-4444-555555555555')
  g.status='interrupted'
  logState(game,g,'interrupted')
  const before=readFileSync(join(game,'game.json'))
  const stopped=JSON.parse(cli(1,'resume',id).stdout)
  assert.match(stopped.problem,/测评无法观看：测评页面没有出现可播放的视频/)
  assert.equal(stopped.resume,'npm run -s v4 -- resume '+id)
  assert.deepEqual(readFileSync(join(game,'game.json')),before)
  assert.ok(!existsSync(join(home,'called')))
  assert.equal(review.probes(),2)
})

test('Ctrl+C during a successful but slow probe leaves no game or draft', {skip:process.platform==='win32'}, async t=>{
  const {home,games,env,review}=sandbox(t)
  writeFileSync(join(home,'probe.json'),JSON.stringify({...watchable,delay:5000}))
  const child=spawn(process.execPath,['--experimental-strip-types','--import',new URL('./fixtures/legacy-codex.ts',import.meta.url).href,join(repo,'system/cli.ts'),'make',url,'--local-only'],{
    cwd:home,env,stdio:'ignore',timeout:10000,killSignal:'SIGKILL',
  })
  t.after(()=>{if(child.exitCode===null && !child.signalCode)child.kill('SIGKILL')})
  const done=once(child,'exit')
  for(let i=0;i<250 && !review.probes();i++)await sleep(20)
  assert.equal(review.probes(),1)
  child.kill('SIGINT')
  const [code]=await done
  assert.equal(code,130)
  assert.deepEqual(readdirSync(games),[])
})

// Without the stand-in, make starts the real broker, which cannot find Chrome.
test('make reports a missing Chrome before creating anything', {skip:process.platform==='win32'},t=>{
  const {home,games,cli,env}=sandbox(t)
  const profile=join(home,'other-profile')
  t.after(()=>rmSync(dirname(reviewSocket(profile)),{recursive:true,force:true}))
  Object.assign(env,{CONTENT_RSI_V4_REVIEW_PROFILE:profile,CONTENT_RSI_V4_REVIEW_CHROME:join(home,'no-chrome'),CONTENT_RSI_V4_REVIEW_LINGER_MS:'0'})
  assert.match(cli(1,'make',url,'--local-only').stderr,/测评无法观看：未找到 Google Chrome.*CONTENT_RSI_V4_REVIEW_CHROME/)
  assert.deepEqual(readdirSync(games),[])
})

test('reusing a review starts a fresh game and preserves the previous one', {skip:process.platform==='win32'},t=>{
  const {home,games,cli,review}=sandbox(t)
  const calls=join(home,'calls')
  writeFileSync(join(home,'codex'),`#!${process.execPath}
const fs = require('node:fs')
if(process.argv[2]==='app-server')process.exit(0)
fs.appendFileSync(__dirname+'/calls',JSON.stringify(fs.readFileSync(0,'utf8'))+'\\n')
console.log(JSON.stringify({type:'thread.started',thread_id:require('node:crypto').randomUUID()}))
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'无法观看测评'}}))
console.log(JSON.stringify({type:'turn.completed'}))
`,{mode:0o700})
  const bv='https://www.bilibili.com/video/BV1234567890/'
  assert.equal(reviewLink(bv+'?p=1&share=example'),reviewLink(bv))
  assert.notEqual(reviewLink(bv+'?p=2'),reviewLink(bv))
  assert.throws(()=>reviewLink(bv+'?token=private'),/凭据/)
  // A guest look still works. make only says the workshop browser is not logged in to Bilibili.
  writeFileSync(join(home,'probe.json'),JSON.stringify({title:'B 站测评',duration:754,frames:4,subtitles:['中文（自动生成）'],login:false}))
  const look=cli(1,'make',bv+'?share=one&p=2','--local-only')
  assert.match(look.stderr,/测评可观看：《B 站测评》，全长 12:34，抽查画面 4 张，字幕 中文（自动生成）/)
  assert.match(look.stderr,/B 站未登录.*npm run -s v4 -- login/)
  const make=()=>JSON.parse(cli(1,'make',bv+'?share=one&p=2','--local-only').stdout)
  const first=JSON.parse(look.stdout)
  const original=join(games,first.gameId,'game.json')
  const before=readFileSync(original)
  const second=make()
  assert.equal(first.status,'blocked')
  assert.equal(second.status,'blocked')
  // The fake session never received a frame, so the review counts as unwatchable.
  assert.match(first.problem,/测评无法观看：首轮没有拿到测评视频画面/)
  assert.notEqual(first.gameId,second.gameId)
  assert.ok(!('line' in first))
  assert.ok(!existsSync(join(games,first.gameId,'releases')))
  assert.match(cli(1,'make',bv,'--id',first.gameId,'--local-only').stderr,/编号已存在/)
  assert.deepEqual(readFileSync(original),before)
  const prompts=readFileSync(calls,'utf8').trim().split('\n')
  assert.equal(prompts.length,2)
  assert.equal(review.probes(),3,'每次 make 都先试看')
  assert.ok(prompts.every(prompt=>prompt.includes(bv+'?p=2')))
})

test('status is read-only and distinguishes local acceptance, partial and confirmed publication',t=>{
  const {games,game,cli}=sandbox(t)
  const g=create(games,url,actor,{id})
  const current={runId:g.run.runId,methodId:g.run.methodId,digest:'a'.repeat(64)}
  const file=join(game,'game.json')
  const query=()=>JSON.parse(cli(0,'status',id).stdout)
  // The current acceptance: build, room check, two clients in one room and the first core action.
  writeJSON(file,{...g,status:'ready',current,run:{...g.run,phase:'done'},
    evidence:{core:'verified',action:'tap',steps:1,digest:current.digest}})
  const lean=query().acceptance
  assert.deepEqual(lean.tool,['底座固定文件与原版一致','构建与房间测试','官方房间检查','双端独立进入同一房间','首个核心操作'])
  assert.deepEqual(lean.unverified,['云存档读写与重进','本作断网恢复','真机与线上弱网'])
  // Records signed before it carry the retired touch result and list what was checked then.
  const evidence={core:'unverified',problem:'首个核心操作回放未通过',touch:'single',digest:current.digest}
  writeJSON(file,{...g,status:'ready',current,evidence,run:{...g.run,phase:'done'}})
  const before=readFileSync(file)
  const local=query()
  assert.equal(local.publication,'local-only')
  assert.deepEqual(local.acceptance.evidence,{core:'unverified',problem:'首个核心操作回放未通过',touch:'single'})
  assert.ok(local.acceptance.tool.includes('官方房间检查'))
  assert.ok(local.acceptance.tool.includes('五语首屏无桌面引导'))
  assert.ok(local.acceptance.tool.includes('断线练习与回座'))
  assert.ok(!local.acceptance.tool.includes('双端独立进入同一房间'))
  assert.ok(local.acceptance.self.includes('单指玩法声明'))
  assert.ok(!local.acceptance.tool.includes('首个核心操作'))
  assert.equal(local.acceptance.unverified[0],'首个核心操作')
  assert.equal(JSON.parse(cli(0,'check',id).stdout).acceptance.evidence.core,'unverified')
  const receipts=join(game,'releases')
  mkdirSync(receipts)
  const record=(target:string,digest=current.digest)=>writeJSON(join(receipts,target+'.json'),{
    ...current,gameId:id,target,digest,projectId:target+'-project',taskId:target+'-task',profile:target,
    coverDigest:'f'.repeat(64),releaseId:'release-'+target,status:'live',step:'release-status',checkedAt:new Date().toISOString(),
  })
  record('staging')
  assert.equal(query().publication,'incomplete')
  record('prod','b'.repeat(64))
  assert.equal(query().publication,'incomplete')
  record('prod')
  const confirmed=query()
  assert.equal(confirmed.publication,'live')
  assert.match(confirmed.releases.prod.url,/\/prod-project$/)
  const prod=join(receipts,'prod.json')
  writeJSON(prod,{...JSON.parse(readFileSync(prod,'utf8')),profile:'staging'})
  assert.equal(JSON.parse(cli(1,'status',id).stdout).publication,'incomplete')
  writeFileSync(prod,'{"unfinished":')
  assert.equal(JSON.parse(cli(1,'status',id).stdout).publication,'incomplete')
  assert.deepEqual(readFileSync(file),before)
  assert.ok(!existsSync(join(game,'.writer')))
})

test('publishing never takes the lock of a live writer or accepts an unfinished draft',t=>{
  const {games,game,cli}=sandbox(t)
  create(games,url,actor,{id})
  const file=join(game,'game.json'), before=readFileSync(file)
  assert.match(JSON.parse(cli(1,'check',id).stdout).problem,/只有接入回合已完成/)
  assert.deepEqual(readFileSync(file),before)
  assert.ok(!existsSync(join(game,'runs')))
  const lock=join(game,'.writer')
  writeJSON(lock,{pid:process.pid,token:'busy'})
  cli(1,'publish',id)
  assert.match(cli(1,'resume',id).stderr,/原操作仍在运行/)
  assert.equal(JSON.parse(readFileSync(lock,'utf8')).token,'busy')
  rmSync(lock)
  const output=cli(1,'publish',id)
  assert.equal(JSON.parse(output.stdout).publication,'incomplete')
  assert.ok(!existsSync(join(game,'releases')))
  assert.ok(!existsSync(lock))
})

test('resume continues a dropped turn in the original session and never repeats a settled stage', {skip:process.platform==='win32'},t=>{
  const {home,games,game,cli}=sandbox(t)
  const thread='11111111-2222-3333-4444-555555555555'
  const calls=join(home,'calls'), mode=join(home,'mode')
  writeFileSync(join(home,'codex'),`#!${process.execPath}
const fs = require('node:fs')
if(process.argv[2]==='app-server')process.exit(0)
fs.appendFileSync(__dirname+'/calls',JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),prompt:fs.readFileSync(0,'utf8')})+'\\n')
console.log(JSON.stringify({type:'thread.started',thread_id:'${thread}'}))
// Stands in for the viewer: frames of the review went back to this turn.
const viewer=(process.argv.find(a=>a.startsWith('mcp_servers.content_rsi_review.env='))||'').match(/CONTENT_RSI_V4_REVIEW_RECORD=("[^"]*")/)
if (viewer) fs.appendFileSync(JSON.parse(viewer[1]),JSON.stringify({tool:'review_watch',frames:6,from:0,to:60,duration:60})+'\\n')
if (fs.readFileSync(__dirname+'/mode','utf8')==='drop') process.exitCode = 3
else {
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}))
  console.log(JSON.stringify({type:'turn.completed'}))
}
`,{mode:0o700})
  const recorded=()=>readFileSync(calls,'utf8').trim().split('\n').map(s=>JSON.parse(s))
  writeFileSync(mode,'drop')
  const dropped=JSON.parse(cli(1,'make',url,'--local-only','--id',id).stdout)
  assert.equal(dropped.status,'blocked')
  assert.equal(dropped.localOnly,true)
  assert.equal(dropped.resume,'npm run -s v4 -- resume '+id)
  assert.match(dropped.problem,/codex 退出 3/)
  writeFileSync(mode,'done')
  const resumed=JSON.parse(cli(1,'resume',id).stdout)
  const [first,second]=recorded()
  assert.ok(!first.args.includes('resume'))
  assert.deepEqual(second.args.slice(-3),['resume',thread,'-'])
  assert.equal(second.cwd,first.cwd)
  assert.ok(second.prompt!==first.prompt && second.prompt.endsWith('\n\n'+first.prompt))
  assert.equal(first.prompt,readFileSync(join(repo,'method/prompts/create.md'),'utf8').replace('{{review_url}}',url))
  // The fixture leaves no source file, so the seal reaches a verdict and stops here.
  assert.equal(resumed.status,'blocked')
  assert.match(resumed.problem,/没有可封存的源文件/)
  assert.equal(resumed.resume,undefined)
  const file=join(game,'game.json'), before=readFileSync(file)
  assert.match(JSON.parse(cli(1,'resume',id).stdout).problem,/不再续作/)
  assert.equal(recorded().length,2)
  assert.deepEqual(readFileSync(file),before)
  const status=JSON.parse(cli(0,'status',id).stdout)
  assert.equal(status.localOnly,true)
  assert.equal(status.resume,undefined)
  // Without --local-only the publishing mode is recorded for resume as well.
  writeFileSync(mode,'drop')
  const other='game_1217_0002'
  assert.equal(JSON.parse(cli(1,'make',url,'--id',other).stdout).localOnly,false)
  assert.equal(JSON.parse(readFileSync(join(games,other,'game.json'),'utf8')).localOnly,false)
})

test('resuming a finished build follows the recorded mode and never rebuilds it',t=>{
  const {games,game,cli}=sandbox(t)
  const g=create(games,url,actor,{id,localOnly:true})
  const current={runId:g.run.runId,methodId:g.run.methodId,digest:'a'.repeat(64)}
  const file=join(game,'game.json')
  const ready={...g,status:'ready',current,run:{...g.run,phase:'done'}}
  for (const localOnly of [true,undefined]) {
    // Records from before the mode was saved never publish on their own.
    writeJSON(file,{...ready,localOnly})
    const local=JSON.parse(cli(0,'resume',id).stdout)
    assert.equal(local.publication,'local-only')
    assert.equal(local.localOnly,true)
  }
  assert.ok(!existsSync(join(game,'releases')))
  for (const evidence of [undefined,{core:'unverified',problem:'找不到标记',digest:current.digest}]) {
    writeJSON(file,{...ready,localOnly:false,evidence})
    const before=readFileSync(file)
    const held=JSON.parse(cli(1,'resume',id).stdout)
    assert.equal(held.publication,'local-only')
    assert.match(held.problem,/首个核心操作.*未自动公开/)
    assert.ok(!existsSync(join(game,'releases')))
    assert.deepEqual(readFileSync(file),before)
  }
  const evidence={core:'verified',action:'tap',steps:1,digest:current.digest}
  writeJSON(file,{...ready,localOnly:false,evidence})
  const before=readFileSync(file)
  // The release path checks the sealed build before any account or platform is touched.
  const published=JSON.parse(cli(1,'resume',id).stdout)
  assert.equal(published.publication,'incomplete')
  assert.match(published.problem,/存档与验收记录不符/)
  assert.ok(!existsSync(join(game,'releases')))
  assert.deepEqual(readFileSync(file),before)
})
