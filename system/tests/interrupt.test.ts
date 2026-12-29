// `resume <编号>` end to end through the CLI. A temporary game library, a fake
// session hub in a temporary home and no browser or package manager.
// Interruptions are real: Ctrl+C reaches the CLI and a crash kills it outright.
// Every call goes through the real session dispatch, so resume must keep
// the two-round disclosure: an interrupted round one returns to its own session
// with the round-one note. Later turns get the viewer back, never the round-one note.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { copySource, digestSource, gamePath, repo, writeJSON } from '../workshop/files.ts'
import { bind, create, fail, instructions, integrate, savePrototype } from '../workshop/game.ts'
import { logState, readGame, readMethod } from '../workshop/ledger.ts'
import { openDraft } from '../workshop/workspace.ts'
import { fakeHub, split } from './fake-hub.ts'
import { fakeReview } from './fake-review.ts'
import { putMaterial } from './material-kit.ts'

const A='aa000000-0000-4000-8000-00000000000a'
const id='game_1217_0001'
const review='https://example.org/review/resume', link='https://example.org/review/prepared'
const actor={model:'claude-fixture',effort:'high'}
const html='<button>0</button><script>document.querySelector("button").onclick=e=>e.target.innerText++</script>'
const foundation=/loopit|1214|foundation|integrat/i
const posix={skip:process.platform==='win32' && 'Signals and the fake CLI require POSIX'}

type Call={args:string[],cwd:string,prompt:string,env:Record<string,string>,review?:Record<string,string>,files:Record<string,string|null>}
type Step={write?:Record<string,string>,read?:string[],message?:string,interrupt?:'sigint'|'kill'}

