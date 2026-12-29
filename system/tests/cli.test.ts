import { strict as assert } from 'node:assert'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { repo, writeJSON } from '../workshop/files.ts'
import { bind, create, reviewLink } from '../workshop/game.ts'
import { logState } from '../workshop/ledger.ts'
import { openDraft } from '../workshop/workspace.ts'
import { reviewSocket } from '../review/client.ts'
import { fakeHub, split } from './fake-hub.ts'
import { fakeReview, watchable } from './fake-review.ts'
import { asked, putMaterial } from './material-kit.ts'

const id='game_1217_0001'
const url='https://example.org/review'
const actor={model:'claude-stub',effort:'high'}

function sandbox(t:TestContext) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'v4-cli-')))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const games=join(home,'games'), game=join(games,id), room=join(home,'check-room.mjs')
  mkdirSync(games)
  writeFileSync(room,"console.log('TWO-PLAYER CHECK PASSED')")
  // This link is already in the material library. For any other, a stand-in answers for the workshop browser.
  const materials=join(home,'materials')
  putMaterial(materials,url,{video:'clip'})
  const profile=join(home,'review-profile')
  const review=fakeReview(profile,join(home,'probe.json'))
  t.after(()=>review.stop())
  const env:Record<string,string>={HOME:home,PATH:home,TMPDIR:home,CONTENT_RSI_V4_GAMES_DIR:games,CONTENT_RSI_V4_ROOM_CHECK:room,
    CONTENT_RSI_V4_REVIEW_PROFILE:profile,CONTENT_RSI_V4_MATERIALS_DIR:materials}
  // Only the fixture executable is on PATH. No external model or platform can run.
  function cli(exit:number, ...args:string[]) {
    const result=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),...args],{
      cwd:home,encoding:'utf8',timeout:20000,env,
    })
    assert.ifError(result.error)
    assert.equal(result.status,exit,result.stderr+' '+result.stdout)
    return result
  }
  return {home,games,game,cli,env,review,materials}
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
  for (const option of ['--detach','--after','--timeout','--blind','--no-blind','--merged','--no-tag','--kind']) assert.ok(options.includes(option),option)
  assert.ok(commands.some(s=>/^npm run -s v4 -- make .* --detach$/.test(s)) && commands.some(s=>/^npm run -s v4 -- resume <编号> --detach$/.test(s)))
  assert.ok(commands.includes('npm run -s v4 -- wait <编号> --after <序号>'))
  for (const option of options) assert.ok(usage.includes(option),option)
  const preflight=spans.find(s=>s.startsWith('python3 system/feedback.py plan --first --card '))
  assert.ok(preflight && text('system/feedback.py').includes("'--first'"))
  // Fields the report relies on are the ones status prints.
  const cli_=text('system/cli.ts')
  for (const field of ['publication','releases','acceptance','play','resume','problem','blind','seq','milestones','running','result','background','tag','videoKind'])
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
  for(const file of ['called','kinds'])assert.ok(!existsSync(join(home,file)),file)
})

const found=['ffmpeg','ffprobe'].map(name=>(process.env.PATH??'').split(delimiter).map(dir=>join(dir,name)).find(existsSync))
const fetching={skip:(process.platform==='win32' || !found.every(Boolean)) && '需要 ffmpeg'}
// The real ffmpeg reads the fixture clip. Nothing else joins the sandbox's PATH.
const withTools=(home:string)=>['ffmpeg','ffprobe'].forEach((name,i)=>symlinkSync(found[i]!,join(home,name)))
const clip=join(repo,'system/tests/fixtures/review.mp4')

