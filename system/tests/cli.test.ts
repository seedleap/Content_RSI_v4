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
import { fakeHub, split } from './fake-hub.ts'
import { fakeReview, watchable } from './fake-review.ts'

const id='game_1217_0001'
const url='https://example.org/review'
const actor={model:'claude-stub',effort:'high'}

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
    const result=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),...args],{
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
  for (const verb of ['make','probe','download','resume','wait','check','status','play','publish','cover','recommend','login','revise','restore','queue','tidy','tag']) assert.match(usage,new RegExp('  '+verb+' '))
  assert.match(cli(1,'make',url,'--card',' ').stderr,/缺少实验草稿路径/)
  cli(1,'make',url,'--id',id,'--notify')
  cli(1,'make',url,'--id','../escape')
  cli(1,'restore','..')
  cli(1,'restore',id,'1','2')
  cli(1,'make',url,'--local-only','false')
  cli(1,'make',url,'--iap','false')
  cli(1,'make',url,'--merged','false')
  cli(1,'make',url,'--no-tag','false')
  cli(1,'resume',id,'--no-tag')
  // 队列按两轮的用时决定款数，暂不收一步到位的作品。
  assert.match(cli(1,'queue','add',url,'--merged').stderr,/--merged/)
  cli(1,'make',url,'--queue','x')
  cli(1,'queue')
  cli(1,'queue','start')
  cli(1,'tidy','..')
  cli(1,'publish',id,'--target','prod')
  assert.match(cli(1,'make',url,'--id',id,'--local-only','--staging-only').stderr,/--local-only 与 --staging-only 只能选一个/)
  assert.match(cli(1,'make',url,'--id',id,'--card','card.json','--staging-only').stderr,/--card 与 --staging-only 不能同用/)
  assert.match(cli(1,'publish',id,'--staging-only','--prod').stderr,/--staging-only 与 --prod 只能选一个/)
  // 转正式号只有 publish 一个入口。
  for (const verb of ['make','resume','check','status']) cli(1,verb,verb==='make' ? url : id,'--prod')
  cli(1,'queue','add',url,'--prod')
  cli(1,'resume',id,'--staging-only','--staging-only')
  cli(1,'blind',id)
  cli(1,'resume',id,'--local-only')
  cli(1,'resume',id,'--detach','--local-only')
  cli(1,'make',url,'--id',id,'--detach','extra')
  assert.match(cli(1,'make',url,'--id',id,'--blind','--no-blind').stderr,/--blind 与 --no-blind 只能选一个/)
  cli(1,'make',url,'--id',id,'--blind=false')
  assert.match(cli(1,'make',url,'--id',id,'--iap','--no-iap').stderr,/--iap 与 --no-iap 只能选一个/)
  assert.match(cli(1,'queue','add',url,'--iap','--no-iap').stderr,/--iap 与 --no-iap 只能选一个/)
  // The blind and shop choices belong to make. A resume keeps the recorded ones and cannot change them.
  for (const choice of ['--blind','--no-blind','--iap','--no-iap']) {
    cli(1,'resume',id,choice)
    cli(1,'resume',id,'--detach',choice)
    cli(1,'check',id,choice)
  }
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
  for (const verb of ['make','probe','download','resume','wait','check','status','play','publish','login','restore','tag'])
    assert.ok(commands.some(s=>s.split(' ')[5]===verb),verb)
  for (const s of commands) assert.match(usage,new RegExp('  '+s.split(' ')[5]+' '),s)
  const options=spans.filter(s=>!s.startsWith('python3 ')).flatMap(s=>s.match(/--[a-z][a-z-]*/g)??[])
  assert.ok(options.includes('--local-only') && options.includes('--card') && options.includes('--no-iap'))
  // Dispatch runs in the background and the skill waits milestone by milestone.
  for (const option of ['--detach','--after','--timeout','--blind','--no-blind','--merged','--no-tag']) assert.ok(options.includes(option),option)
  assert.ok(commands.some(s=>/^npm run -s v4 -- make .* --detach$/.test(s)) && commands.some(s=>/^npm run -s v4 -- resume <编号> --detach$/.test(s)))
  assert.ok(commands.includes('npm run -s v4 -- wait <编号> --after <序号>'))
  for (const option of options) assert.ok(usage.includes(option),option)
  const preflight=spans.find(s=>s.startsWith('python3 system/feedback.py plan --first --card '))
  assert.ok(preflight && text('system/feedback.py').includes("'--first'"))
  // Fields the report relies on are the ones status prints.
  const cli_=text('system/cli.ts')
  for (const field of ['publication','releases','acceptance','play','resume','problem','blind','seq','milestones','running','result','background','tag'])
    assert.ok(skill.includes('`'+field) && cli_.includes(field),field)
})