function sandbox(t:TestContext) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'v4-resume-')))
  const bin=join(home,'bin'), games=join(home,'games'), temp=join(home,'tmp')
  for(const path of [bin,games,temp])mkdirSync(path)
  const log=join(home,'calls.jsonl'), plan=join(home,'plan.json')
  writeFileSync(plan,'[]')
  const room=join(home,'check-room.mjs')
  writeFileSync(room,"console.log('TWO-PLAYER CHECK PASSED')")
  // A step may stop the CLI once the session is on record: SIGINT is Ctrl+C,
  // SIGKILL leaves the lock and the ledger exactly as a crash would.
  fakeHub(home,`
const log=${JSON.stringify(log)},planFile=${JSON.stringify(plan)},games=${JSON.stringify(games)}
const plan=JSON.parse(fs.readFileSync(planFile,'utf8'))
const step=plan.shift()
fs.writeFileSync(planFile,JSON.stringify(plan))
if(!step){console.error(JSON.stringify({error:'unexpected session'}));process.exit(9)}
const files=Object.fromEntries((step.read||[]).map(f=>[f,fs.existsSync(f)?fs.readFileSync(f,'utf8'):null]))
fs.appendFileSync(log,JSON.stringify({args,cwd,prompt,env:process.env,review,files})+'\\n')
const thread=session??${JSON.stringify(A)}
started(thread)
look(1)
for(const [file,body] of Object.entries(step.write||{})){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,body)
}
if(step.interrupt){
  const pause=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)
  const bound=()=>fs.readdirSync(games).some(g=>{
    try{return JSON.parse(fs.readFileSync(path.join(games,g,'game.json'),'utf8')).threadId===thread}catch{return false}
  })
  for(let i=0;i<200 && !bound();i++)pause(25)
  if(step.interrupt==='kill'){process.kill(process.ppid,'SIGKILL');process.exit(0)}
  process.kill(process.ppid,'SIGINT')
  setTimeout(()=>process.exit(3),20000)
}else finished(thread,step.message||'ok',{input_tokens:1,output_tokens:1})
`)
  // A stand-in for the workshop browser answers the probe before round one.
  const profile=join(home,'review-profile')
  const review=fakeReview(profile,join(home,'probe.json'))
  // make works from this material. Games built in this process keep a link of their own, as older ones do.
  putMaterial(join(home,'materials'),link)
  const original=process.env.TMPDIR
  process.env.TMPDIR=temp
  // Drafts opened in this process land where the CLI looks for them, never in the real home.
  process.env.CONTENT_RSI_V4_DRAFTS_DIR=join(home,'.v4-drafts')
  t.after(()=>{
    review.stop()
    delete process.env.CONTENT_RSI_V4_DRAFTS_DIR
    if(original===undefined)delete process.env.TMPDIR
    else process.env.TMPDIR=original
    rmSync(home,{recursive:true,force:true})
  })
  function run(...args:string[]) {
    const result=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),...args],{
      cwd:home,encoding:'utf8',timeout:30000,
      env:{HOME:home,PATH:bin,TMPDIR:temp,CONTENT_RSI_V4_GAMES_DIR:games,CONTENT_RSI_V4_ROOM_CHECK:room,
        CONTENT_RSI_V4_REVIEW_PROFILE:profile,CONTENT_RSI_V4_MATERIALS_DIR:join(home,'materials')},
    })
    assert.ifError(result.error)
    return result
  }
  function cli(exit:number,...args:string[]) {
    const result=run(...args)
    assert.equal(result.status,exit,result.stderr+' '+result.stdout)
    return {...result,json:result.stdout.trim()?JSON.parse(result.stdout):undefined}
  }
  const calls=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s) as Call):[]
  const queue=(steps:Step[])=>writeFileSync(plan,JSON.stringify(steps))
  const pending=()=>JSON.parse(readFileSync(plan,'utf8')).length
  const dir=join(games,id)
  const events=()=>readFileSync(join(dir,'runs.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
  return {home,games,temp,dir,run,cli,calls,queue,pending,events}
}
const session=(call:Call)=>call.args.slice(0,3)
const request=(call:Call)=>split(call.prompt).request
// The commands a turn receives live in a folder of their own.
const developer=(call:Call)=>split(call.prompt).note.replaceAll(/v4-\w{6}/g,'v4-')
const inside=(path:string,root:string)=>path===root || path.startsWith(root+sep)
const dead=()=>{
  const child=spawnSync(process.execPath,['-e',''])
  assert.ok(child.pid)
  return child.pid
}

// A sealed prototype with the foundation installed, as left by a make that
// stopped during the integration turn. Built from the production functions.
async function integrating(games:string) {
  const g=create(games,review,actor,{id,localOnly:true})
  const dir=gamePath(games,id)
  openDraft(dir,g)
  bind(g,A)
  logState(dir,g,'session')
  writeFileSync(join(instructions(dir,g).work,'index.html'),html)
  savePrototype(dir,g)
  integrate(dir,g)
  return {g,dir}
}

for(const interrupt of ['sigint','kill'] as const){
  test('resume continues a first round stopped by '+(interrupt==='sigint'?'Ctrl+C':'a crash')+' in the same session and draft',posix,t=>{
    const f=sandbox(t)
    f.queue([{read:['reference.json'],write:{'notes.md':'half'},interrupt}])
    const blind=interrupt==='sigint'
    const stopped=f.run('make',link,'--id',id,'--local-only',...(blind?['--blind']:[]))
    if(interrupt==='kill')assert.equal(stopped.signal,'SIGKILL',stopped.stderr)
    else {
      assert.equal(stopped.status,130,stopped.stderr+stopped.stdout)
      assert.equal(JSON.parse(stopped.stdout).status,'interrupted')
    }
    const before=readGame(f.dir)
    assert.equal(before.threadId,A)
    assert.equal(before.localOnly,true)
    // make fixes the blind choice when the game is created: the verbatim prompt with --blind, nothing by default.
    const prompt=blind?readFileSync(join(repo,'method/prompts/blind.md'),'utf8').trim():undefined
    assert.equal(readMethod(f.dir,before.run.methodId).blind,prompt)
    assert.equal(before.status,interrupt==='kill'?'creating':'interrupted')
    assert.ok(before.draft && !before.prototype && !before.current)
    assert.equal(existsSync(join(f.dir,'.writer')),interrupt==='kill')
    const pending=f.cli(0,'status',id).json
    assert.equal(pending.status,before.status)
    assert.equal(pending.resume,'npm run -s v4 -- resume '+id)
    assert.equal(f.calls().length,1)

    // The resumed turn hands in the reserved loopit/, so the seal reaches a verdict
    // before integration. Everything up to that point is the production path.
    f.queue([{read:['notes.md','reference/00000500.jpg'],write:{'loopit/early.md':'early'},message:'继续'}])
    const resumed=f.cli(1,'resume',id)
    assert.equal(f.pending(),0)
    const [first,next]=f.calls()
    assert.equal(f.calls().length,2)
    assert.equal(first.args[0],'run')
    assert.deepEqual(session(next),['reply','--session',A])
    assert.ok(request(next)!==request(first) && request(next).endsWith('\n\n'+request(first)))
    assert.equal(next.cwd,first.cwd)
    assert.equal(next.cwd,before.draft)
    assert.equal(next.files['notes.md'],'half')
    for(const root of [repo,f.games])assert.ok(!inside(next.cwd,root))
    // Resuming must not leak round two into round one.
    assert.equal(developer(next),developer(first))
    // The same draft still holds the prepared files, and no turn opens the site.
    assert.match(first.files['reference.json']!,/测试测评/)
    assert.equal(next.files['reference/00000500.jpg'],'frame 500')
    for(const call of [first,next]){
      assert.equal(call.review,undefined)
      assert.doesNotMatch(call.prompt,/https?:/)
    }
    assert.doesNotMatch(next.prompt,foundation)
    // Ctrl+C also closes the interactive session, which outlives its launcher otherwise.
    if(interrupt==='sigint')assert.equal(readFileSync(join(f.home,'stopped'),'utf8'),'test:'+A+'\n')
    assert.ok(!Object.keys(next.env).some(key=>/^CONTENT_RSI|^LOOPIT/i.test(key)))

    assert.deepEqual(readdirSync(f.games),[id])
    assert.ok(!existsSync(join(f.dir,'.writer')))
    const after=readGame(f.dir)
    assert.equal(after.run.runId,before.run.runId)
    assert.equal(after.run.methodId,before.run.methodId)
    assert.equal(readMethod(f.dir,after.run.methodId).blind,prompt)
    assert.equal(after.threadId,A)
    assert.equal(after.status,'blocked')
    assert.match(after.problem??'',/预留的 loopit/)
    assert.equal(resumed.json.gameId,id)
    assert.ok(!existsSync(join(f.dir,'prototype')))
    assert.ok(!existsSync(join(f.dir,'work')))
  })
}

test('resume continues an interrupted integration, then repairs once per command with a snapshot to go back to',posix,async t=>{
  const f=sandbox(t)
  const {g,dir}=await integrating(f.games)
  const sealed=g.prototype!.digest
  writeFileSync(join(dir,'work','loopit','NOTES.md'),'half')
  fail(dir,g,new Error('任务已停止'),true,true)

  // The bare foundation fails its audit without pnpm or a browser, which is
  // enough to drive one repair and the failure after it.
  f.queue([
    {read:['loopit/NOTES.md','index.html'],write:{'loopit/NOTES.md':'resumed'}},
    {read:['loopit/NOTES.md'],write:{'loopit/NOTES.md':'repaired'}},
  ])
  const result=f.cli(1,'resume',id)
  const [again,repair]=f.calls()
  assert.equal(f.calls().length,2)
  for(const call of [again,repair]){
    assert.deepEqual(session(call),['reply','--session',A])
    assert.equal(call.args[call.args.indexOf('--model')+1],actor.model)
    assert.equal(call.args[call.args.indexOf('--effort')+1],actor.effort)
    assert.equal(call.cwd,join(dir,'work'))
    assert.doesNotMatch(call.prompt,/https?:\/\/example\.org\b/i)
    assert.match(developer(call),/loopit\//)
    // The prompt never repeats the link. Only the viewer, bound to this game's review, carries it.
    assert.equal(call.review?.CONTENT_RSI_V4_REVIEW_URL,review)
    assert.equal(call.review?.CONTENT_RSI_V4_REVIEW_RECORD,join(dir,'runs',g.run.runId,'review.jsonl'))
  }
  assert.ok(request(again).endsWith('\n\n'+readFileSync(join(repo,'method/prompts/integrate.md'),'utf8').trim()))
  // Only the interrupted turn carries the continuation note. The repair is a first dispatch.
  assert.ok(!repair.prompt.includes(request(again).slice(0,request(again).indexOf('\n\n'))))
  assert.equal(again.files['loopit/NOTES.md'],'half')
  assert.equal(again.files['index.html'],html)
  assert.equal(repair.files['loopit/NOTES.md'],'resumed')
  assert.match(repair.prompt,/README\.md/)

  const failed=readGame(dir)
  assert.equal(result.json.status,'failed')
  assert.equal(failed.status,'failed')
  assert.equal(failed.run.repairs,1)
  assert.equal(failed.threadId,A)
  assert.equal(failed.prototype?.digest,sealed)
  assert.equal(digestSource(join(dir,'prototype')),sealed)
  assert.equal(readFileSync(join(dir,'work','loopit','NOTES.md'),'utf8'),'repaired')
  assert.ok(!existsSync(join(dir,'current')))

  // The command stopped after its repair. status offers the original ID, and each later
  // resume or check sends exactly one more repair, however many are queued.
  assert.equal(result.json.resume,'npm run -s v4 -- resume '+id)
  assert.deepEqual(f.cli(0,'status',id).json.snapshots,['repair-1'])
  f.queue([2,3,4].map(n=>({read:['loopit/NOTES.md'],write:{'loopit/NOTES.md':'repair '+n}})))
  const next=f.cli(1,'resume',id).json
  assert.equal(next.repairs,2)
  assert.equal(f.calls().length,3)
  const checked=f.cli(1,'check',id).json
  assert.equal(checked.repairs,3)
  assert.equal(checked.resume,'npm run -s v4 -- resume '+id)
  assert.deepEqual(f.calls().slice(2).map(c=>[session(c),c.cwd,c.files['loopit/NOTES.md']]),
    [[['reply','--session',A],join(dir,'work'),'repaired'],[['reply','--session',A],join(dir,'work'),'repair 2']])

  // restore swaps the files back and dispatches nothing. What it replaced can be restored too.
  const notes=()=>readFileSync(join(dir,'work','loopit','NOTES.md'),'utf8')
  const back=f.cli(0,'restore',id,'1')
  assert.match(back.stderr,/已换回快照 repair-1，换下的副本存为 replaced-1/)
  assert.equal(notes(),'resumed')
  assert.deepEqual([back.json.status,back.json.repairs,back.json.problem],['integrating',3,undefined])
  assert.equal(back.json.resume,'npm run -s v4 -- resume '+id)
  assert.deepEqual(back.json.snapshots,['repair-1','repair-2','repair-3','replaced-1'])
  f.cli(0,'restore',id,'replaced-1')
  assert.equal(notes(),'repair 3')
  f.cli(0,'restore',id)
  assert.equal(notes(),'repair 2')
  const ledger=readFileSync(join(dir,'game.json'))
  assert.match(f.cli(1,'restore',id,'9').stderr,/没有这份快照，可选 repair-1、repair-2/)
  f.cli(1,'restore',id,'../work')
  f.cli(1,'restore',id,'--latest')
  assert.deepEqual(readFileSync(join(dir,'game.json')),ledger)
  assert.equal(f.calls().length,4)
  assert.ok(!existsSync(join(dir,'.writer')))
})

test('resume finishes an acceptance cut off by a crash without another turn, then has nothing left to do',posix,async t=>{
  const f=sandbox(t)
  const {g,dir}=await integrating(f.games)
  g.status='checking'
  logState(dir,g,'checking')
  const source=join(dir,'work','loopit'), digest=digestSource(source)
  copySource(source,join(dir,'.switch','next'))
  writeJSON(join(dir,'.switch','intent.json'),{runId:g.run.runId,methodId:g.run.methodId,digest})
  writeJSON(join(dir,'.writer'),{pid:dead(),token:'crashed'})

  const done=f.cli(0,'resume',id).json
  assert.equal(f.calls().length,0)
  assert.equal(done.status,'ready')
  assert.equal(done.publication,'local-only')
  assert.equal(done.current.digest,digest)
  assert.equal(digestSource(join(dir,'current')),digest)
  assert.equal(f.events().filter(e=>e.action==='accepted').length,1)
  assert.ok(!existsSync(join(dir,'.switch')))
  assert.ok(!existsSync(join(dir,'.writer')))

  const ledger=readFileSync(join(dir,'game.json'))
  f.queue([{write:{'loopit/NOTES.md':'redo'}}])
  assert.equal(f.cli(0,'resume',id).json.publication,'local-only')
  assert.equal(f.calls().length,0)
  assert.deepEqual(readFileSync(join(dir,'game.json')),ledger)
  assert.ok(!existsSync(join(dir,'releases')))
  assert.equal(f.events().filter(e=>e.action==='accepted').length,1)
})

test('resume refuses unknown games and live writers without touching anything',posix,async t=>{
  const f=sandbox(t)
  f.queue([{write:{'index.html':html}}])
  assert.match(f.cli(1,'resume',id).stderr,/未找到游戏/)
  f.cli(1,'resume','../escape')
  f.cli(1,'resume')
  assert.deepEqual(readdirSync(f.games),[])

  const {dir}=await integrating(f.games)
  writeJSON(join(dir,'.writer'),{pid:process.pid,token:'busy'})
  const ledger=readFileSync(join(dir,'game.json'))
  assert.match(f.cli(1,'resume',id).stderr,/原操作仍在运行/)
  assert.equal(JSON.parse(readFileSync(join(dir,'.writer'),'utf8')).token,'busy')
  assert.deepEqual(readFileSync(join(dir,'game.json')),ledger)
  assert.equal(f.calls().length,0)
  assert.equal(f.pending(),1)
})