test('make turns a new link into a material first, then builds from its files and never fetches it twice',fetching,t=>{
  const {home,games,cli,review}=sandbox(t), link='https://www.bilibili.com/video/BV1234567890/'
  withTools(home)
  fakeHub(home,"fs.appendFileSync(home+'/calls',JSON.stringify(prompt)+'\\n');process.exit(3)")
  writeFileSync(join(home,'probe.json'),JSON.stringify({download:{file:clip,title:'下载的测评',description:'三分钟看完',duration:12}}))
  const {stderr,stdout}=cli(1,'make','看看这个小游戏 '+link+'?share=one 复制打开','--id',id,'--local-only')
  assert.match(stderr,/备素材：https:\/\/www\.bilibili\.com\/video\/BV1234567890\/。/)
  assert.match(stderr,/素材可用：《下载的测评》，全长 0:12，原视频/)
  assert.equal(JSON.parse(stdout).gameId,id)
  const read=(gameId:string)=>JSON.parse(readFileSync(join(games,gameId,'game.json'),'utf8'))
  assert.deepEqual([read(id).url,read(id).material],['',{id:'bilibili-BV1234567890',url:link,files:['reference.mp4','reference.json']}])
  assert.equal(statSync(join(games,id,'reference.mp4')).size,statSync(clip).size)
  assert.deepEqual(JSON.parse(readFileSync(join(games,id,'reference.json'),'utf8')),{title:'下载的测评',description:'三分钟看完',duration:12})
  const before=readFileSync(join(games,id,'game.json'))
  // The site is not asked again, whether by link or by the material's own number.
  writeFileSync(join(home,'probe.json'),JSON.stringify({}))
  const again=[link,'bilibili-BV1234567890'].map(value=>JSON.parse(cli(1,'make',value,'--local-only').stdout).gameId)
  assert.equal(new Set([id,...again]).size,3)
  assert.deepEqual([review.downloads(),review.captures(),review.probes()],[1,0,0])
  assert.deepEqual(readFileSync(join(games,id,'game.json')),before)
  assert.match(cli(1,'make',link,'--id',id,'--local-only').stderr,/编号已存在/)
  const prompts=readFileSync(join(home,'calls'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(prompts.length,3)
  for(const prompt of prompts)assert.doesNotMatch(prompt,/https?:|三分钟看完/)
})

test('a Douyin link gives pictures only, and make says so',fetching,t=>{
  const {home,games,cli,review}=sandbox(t), link='https://www.douyin.com/video/7687137164085206122'
  withTools(home)
  fakeHub(home,'process.exit(3)')
  const frames=join(home,'frames')
  mkdirSync(frames)
  execFileSync(found[0]!,['-v','error','-i',clip,'-vf',"select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.499)',settb=1/1000",
    '-fps_mode','passthrough','-enc_time_base','1/1000','-frame_pts','1',join(frames,'%08d.jpg')])
  writeFileSync(join(home,'probe.json'),JSON.stringify({capture:{frames,duration:12,info:{title:'小狗游泳',description:'第一次下水'}}}))
  assert.match(cli(1,'make',link,'--id',id,'--local-only').stderr,/素材可用：《小狗游泳》，全长 0:12，画面 24 张，没有原视频和声音/)
  assert.deepEqual([review.downloads(),review.captures()],[0,1])
  assert.deepEqual(readdirSync(join(games,id,'reference')),readdirSync(frames))
  assert.equal(JSON.parse(readFileSync(join(games,id,'reference.json'),'utf8')).title,'小狗游泳')
})

test('two callers after the same video share one fetch, and a material whose files are gone is fetched again',fetching,async t=>{
  const {home,cli,env,review,materials}=sandbox(t), link='https://www.douyin.com/video/7687137164085206123'
  withTools(home)
  const frames=join(home,'frames')
  mkdirSync(frames)
  execFileSync(found[0]!,['-v','error','-i',clip,'-vf','fps=2','-start_number','0',join(frames,'%d.jpg')])
  for(const name of readdirSync(frames))renameSync(join(frames,name),join(frames,String(parseInt(name)*500).padStart(8,'0')+'.jpg'))
  writeFileSync(join(home,'probe.json'),JSON.stringify({capture:{frames,duration:12,delay:1500}}))
  const get=(...args:string[])=>new Promise<{code:number|null,out:string}>(ok=>{
    const child=spawn(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),'material',...args],{cwd:home,env,stdio:['ignore','pipe','ignore']})
    let out=''
    child.stdout.on('data',data=>{out+=data})
    child.once('close',code=>ok({code,out}))
  })
  cli(0,'material','add',link)
  // The queue, a person's own run and another get may all want it at once.
  const all=await Promise.all([get('get',link),get('run'),get('get',link)])
  assert.deepEqual(all.map(r=>r.code),[0,0,0],JSON.stringify(all))
  assert.equal(review.captures(),1)
  const {state,tries}=JSON.parse(all[0].out)
  assert.deepEqual([state,tries],['ready',1])
  rmSync(join(materials,'douyin-7687137164085206123/frames'),{recursive:true})
  assert.equal(JSON.parse(cli(0,'material','get',link).stdout).state,'ready')
  assert.equal(review.captures(),2)
})

// Nothing is created and no model is called without a material. A session never goes to look for itself.
test('make stops before any model call when the material cannot be fetched',fetching,t=>{
  const {home,games,cli,review}=sandbox(t), link='https://www.douyin.com/video/7000000000000000001'
  withTools(home)
  fakeHub(home,"fs.writeFileSync(home+'/called','yes')")
  const answer=(capture:object)=>writeFileSync(join(home,'probe.json'),JSON.stringify({capture}))
  const status=()=>JSON.parse(cli(0,'material','status').stdout).items.find((m:{id:string})=>m.id.startsWith('douyin-'))
  // A browser that did not start is the machine's problem and does not count against the video.
  answer({error:'工坊浏览器的资料目录正被另一个 Chrome 使用（可能是登录窗口），请关闭后重试'})
  assert.match(cli(1,'make',link,'--local-only').stderr,/测评无法观看：工坊浏览器的资料目录正被另一个 Chrome 使用/)
  assert.deepEqual([status().state,status().tries],['waiting',0])
  answer({error:'测评页面没有出现可播放的视频：验证码中间页'})
  assert.match(cli(1,'make',link,'--local-only').stderr,/测评无法观看：测评页面没有出现可播放的视频：验证码中间页/)
  answer({error:'网页提示：你要观看的视频不存在'})
  assert.match(cli(1,'make',link,'--local-only').stderr,/测评无法观看：网页提示：你要观看的视频不存在/)
  assert.deepEqual([status().state,status().tries],['failed',2])
  // The queue asks for one video at a time and gets the outcome on one line.
  const one=JSON.parse(cli(1,'material','get',link).stdout)
  assert.deepEqual([one.id,one.state,one.problem,one.tries],['douyin-7000000000000000001','failed','网页提示：你要观看的视频不存在',3])
  assert.equal(JSON.parse(cli(0,'material','get',url).stdout).state,'ready')
  assert.equal(review.captures(),4)
  assert.deepEqual(readdirSync(games),[])
  for(const file of ['called','kinds'])assert.ok(!existsSync(join(home,file)),file)
})