test('make rejects invalid inputs and ambiguous links before starting a game',t=>{
  const {home,games,cli}=sandbox(t)
  const file=join(home,'review.txt')
  writeFileSync(file,url)
  cli(1,'make',file)
  cli(1,'make',url,url)
  cli(1,'make',url+'\n'+url+'/2')
  cli(1,'make',url+','+url+'/2')
  const invalid=cli(1,'make',url+'?token=do-not-print')
  assert.doesNotMatch(invalid.stdout+invalid.stderr,/do-not-print/)
  assert.deepEqual(readdirSync(games),[])
})

test('probe and download take exactly one public HTTPS link', {skip:process.platform==='win32'},t=>{
  const {home,games,cli,review}=sandbox(t)
  const clip=join(home,'review.mp4')
  writeFileSync(clip,'clip')
  for(const link of ['http://example.org/review',clip,'https://localhost/review',url+'?token=do-not-print',url+' '+url+'/2']){
    for(const verb of ['probe','download']){
      const {stderr}=cli(1,verb,link)
      assert.match(stderr,/需要一条无凭据的公开 HTTPS 测评链接|不能包含凭据|有 2 条不同的链接/)
      assert.doesNotMatch(stderr,/do-not-print/)
    }
  }
  assert.match(cli(1,'download',url,url).stderr,/只接受一条/)
  cli(1,'download')
  assert.match(cli(1,'probe',url,url).stderr,/只接受一条/)
  assert.match(cli(1,'probe',url,'--detach').stderr,/只接受一条/)
  cli(1,'probe')
  assert.equal(review.probes(),0)
  assert.deepEqual(readdirSync(games),[])
})

test('make stops before any model call or new game when the official room check is missing', {skip:process.platform==='win32'},t=>{
  const {home,games,cli,env}=sandbox(t)
  fakeHub(home,"fs.writeFileSync(home+'/called','yes')")
  delete env.CONTENT_RSI_V4_ROOM_CHECK
  assert.match(cli(1,'make',url,'--local-only').stderr,/check-room\.mjs/)
  env.CONTENT_RSI_V4_ROOM_CHECK='relative/check-room.mjs'
  cli(1,'make',url)
  assert.deepEqual(readdirSync(games),[])
  assert.ok(!existsSync(join(home,'called')))
})

test('make falls back to a downloaded copy of a review it cannot watch, from pasted share text', {skip:process.platform==='win32'},t=>{
  const {home,games,cli,review}=sandbox(t)
  fakeHub(home,"fs.writeFileSync(home+'/called','yes');process.exit(3)")
  const saved=join(home,'Site-1.mp4'), answer=(a:object)=>writeFileSync(join(home,'probe.json'),JSON.stringify(a))
  writeFileSync(saved,'clip')
  // A browser that did not start is the machine's problem, and a download would need it too.
  answer({error:'工坊浏览器的资料目录正被另一个 Chrome 使用（可能是登录窗口），请关闭后重试',download:{file:saved}})
  assert.match(cli(1,'make',url,'--local-only').stderr,/资料目录正被另一个 Chrome 使用/)
  assert.equal(review.downloads(),0)
  assert.deepEqual(readdirSync(games),[])
  answer({error:'视频去哪了呢？',download:{file:saved,title:'下载的测评',duration:12}})
  const {stderr}=cli(1,'make','看看这个小游戏 '+url+' 复制打开','--id',id,'--local-only')
  assert.match(stderr,/测评无法观看：视频去哪了呢？。改为下载/)
  assert.match(stderr,/已改用下载的视频：《下载的测评》，全长 0:12/)
  const g=JSON.parse(readFileSync(join(games,id,'game.json'),'utf8'))
  assert.deepEqual([g.video,g.url],['reference.mp4',''])
  assert.equal(readFileSync(join(games,id,'reference.mp4'),'utf8'),'clip')
  assert.ok(existsSync(join(home,'called')))
})