// Games made before the two steps still hold a link. Their first round looks at the site again.
test('an older first round is not resumed when its review cannot be watched', {skip:process.platform==='win32'},t=>{
  const {home,games,game,cli,review}=sandbox(t)
  fakeHub(home,"fs.writeFileSync(home+'/called','yes')")
  writeFileSync(join(home,'probe.json'),JSON.stringify({error:'测评页面没有出现可播放的视频：视频去哪了呢？'}))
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
  assert.equal(review.probes(),1)
  // Once it can be watched again, a guest look at Bilibili is only a reminder.
  writeFileSync(join(home,'probe.json'),JSON.stringify({...watchable,login:false}))
  const {stderr}=cli(1,'resume',id)
  assert.match(stderr,/测评可观看：《测试测评》，全长 1:00，抽查画面 4 张/)
  assert.match(stderr,/B 站未登录.*npm run -s v4 -- login/)
  assert.ok(existsSync(join(home,'called')))
})

test('Ctrl+C while a material is being fetched leaves no game or draft', {skip:process.platform==='win32'}, async t=>{
  const {home,games,env,review,materials}=sandbox(t), link='https://www.douyin.com/video/7000000000000000002'
  writeFileSync(join(home,'probe.json'),JSON.stringify({capture:{error:'太晚了',delay:5000}}))
  const child=spawn(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),'make',link,'--local-only'],{
    cwd:home,env,stdio:'ignore',timeout:10000,killSignal:'SIGKILL',
  })
  t.after(()=>{if(child.exitCode===null && !child.signalCode)child.kill('SIGKILL')})
  const done=once(child,'exit')
  for(let i=0;i<250 && !review.captures();i++)await sleep(20)
  assert.equal(review.captures(),1)
  child.kill('SIGINT')
  const [code]=await done
  assert.equal(code,130)
  assert.deepEqual(readdirSync(games),[])
  assert.deepEqual(readdirSync(join(materials,'douyin-7000000000000000002')),['material.json'],'不留锁和半成品')
})

// Without the stand-in, the first step starts the real broker, which cannot find Chrome.
test('make reports a missing Chrome before creating anything', {skip:process.platform==='win32'},t=>{
  const {home,games,cli,env}=sandbox(t)
  const profile=join(home,'other-profile')
  t.after(()=>rmSync(dirname(reviewSocket(profile)),{recursive:true,force:true}))
  Object.assign(env,{CONTENT_RSI_V4_REVIEW_PROFILE:profile,CONTENT_RSI_V4_REVIEW_CHROME:join(home,'no-chrome'),CONTENT_RSI_V4_REVIEW_LINGER_MS:'0'})
  assert.match(cli(1,'make',url+'/new','--local-only').stderr,/测评无法观看：未找到 Google Chrome.*CONTENT_RSI_V4_REVIEW_CHROME/)
  assert.deepEqual(readdirSync(games),[])
})

test('one video has one link, whatever was shared',()=>{
  const bv='https://www.bilibili.com/video/BV1234567890/'
  assert.equal(reviewLink(bv+'?p=1&share=example'),reviewLink(bv))
  assert.notEqual(reviewLink(bv+'?p=2'),reviewLink(bv))
  assert.throws(()=>reviewLink(bv+'?token=private'),/凭据/)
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
  const request=(name:string)=>asked(readFileSync(join(repo,'method/prompts',name+'.md'),'utf8').trim())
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
  assert.ok(b.startsWith(request('merged')+'\n\nIn-app purchases are enabled for this game. '))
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
  // The default has only the official receipt. Once there is a staging one, both must match.
  record('prod')
  assert.equal(query().publication,'live')
  rmSync(join(receipts,'prod.json'))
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
  const [opening,again]=[first,second].map(call=>split(call.prompt).request)
  assert.ok(again!==opening && again.endsWith('\n\n'+opening))
  assert.equal(opening,asked(readFileSync(join(repo,'method/prompts/create.md'),'utf8')))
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