// The review is watched in the workshop's own browser. When a short look cannot play it,
// nothing is created and no model is called, and an unfinished round one is not resumed.
test('make and a first-round resume stop before any model call when the review cannot be watched', {skip:process.platform==='win32'},t=>{
  const {home,games,game,cli,review}=sandbox(t)
  fakeHub(home,"fs.writeFileSync(home+'/called','yes')")
  writeFileSync(join(home,'probe.json'),JSON.stringify({error:'测评页面没有出现可播放的视频：视频去哪了呢？'}))
  assert.match(cli(1,'make',url,'--local-only').stderr,/测评无法观看：测评页面没有出现可播放的视频：视频去哪了呢？；下载也没成功：没有找到 yt-dlp/)
  assert.deepEqual(readdirSync(games),[])
  assert.equal(review.downloads(),1)
  // An unfinished round one needs the review again. Its record is left as it was.
  const g=create(games,url,actor,{id,localOnly:true})
  // The draft lives under the CLI's own home, as make would have left it.
  process.env.CONTENT_RSI_V4_DRAFTS_DIR=join(home,'.v4-drafts')
  try { openDraft(game,g) } finally { delete process.env.CONTENT_RSI_V4_DRAFTS_DIR }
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
  const child=spawn(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),'make',url,'--local-only'],{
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
  fakeHub(home,`
fs.appendFileSync(home+'/calls',JSON.stringify(prompt)+'\\n')
const id=crypto.randomUUID()
started(id)
finished(id,'无法观看测评')
`)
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

test('make takes two rounds unless --merged, and resume keeps the recorded choice',t=>{
  const {home,games,cli}=sandbox(t)
  const calls=join(home,'calls.log')
  fakeHub(home,`
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({verb:args[0],prompt,base:fs.existsSync('loopit/INTEGRATION.md')})+'\\n')
started(session??'11111111-1111-1111-1111-111111111111')
console.error(JSON.stringify({error:'fixture stopped'}))
process.exitCode=1
`)
  const turns=()=>readFileSync(calls,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const request=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8').trim().replace('{{review_url}}',url)
  const plain=JSON.parse(cli(1,'make',url,'--local-only','--no-tag').stdout)
  const merged=JSON.parse(cli(1,'make',url,'--local-only','--merged').stdout)
  assert.notEqual(plain.gameId,merged.gameId)
  for(const made of [plain,merged])assert.match(made.resume,/resume /)
  assert.match(JSON.parse(cli(1,'resume',merged.gameId).stdout).problem,/fixture stopped/)
  cli(1,'resume',merged.gameId,'--merged')
  assert.deepEqual(turns().map(c=>[c.verb,c.base]),[['run',false],['run',true],['reply',true]])
  const [a,b,c]=turns().map(call=>split(call.prompt).request.trim())
  // The shop is on by default. Two rounds hear of it at the integration, one step in its only prompt.
  assert.equal(a,request('create'))
  assert.ok(b.startsWith(request('merged')+'\n\n本作开启内购。'))
  assert.ok(c!==b && c.endsWith('\n\n'+b))
  const status=(id:string)=>JSON.parse(cli(0,'status',id).stdout)
  assert.deepEqual([status(plain.gameId).merged,status(merged.gameId).merged],[undefined,true])
  assert.deepEqual([status(plain.gameId).tag,status(merged.gameId).tag],[{status:'off'},undefined])
  assert.equal(readdirSync(games).length,2)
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
  assert.deepEqual(lean.unverified,['云存档读写与重进','本作断网恢复','真机与线上弱网','未登录分享页'])
  writeJSON(file,{...g,status:'ready',current,run:{...g.run,phase:'done'},
    evidence:{core:'verified',action:'tap',steps:1,share:'verified',digest:current.digest}})
  // An older foundation passes locally, but the live gateway still refuses its guests.
  assert.ok(query().acceptance.unverified.includes('未登录玩家在线上进房（旧底座会停在连接中）'))
  mkdirSync(join(game,'current/src'),{recursive:true})
  writeFileSync(join(game,'current/src/guestRoom.ts'),'')
  const shared=query().acceptance
  assert.equal(shared.tool.at(-1),'未登录分享页的启动、同房、互见和操作')
  assert.ok(!shared.unverified.includes('未登录分享页'))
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
  fakeHub(home,`
fs.appendFileSync(home+'/calls',JSON.stringify({args,cwd,prompt})+'\\n')
started('${thread}')
look(6)
if (fs.readFileSync(home+'/mode','utf8')==='drop') process.exitCode = 3
else finished('${thread}','done')
`)
  const recorded=()=>readFileSync(calls,'utf8').trim().split('\n').map(s=>JSON.parse(s))
  writeFileSync(mode,'drop')
  const dropped=JSON.parse(cli(1,'make',url,'--local-only','--id',id).stdout)
  assert.equal(dropped.status,'blocked')
  assert.equal(dropped.localOnly,true)
  assert.equal(dropped.resume,'npm run -s v4 -- resume '+id)
  assert.match(dropped.problem,/Claude 回合未完成 .*退出 3/)
  writeFileSync(mode,'done')
  const resumed=JSON.parse(cli(1,'resume',id).stdout)
  const [first,second]=recorded()
  assert.equal(first.args[0],'run')
  assert.deepEqual(second.args.slice(0,3),['reply','--session',thread])
  assert.equal(second.cwd,first.cwd)
  const [asked,again]=[first,second].map(call=>split(call.prompt).request)
  assert.ok(again!==asked && again.endsWith('\n\n'+asked))
  assert.equal(asked,readFileSync(join(repo,'method/prompts/create.md'),'utf8').replace('{{review_url}}',url))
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
  // A shop is part of every new game unless --no-iap says otherwise. The choice survives the resume above.
  assert.equal(status.iap,true)
  writeFileSync(mode,'drop')
  const other='game_1217_0002'
  assert.equal(JSON.parse(cli(1,'make',url,'--iap','--id',other).stdout).localOnly,false)
  assert.equal(JSON.parse(cli(0,'status',other).stdout).iap,true)
  const plain='game_1217_0003'
  cli(1,'make',url,'--no-iap','--local-only','--id',plain)
  assert.equal(JSON.parse(cli(0,'status',plain).stdout).iap,undefined)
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
  // A game the queue dispatched stops at the sign-off. The queue decides when it is published.
  writeJSON(file,{...ready,localOnly:false,evidence,queue:'0001'})
  const queued=cli(0,'resume',id)
  assert.equal(JSON.parse(queued.stdout).publication,'local-only')
  assert.match(queued.stderr,/由批量队列安排发布/)
  assert.ok(!existsSync(join(game,'releases')))
  writeJSON(file,{...ready,localOnly:false,evidence})
  const before=readFileSync(file)
  // The release path checks the sealed build before any account or platform is touched.
  const published=JSON.parse(cli(1,'resume',id).stdout)
  assert.equal(published.publication,'incomplete')
  assert.match(published.problem,/存档与验收记录不符/)
  assert.ok(!existsSync(join(game,'releases')))
  assert.deepEqual(readFileSync(file),before)
})

// Unfinished games of the retired Codex writer stay on disk. Nothing continues them.
test('resume and check refuse a game recorded for the retired Codex writer before any session', {skip:process.platform==='win32'},t=>{
  const {home,games,game,cli,review}=sandbox(t)
  fakeHub(home,"fs.writeFileSync(home+'/called','yes')")
  const g=create(games,url,{model:'gpt-6.3-astra',effort:'max'},{id,localOnly:true})
  bind(g,'11111111-2222-3333-4444-555555555555')
  g.status='interrupted'
  logState(game,g,'interrupted')
  const file=join(game,'game.json'), before=readFileSync(file)
  const status=JSON.parse(cli(0,'status',id).stdout)
  assert.equal(status.status,'interrupted')
  assert.equal(status.resume,undefined)
  assert.match(JSON.parse(cli(1,'resume',id).stdout).problem,/旧 Codex 会话制作，已不支持续作和复验/)
  // Past integration, check gives the same reason.
  writeJSON(file,{...g,status:'blocked',prototype:{digest:'a'.repeat(64)},run:{...g.run,phase:'integrate'}})
  mkdirSync(join(game,'work','loopit'),{recursive:true})
  mkdirSync(join(game,'runs',g.run.runId),{recursive:true})
  writeFileSync(join(game,'runs',g.run.runId,'integrate.md'),'ok')
  const integrated=readFileSync(file)
  assert.match(JSON.parse(cli(1,'check',id).stdout).problem,/旧 Codex 会话制作，已不支持续作和复验/)
  assert.deepEqual(readFileSync(file),integrated)
  assert.notDeepEqual(integrated,before)
  assert.ok(!existsSync(join(home,'called')))
  assert.equal(review.probes(),0)
})
