import './drafts.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { bind, create, instructions, integrate, savePrototype } from '../workshop/game.ts'
import { openDraft } from '../workshop/workspace.ts'
import { brief, type Request } from '../workshop/opus.ts'
import { resumeCheck, runTurns } from '../workshop/produce.ts'
import { canResume, resumePoint, resumeTurns } from '../workshop/resume.ts'
import { RoomCheckError } from '../workshop/roomCheck.ts'
import { SetupError } from '../workshop/runtime.ts'
import { restoreSnapshot, snapshots } from '../workshop/snapshot.ts'
import { assertPinned, base, foundationDigest } from '../workshop/foundation.ts'
import { copySource, digestSource, gamePath, repo, sha, writeJSON } from '../workshop/files.ts'
import { checkHash, evidenceOf, logState, priorFoundations, readGame, readMethod, type Game } from '../workshop/ledger.ts'
import { noteViewing } from '../review/record.ts'

const a='ab000000-1234-1234-1234-123456789abc'
const actor={model:'claude-test',effort:'high'}
const link='https://example.org/review'
const html='<button>Tap</button><script>document.querySelector("button").onclick=e=>e.target.innerText="ok"</script>'
const signal=new AbortController().signal
const noop=()=>{}
async function passed(){return {core:'verified',action:'tap',steps:1} as const}
async function never():Promise<never>{throw Error('不应再派发')}
const opening=readFileSync(join(repo,'method/prompts/create.md'),'utf8').replace('{{review_url}}',link)
const integration=readFileSync(join(repo,'method/prompts/integrate.md'),'utf8').trim()
const continued=(req:Request,prompt:string)=>req.prompt!==prompt && req.prompt.endsWith('\n\n'+prompt)
const watch=(req:Request)=>noteViewing(req.review!.record,{tool:'review_watch',frames:3,from:0,to:30,duration:80})
// A first round that produced a page but never received a frame of the review.
async function blind(req:Request){
  req.onThread(a)
  writeFileSync(join(req.cwd,'index.html'),html)
  return {id:a,result:'无法观看测评',tokens:undefined}
}

function setup(t:TestContext,opts:{merged?:boolean}={}){
  const root=mkdtempSync(join(tmpdir(),'Content_RSI_v4-resume-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const g=create(root,link,actor,{id:'sample',localOnly:true,...opts})
  const dir=gamePath(root,g.gameId)
  const events=()=>readFileSync(join(dir,'runs.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
  const ledger=()=>readFileSync(join(dir,'game.json'))
  // Stop the current command the way Ctrl+C does.
  const stop=()=>{
    const halt=new AbortController()
    return {signal:halt.signal,now(){halt.abort();throw Error('任务已停止')}}
  }
  async function author(req:Request){
    req.onThread(a)
    if(!req.thread){
      watch(req)
      writeFileSync(join(req.cwd,'index.html'),html)
    }
    return {id:a,result:'ok',tokens:undefined}
  }
  return {root,g,dir,events,ledger,stop,author}
}
function removeDraft(t:TestContext,draft?:string){
  t.after(()=>{if(draft)rmSync(dirname(draft),{recursive:true,force:true})})
}

test('an interrupted first turn continues in the original thread and draft',async t=>{
  const {dir,g,events,stop}=setup(t)
  const halt=stop()
  let draft=''
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    req.onThread(a)
    draft=req.cwd
    // The session watched the review before the stop. It remembers what it saw.
    watch(req)
    writeFileSync(join(req.cwd,'index.html'),'<p>half</p>')
    return halt.now()
  },passed),/任务已停止/)
  removeDraft(t,draft)
  const stopped=readGame(dir)
  assert.equal(stopped.status,'interrupted')
  assert.equal(stopped.threadId,a)
  await assert.rejects(runTurns(dir,stopped,signal,noop,never,passed),/resume/)
  const calls:Request[]=[]
  const done=await resumeTurns(dir,stopped,signal,noop,async req=>{
    calls.push(req)
    req.onThread(a)
    if(req.phase==='create'){
      assert.equal(readFileSync(join(req.cwd,'index.html'),'utf8'),'<p>half</p>')
      writeFileSync(join(req.cwd,'index.html'),html)
    }
    return {id:a,result:'ok',tokens:{input_tokens:5,output_tokens:1}}
  },passed)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread]),[['create',a],['integrate',a]])
  assert.deepEqual(calls.map(c=>c.resumed),[true,false])
  // Frames seen before the stop count. Both turns keep the same viewer and record.
  for(const c of calls)assert.deepEqual(c.review,{url:link,record:join(dir,'runs',g.run.runId,'review.jsonl')})
  // The dispatcher must accept both: round one may only go back to its own session.
  const notes=calls.map(brief)
  assert.doesNotMatch(notes[0],/1214|loopit|foundation|integrat/i)
  assert.match(notes[1],/loopit\//)
  assert.equal(calls[0].cwd,draft)
  assert.ok(continued(calls[0],opening))
  assert.doesNotMatch(calls[0].prompt,/1214|loopit|foundation/i)
  assert.equal(calls[1].prompt,integration)
  assert.equal(done.status,'ready')
  assert.equal(done.localOnly,true)
  assert.equal(done.run.repairs,0)
  assert.equal(done.run.inputTokens,10)
  assert.equal(events().filter(e=>e.action==='resumed').length,1)
  assert.ok(!existsSync(draft))
})

test('a first round that started with the viewer keeps the record rule after a stop',async t=>{
  const {dir,g,stop}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    req.onThread(a)
    writeFileSync(join(req.cwd,'index.html'),'<p>half</p>')
    return halt.now()
  },passed),/任务已停止/)
  removeDraft(t,g.draft)
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    req.onThread(a)
    writeFileSync(join(req.cwd,'index.html'),html)
    return {id:a,result:'ok',tokens:undefined}
  },passed),/首轮没有拿到测评视频画面/)
  assert.equal(readGame(dir).status,'blocked')
})

// 验收方法摘要只作记录，任何旧值都不拦续作。
function superseded(dir:string,g:Game){
  const old={...readMethod(dir,g.run.methodId),checksHash:'0'.repeat(64)}
  assert.notEqual(old.checksHash,checkHash())
  writeJSON(join(dir,'method.json'),old)
  g.run.methodId=sha(JSON.stringify(old))
  logState(dir,g,'started')
  return old
}
for(const stage of ['create','integrate','check'] as const)
test(`a production recorded under an older acceptance and stopped at ${stage} continues under the current one`,async t=>{
  const {dir,g,author,stop}=setup(t)
  const old=superseded(dir,g), halt=stop()
  assert.equal(old.foundationHash,foundationDigest())
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    const reply=await author(req)
    return req.phase===stage?halt.now():reply
  },async()=>halt.now()),/任务已停止/)
  removeDraft(t,g.draft)
  assert.ok(canResume(dir,readGame(dir)))
  const calls:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed)
  assert.deepEqual(calls.map(c=>c.phase),{create:['create','integrate'],integrate:['integrate'],check:[]}[stage])
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,0)
  assert.equal(done.current!.methodId,g.run.methodId)
  assert.equal(readMethod(dir,done.run.methodId).checksHash,old.checksHash)
  assert.match(readFileSync(join(dir,'runs',g.run.runId,'events.jsonl'),'utf8'),/本作按旧验收方法建档，改按当前验收核对/)
})
function onFoundation(dir:string,g:Game,foundationHash:string){
  const old={...readMethod(dir,g.run.methodId),foundationHash}
  writeJSON(join(dir,'method.json'),old)
  g.run.methodId=sha(JSON.stringify(old))
  logState(dir,g,'started')
}
// 自存底座之前就装好底座的旧作：只有建档时的摘要，没有自存的那份。
function legacy(dir:string,hash:string){
  const g=readGame(dir)
  delete g.foundation
  rmSync(join(dir,'foundation'),{recursive:true,force:true})
  onFoundation(dir,g,hash)
  return readGame(dir)
}
// 主目录更新底座后的样子：本作自存的一份和现行底座不同，work/ 里装的是自存的那份。
function mainMoved(dir:string,name='src/commerce.ts'){
  const g=readGame(dir), older='// 本作装的较早版本\n'
  for(const root of ['foundation','work/loopit'])writeFileSync(join(dir,root,name),older)
  g.foundation=digestSource(join(dir,'foundation'))
  logState(dir,g,'started')
  assert.notEqual(g.foundation,foundationDigest())
  return older
}
// 只列当前底座登记的旧摘要。底座再次变化后名单为空，这组用例随之消失。
for(const hash of priorFoundations())for(const stopped of ['before','after'] as const)
test(`a production recorded on foundation ${hash.slice(0,8)} and stopped ${stopped} integration started still finishes`,async t=>{
  const {dir,g,author}=setup(t)
  assert.notEqual(hash,foundationDigest())
  onFoundation(dir,g,hash)
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    if(req.thread)throw Error('integration dropped')
    return author(req)
  },passed),/integration dropped/)
  removeDraft(t,g.draft)
  legacy(dir,hash)
  if(stopped==='before'){
    // Back to the sealed prototype, with no foundation in place yet.
    const sealed=readGame(dir)
    rmSync(join(dir,'work'),{recursive:true})
    sealed.run.phase='create'
    sealed.status='prototype'
    delete sealed.problem
    logState(dir,sealed,'prototype')
  }
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    assert.equal(digestSource(join(req.cwd,'loopit')),foundationDigest())
    return author(req)
  },passed)
  assert.equal(done.status,'ready')
  assert.equal(readMethod(dir,done.run.methodId).foundationHash,hash)
})
// 自存之前就装好底座的旧作，底座不同又没登记时验收必定拒绝。续作须在派发模型之前就停下，且不再提示可续作。
for(const [stage,merged] of [['integrate',false],['check',false],['create',true],['check',true]] as const)
test(`a ${merged?'merged ':''}production that installed an unlisted foundation before copies were kept is refused at ${stage}`,async t=>{
  const {dir,g,author,stop,ledger}=setup(t,{merged})
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    const reply=await author(req)
    return req.phase===stage?halt.now():reply
  },async()=>halt.now()),/任务已停止/)
  removeDraft(t,g.draft)
  assert.equal(readGame(dir).run.phase,stage==='create'?'create':'integrate')
  assert.ok(canResume(dir,readGame(dir)))
  const old=legacy(dir,'0'.repeat(64)), before=ledger()
  assert.ok(!canResume(dir,old))
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/底座已变化/)
  assert.deepEqual(ledger(),before)
  assert.ok(!existsSync(join(dir,'foundation')))
})

for(const sealed of [false,true])
test(`a two-round production ${sealed?'sealed':'stopped in round one'} before a foundation update integrates on the current one and keeps it`,async t=>{
  const {dir,g,author,stop}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    const reply=await author(req)
    return req.phase===(sealed?'integrate':'create')?halt.now():reply
  },passed),/任务已停止/)
  removeDraft(t,g.draft)
  if(sealed){
    // 旧流程在接入前比对摘要时停下：原型已封存，还没有工作副本。
    rmSync(join(dir,'work'),{recursive:true})
    const old=readGame(dir)
    old.run.phase='create'
    old.status='blocked'
    logState(dir,old,'blocked')
  }
  const old=legacy(dir,'0'.repeat(64))
  assert.ok(canResume(dir,old))
  assert.ok(!existsSync(join(dir,'foundation')),'查状态只读，不自存')
  const calls:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    calls.push(req)
    if(req.phase==='integrate')assert.equal(digestSource(join(req.cwd,'loopit')),foundationDigest())
    return author(req)
  },passed)
  assert.deepEqual(calls.map(c=>c.phase),sealed?['integrate']:['create','integrate'])
  assert.equal(done.status,'ready')
  assert.equal(done.foundation,foundationDigest())
  assert.equal(digestSource(join(dir,'foundation')),done.foundation)
})

for(const merged of [false,true])
test(`a foundation update while a ${merged?'merged':'two-round'} production runs changes nothing for it`,async t=>{
  const {dir,g,author,stop}=setup(t,{merged})
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,author,async()=>halt.now()),/任务已停止/)
  removeDraft(t,g.draft)
  const older=mainMoved(dir), kept=readGame(dir).foundation
  // 会话改过的固定文件放回本作自存的版本，不换成主目录的新版。
  writeFileSync(join(dir,'work/loopit/src/commerce.ts'),'edited')
  writeFileSync(join(dir,'work/loopit/src/events.ts'),'edited')
  assert.ok(canResume(dir,readGame(dir)))
  let checks=0
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    assert.equal(readFileSync(join(req.cwd,'loopit/src/commerce.ts'),'utf8'),older)
    return author(req)
  },async cwd=>{
    assert.equal(readFileSync(join(cwd,'src/commerce.ts'),'utf8'),older)
    assert.deepEqual(readFileSync(join(cwd,'src/events.ts')),readFileSync(join(base,'src/events.ts')))
    assertPinned(cwd,join(dir,'foundation'))
    assert.throws(()=>assertPinned(cwd),/底座缺少或改动了 src\/commerce\.ts/)
    if(++checks===1)throw Error('needs a repair')
    return passed()
  })
  assert.deepEqual([done.status,done.run.repairs,checks,done.foundation],['ready',1,2,kept])
  assert.equal(readFileSync(join(dir,'current/src/commerce.ts'),'utf8'),older)
})

test('a merged draft no session has touched is compared with the kept foundation, not with an updated one',async t=>{
  const {dir,g,author}=setup(t,{merged:true})
  await assert.rejects(runTurns(dir,g,signal,noop,async()=>{throw Error('launcher down')},passed),/launcher down/)
  removeDraft(t,g.draft)
  const stopped=readGame(dir), older='// 本作装的较早版本\n'
  assert.equal(stopped.foundation,foundationDigest())
  for(const root of [join(dir,'foundation'),join(stopped.draft!,'loopit')])writeFileSync(join(root,'src/commerce.ts'),older)
  stopped.foundation=digestSource(join(dir,'foundation'))
  logState(dir,stopped,'started')
  assert.ok(canResume(dir,readGame(dir)))
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    assert.equal(readFileSync(join(req.cwd,'loopit/src/commerce.ts'),'utf8'),older)
    return author(req)
  },passed)
  assert.equal(done.status,'ready')
})

for(const damage of ['edited','missing'] as const)
test(`a kept foundation that is ${damage} stops the production before any dispatch and costs no repair`,async t=>{
  const {dir,g,author,stop,ledger}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,author,async()=>halt.now()),/任务已停止/)
  removeDraft(t,g.draft)
  if(damage==='edited')writeFileSync(join(dir,'foundation/src/commerce.ts'),'edited')
  else rmSync(join(dir,'foundation'),{recursive:true})
  const before=ledger()
  assert.ok(!canResume(dir,readGame(dir)))
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/自存的底座缺失或有改动/)
  assert.deepEqual(ledger(),before)
  await assert.rejects(resumeCheck(dir,readGame(dir),signal,noop,never,passed),/自存的底座缺失或有改动/)
  assert.equal(readGame(dir).run.repairs,0)
})

test('a production that installed the current foundation before copies were kept gets one at its next check',async t=>{
  const {dir,g,author,stop}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,author,async()=>halt.now()),/任务已停止/)
  removeDraft(t,g.draft)
  legacy(dir,foundationDigest())
  // 上次存到一半留下的目录没有记录，不能当真。
  mkdirSync(join(dir,'foundation'))
  writeFileSync(join(dir,'foundation','half.ts'),'half')
  const done=await resumeTurns(dir,readGame(dir),signal,noop,never,passed)
  assert.equal(done.status,'ready')
  assert.equal(done.foundation,foundationDigest())
  assert.equal(digestSource(join(dir,'foundation')),done.foundation)
})

test('a build that failed the superseded acceptance after its repair can be rechecked under the current one',async t=>{
  const {dir,g,author}=setup(t)
  superseded(dir,g)
  let checks=0
  await assert.rejects(runTurns(dir,g,signal,noop,author,async()=>{
    checks++
    throw Error('zh-CN 仍有键盘或鼠标引导')
  }),/键盘或鼠标引导/)
  removeDraft(t,g.draft)
  assert.equal(checks,2)
  const failed=readGame(dir)
  assert.equal(failed.status,'failed')
  assert.equal(failed.run.repairs,1)
  const done=await resumeCheck(dir,readGame(dir),signal,noop,never,passed)
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,1)
  assert.deepEqual(evidenceOf(done),{core:'verified',action:'tap',steps:1,digest:done.current!.digest})
})

test('finished turns are skipped and an unfinished integration continues in work/',async t=>{
  const {dir,g,author,stop}=setup(t)
  // Ctrl+C lands as round one completes: its report is on disk, the seal has not run.
  const sealing=new AbortController()
  await assert.rejects(runTurns(dir,g,sealing.signal,noop,async req=>{
    const reply=await author(req)
    sealing.abort()
    return reply
  },passed),/aborted/)
  removeDraft(t,g.draft)
  assert.equal(readGame(dir).status,'interrupted')
  assert.ok(!existsSync(join(dir,'prototype')))
  const calls:Request[]=[]
  const joining=stop()
  await assert.rejects(resumeTurns(dir,readGame(dir),joining.signal,noop,async req=>{
    calls.push(req)
    req.onThread(a)
    writeFileSync(join(req.cwd,'loopit','README.md'),'partial')
    return joining.now()
  },passed),/任务已停止/)
  assert.deepEqual(calls.map(c=>c.phase),['integrate'])
  assert.equal(calls[0].prompt,integration)
  assert.equal(readGame(dir).status,'interrupted')
  const again:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    again.push(req)
    assert.equal(readFileSync(join(req.cwd,'loopit','README.md'),'utf8'),'partial')
    return author(req)
  },passed)
  assert.equal(again.length,1)
  assert.equal(again[0].thread,a)
  assert.equal(again[0].cwd,join(dir,'work'))
  assert.ok(continued(again[0],integration))
  assert.equal(done.status,'ready')
  assert.equal(readFileSync(join(dir,'current','README.md'),'utf8'),'partial')
})

test('an interrupted check reruns locally without dispatching or spending the repair',async t=>{
  const {dir,g,author,stop}=setup(t)
  const checking=stop()
  await assert.rejects(runTurns(dir,g,checking.signal,noop,author,async()=>checking.now()),/任务已停止/)
  const stopped=readGame(dir)
  assert.equal(stopped.status,'interrupted')
  assert.equal(stopped.run.repairs,0)
  let checks=0
  const done=await resumeTurns(dir,stopped,signal,noop,never,async()=>{checks++;return passed()})
  assert.equal(checks,1)
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,0)
  await assert.rejects(resumeTurns(dir,done,signal,noop,never,passed),/无需续作/)
})

test('an unfinished repair continues with the original failure and is not counted again',async t=>{
  const {dir,g,author,events,ledger}=setup(t)
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    if(req.prompt.includes('missing firstAction'))throw Error('network down')
    return author(req)
  },async()=>{throw Error('missing firstAction')}),/network down/)
  const blocked=readGame(dir)
  assert.equal(blocked.status,'blocked')
  assert.equal(blocked.run.repairs,1)
  const saved=ledger()
  await assert.rejects(resumeCheck(dir,blocked,signal,noop,never,passed),/返修尚未完成.*resume/)
  assert.deepEqual(ledger(),saved)
  const calls:Request[]=[]
  let checks=0
  await assert.rejects(resumeTurns(dir,blocked,signal,noop,async req=>{
    calls.push(req)
    return author(req)
  },async()=>{checks++;throw Error('still broken')}),/still broken/)
  assert.equal(calls.length,1)
  assert.equal(calls[0].thread,a)
  assert.equal(calls[0].cwd,join(dir,'work'))
  assert.match(calls[0].prompt,/^This round may already have been partly carried out[\s\S]*Fix the following acceptance issues within the original integration scope[^\n]*\nThe logs and screenshots of this acceptance run are in loopit\/\.screenshots\/failed-1\/[^\n]*\n\nmissing firstAction$/)
  assert.equal(checks,1)
  const failed=readGame(dir)
  assert.equal(failed.status,'failed')
  assert.equal(failed.run.repairs,1)
  // Continuing the repair was this command's one turn. The failure after it waits for the next command.
  assert.equal(events().filter(e=>e.action==='repair-started').length,1)
  assert.deepEqual(resumePoint(dir,failed),{step:'recheck',resumed:undefined})
  assert.ok(!existsSync(join(dir,'current')))
})

test('every resume rechecks first and sends at most one more repair, each with its own snapshot, reason and report',async t=>{
  const {dir,g,author,events}=setup(t)
  const notes=join(dir,'work','loopit','NOTES.md'), run=join(dir,'runs',g.run.runId)
  const prompts:string[]=[]
  let checks=0
  const engine=async(req:Request)=>{
    if(req.prompt.includes('Fix the following acceptance issues within the original integration scope')){
      prompts.push(req.prompt)
      writeFileSync(notes,'repair '+prompts.length)
      return {...await author(req),result:'report '+prompts.length}
    }
    if(req.phase==='integrate')writeFileSync(notes,'integrated')
    return author(req)
  }
  const fails=async():Promise<never>=>{
    checks++
    if(checks===3)throw new RoomCheckError('problem 3','excerpt 3')
    throw Error('problem '+checks)
  }
  await assert.rejects(runTurns(dir,g,signal,noop,engine,fails),/problem 2/)
  removeDraft(t,g.draft)
  assert.equal(prompts.length,1)
  // The next two commands: one local check, one repair, one local check, then a stop again.
  for(const n of [2,3]){
    await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,engine,fails),new RegExp('problem '+n*2))
    const g=readGame(dir)
    assert.equal(g.status,'failed')
    assert.equal(g.run.repairs,n)
    assert.equal(prompts.length,n)
    assert.equal(checks,n*2)
  }
  assert.match(prompts[0],/\nproblem 1$/)
  assert.match(prompts[1],/\nproblem 3\n\nError excerpt from the official room check[^\n]*\nexcerpt 3$/)
  assert.match(prompts[2],/\nproblem 5$/)
  assert.deepEqual(['repair.md','repair-2.md','repair-3.md'].map(f=>readFileSync(join(run,f),'utf8')),['report 1','report 2','report 3'])
  assert.deepEqual(['repair-detail.md','repair-detail-2.md','repair-detail-3.md'].map(f=>existsSync(join(run,f))),[false,true,false])
  assert.deepEqual(snapshots(dir),['repair-1','repair-2','repair-3'])
  assert.deepEqual(snapshots(dir).map(s=>readFileSync(join(dir,'snapshots',s,'loopit/NOTES.md'),'utf8')),['integrated','repair 1','repair 2'])
  assert.deepEqual(events().filter(e=>e.action==='repair-started').map(e=>e.repairs),[1,2,3])
  // A build that passes now is signed without another turn.
  const done=await resumeTurns(dir,readGame(dir),signal,noop,never,passed)
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,3)
})

test('a local problem after a repair waits for a recheck without starting another repair',async t=>{
  const {dir,g,author}=setup(t)
  let checks=0
  await assert.rejects(runTurns(dir,g,signal,noop,author,async()=>{
    if(++checks===1)throw Error('build failed')
    throw new SetupError('依赖下载失败')
  }),SetupError)
  removeDraft(t,g.draft)
  assert.equal(readGame(dir).status,'failed')
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,async()=>{throw new SetupError('依赖下载失败')}),SetupError)
  assert.equal(readGame(dir).run.repairs,1)
  assert.deepEqual(snapshots(dir),['repair-1'])
  assert.equal((await resumeCheck(dir,readGame(dir),signal,noop,never,passed)).status,'ready')
})

test('an interrupted repair keeps the snapshot from before it, and a restored copy is announced to the next repair',async t=>{
  const {dir,g,author,stop,events}=setup(t)
  const file=join(dir,'work','loopit','NOTES.md'), halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    if(req.prompt.includes('Fix the following acceptance issues within the original integration scope')){
      writeFileSync(file,'half repaired')
      return halt.now()
    }
    if(req.phase==='integrate')writeFileSync(file,'integrated')
    return author(req)
  },async()=>{throw Error('missing firstAction')}),/任务已停止/)
  removeDraft(t,g.draft)
  const kept=()=>readFileSync(join(dir,'snapshots/repair-1/loopit/NOTES.md'),'utf8')
  assert.equal(kept(),'integrated')
  const calls:Request[]=[]
  const engine=async(req:Request)=>{calls.push(req);return author(req)}
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,engine,async()=>{throw Error('still broken')}),/still broken/)
  assert.equal(kept(),'integrated')
  assert.doesNotMatch(calls[0].prompt,/snapshot/)
  assert.deepEqual(restoreSnapshot(dir,readGame(dir)),{snapshot:'repair-1',replaced:'replaced-1'})
  assert.equal(readFileSync(file,'utf8'),'integrated')
  const restored=readGame(dir)
  assert.deepEqual([restored.status,restored.problem,restored.run.repairs,restored.run.restored],['integrating',undefined,1,'repair-1'])
  assert.equal(events().at(-1).action,'restored')
  assert.deepEqual(resumePoint(dir,restored),{step:'recheck',resumed:undefined})
  await assert.rejects(resumeTurns(dir,restored,signal,noop,engine,async()=>{throw Error('as before')}),/as before/)
  assert.match(calls[1].prompt,/The current directory has been switched back to an earlier snapshot \(repair-1\)[^\n]*\nThe logs and screenshots of this acceptance run are in loopit\/\.screenshots\/failed-3\/[^\n]*\n\nas before$/)
  assert.equal(readGame(dir).run.restored,undefined)
  assert.deepEqual(snapshots(dir),['repair-1','repair-2','replaced-1'])
})

test('an interrupted final check reruns once the repair is on disk',async t=>{
  const {dir,g,author}=setup(t)
  const checking=new AbortController()
  let checks=0
  await assert.rejects(runTurns(dir,g,checking.signal,noop,author,async()=>{
    if(++checks===1)throw Error('missing firstAction')
    checking.abort()
    throw Error('任务已停止')
  }),/任务已停止/)
  assert.equal(readGame(dir).status,'interrupted')
  assert.equal(readGame(dir).run.repairs,1)
  const done=await resumeTurns(dir,readGame(dir),signal,noop,never,async()=>{checks++;return passed()})
  assert.equal(checks,3)
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,1)
})

test('a review that could not be watched is not resumed',async t=>{
  const {dir,g,ledger}=setup(t)
  await assert.rejects(runTurns(dir,g,signal,noop,blind,passed),/测评无法观看/)
  removeDraft(t,g.draft)
  const before=ledger()
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/不再续作.*测评无法观看/)
  assert.deepEqual(ledger(),before)
})

test('a stop right after an unwatchable report still ends without a prototype',async t=>{
  const {dir,g,stop}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    const reply=await blind(req)
    try{halt.now()}catch{}
    return reply
  },passed),/aborted/)
  removeDraft(t,g.draft)
  assert.equal(readGame(dir).status,'interrupted')
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/测评无法观看/)
  assert.equal(readGame(dir).status,'blocked')
  assert.ok(!existsSync(join(dir,'prototype')))
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/不再续作/)
})

test('resume never replaces the original draft or opens a second session over it',async t=>{
  {
    // An empty draft without a session was never handed over, so the first turn starts normally.
    const {dir,g,author}=setup(t)
    openDraft(dir,g)
    removeDraft(t,g.draft)
    const calls:Request[]=[]
    const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed)
    assert.equal(calls[0].thread,undefined)
    assert.equal(calls[0].cwd,g.draft)
    assert.equal(calls[0].prompt,opening)
    assert.equal(done.status,'ready')
  }
  {
    const {dir,g,ledger}=setup(t)
    openDraft(dir,g)
    removeDraft(t,g.draft)
    writeFileSync(join(instructions(dir,g).work,'index.html'),html)
    const before=ledger()
    await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/没有会话记录/)
    assert.deepEqual(ledger(),before)
  }
  {
    const {dir,g}=setup(t)
    openDraft(dir,g)
    bind(g,a)
    logState(dir,g,'session')
    const draft=g.draft!
    rmSync(dirname(draft),{recursive:true})
    await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/首轮工作区缺失/)
    assert.ok(!existsSync(dirname(draft)))
    assert.equal(readGame(dir).draft,draft)
  }
})

test('a seal or work copy left by a crash is adopted only when identical',async t=>{
  for(const changed of [false,true]){
    const {dir,g,author}=setup(t)
    openDraft(dir,g)
    removeDraft(t,g.draft)
    bind(g,a)
    logState(dir,g,'session')
    const draft=instructions(dir,g).work
    writeFileSync(join(draft,'index.html'),html)
    mkdirSync(join(dir,'runs',g.run.runId),{recursive:true})
    writeFileSync(join(dir,'runs',g.run.runId,'create.md'),'ok')
    noteViewing(join(dir,'runs',g.run.runId,'review.jsonl'),{tool:'review_watch',frames:3,from:0,to:30,duration:80})
    // The rename landed, the ledger did not.
    copySource(draft,join(dir,'prototype'))
    if(changed)writeFileSync(join(dir,'prototype','index.html'),'<p>other</p>')
    const calls:Request[]=[]
    const result=resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed)
    if(changed){
      await assert.rejects(result,/原型已存在，拒绝覆盖/)
      assert.equal(readGame(dir).status,'blocked')
      assert.equal(readFileSync(join(dir,'prototype','index.html'),'utf8'),'<p>other</p>')
      await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/不再续作/)
      continue
    }
    const done=await result
    assert.deepEqual(calls.map(c=>c.phase),['integrate'])
    assert.equal(done.prototype?.digest,digestSource(join(dir,'prototype')))
    assert.equal(done.status,'ready')
  }
  for(const changed of [false,true]){
    const {dir,g,author}=setup(t)
    openDraft(dir,g)
    removeDraft(t,g.draft)
    bind(g,a)
    writeFileSync(join(instructions(dir,g).work,'index.html'),html)
    savePrototype(dir,g)
    const sealed=readFileSync(join(dir,'game.json'))
    integrate(dir,g)
    // The copy landed, the ledger did not.
    writeFileSync(join(dir,'game.json'),sealed)
    if(changed)writeFileSync(join(dir,'work','loopit','notes.md'),'local edit')
    const calls:Request[]=[]
    const result=resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed)
    if(changed){
      await assert.rejects(result,/拒绝覆盖/)
      assert.equal(readFileSync(join(dir,'work','loopit','notes.md'),'utf8'),'local edit')
      assert.equal(calls.length,0)
      continue
    }
    const done=await result
    assert.equal(calls.length,1)
    assert.equal(calls[0].prompt,integration)
    assert.equal(done.status,'ready')
  }
})

const merged=readFileSync(join(repo,'method/prompts/merged.md'),'utf8').trim().replace('{{review_url}}',link)
test('a merged production that never reached a session starts on its untouched foundation, a touched one is refused',async t=>{
  const {dir,g,author}=setup(t,{merged:true})
  // The launcher failed before it reported a session.
  await assert.rejects(runTurns(dir,g,signal,noop,async()=>{throw Error('launcher down')},passed),/launcher down/)
  const draft=g.draft!
  removeDraft(t,draft)
  assert.equal(readGame(dir).threadId,undefined)
  assert.equal(digestSource(join(draft,'loopit')),foundationDigest())
  assert.ok(canResume(dir,readGame(dir)))
  const component=join(draft,'loopit/src/Game.tsx'), original=readFileSync(component)
  writeFileSync(component,'// edited')
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/没有会话记录/)
  writeFileSync(component,original)
  writeFileSync(join(draft,'stray.txt'),'x')
  assert.ok(!canResume(dir,readGame(dir)))
  rmSync(join(draft,'stray.txt'))
  const calls:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread,c.resumed,c.cwd,c.prompt]),[['create',undefined,false,draft,merged]])
  assert.equal(done.status,'ready')
})
test('a merged production continues from the turn, the seal or the check it stopped at',async t=>{
  const {dir,g,stop,ledger}=setup(t,{merged:true})
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    req.onThread(a)
    watch(req)
    writeFileSync(join(req.cwd,'loopit','README.md'),'half')
    return halt.now()
  },passed),/任务已停止/)
  const draft=g.draft!
  removeDraft(t,draft)
  // Ctrl+C lands as the round completes: its report is on disk, the seal has not run.
  const sealing=new AbortController(), calls:Request[]=[]
  await assert.rejects(resumeTurns(dir,readGame(dir),sealing.signal,noop,async req=>{
    calls.push(req)
    req.onThread(a)
    assert.equal(readFileSync(join(req.cwd,'loopit','README.md'),'utf8'),'half')
    writeFileSync(join(req.cwd,'loopit','README.md'),'whole')
    sealing.abort()
    return {id:a,result:'ok',tokens:undefined}
  },passed),/aborted/)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread,c.resumed,c.cwd]),[['create',a,true,draft]])
  assert.ok(continued(calls[0],merged))
  // The finished round is never sent again: seal, copy and check run on this machine.
  const checking=stop()
  await assert.rejects(resumeTurns(dir,readGame(dir),checking.signal,noop,never,async()=>checking.now()),/任务已停止/)
  const stopped=readGame(dir)
  assert.deepEqual([stopped.status,stopped.run.phase,stopped.run.repairs],['interrupted','integrate',0])
  assert.ok(ledger().includes('"merged": true'))
  // check accepts it too, since round one already was the integration.
  const done=await resumeCheck(dir,stopped,signal,noop,never,passed)
  assert.equal(done.status,'ready')
  assert.equal(readFileSync(join(dir,'current','README.md'),'utf8'),'whole')
})
test('a merged production that failed after its repair is checked again, then repaired once more in the same session',async t=>{
  const {dir,g,author}=setup(t,{merged:true})
  const deliver=async(req:Request)=>{
    const reply=await author(req)
    writeFileSync(join(req.cwd,'loopit','README.md'),req.thread?'repair '+readGame(dir).run.repairs:'made')
    return reply
  }
  await assert.rejects(runTurns(dir,g,signal,noop,deliver,async()=>{throw Error('still broken')}),/still broken/)
  assert.deepEqual([readGame(dir).status,readGame(dir).run.repairs],['failed',1])
  const calls:Request[]=[]
  let checks=0
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return deliver(req)},async()=>{
    if(++checks===1)throw Error('needs one more')
    return passed()
  })
  assert.deepEqual(calls.map(c=>[c.phase,c.thread,c.cwd]),[['integrate',a,join(dir,'work')]])
  assert.match(calls[0].prompt,/needs one more/)
  assert.deepEqual([done.status,done.run.repairs],['ready',2])
  const kept=(name:string)=>readFileSync(join(dir,name,'README.md'),'utf8')
  assert.deepEqual([kept('snapshots/repair-1/loopit'),kept('snapshots/repair-2/loopit'),kept('current')],['made','repair 1','repair 2'])
})

const b='bb000000-1234-1234-1234-123456789abc'
test('freshSession before foundation clears half-finished draft and restarts round one in a new session',async t=>{
  const {dir,g,events,stop}=setup(t)
  const halt=stop()
  let oldDraft=''
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    req.onThread(a)
    oldDraft=req.cwd
    watch(req)
    writeFileSync(join(req.cwd,'half.js'),'// half')
    return halt.now()
  },passed),/任务已停止/)
  removeDraft(t,oldDraft)
  assert.ok(existsSync(join(oldDraft,'half.js')))
  const calls:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    calls.push(req)
    req.onThread(b)
    if(req.phase==='create'){
      assert.ok(!existsSync(join(req.cwd,'half.js')),'半成品草稿应已清理')
      watch(req)
      writeFileSync(join(req.cwd,'index.html'),html)
    }
    return {id:b,result:'ok',tokens:undefined}
  },passed,undefined,true)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread,c.resumed,c.handoff]),[['create',undefined,false,false],['integrate',b,false,false]])
  assert.equal(calls[0].prompt,opening,'重开首轮应发完整首轮提示词而非续作前缀')
  assert.equal(done.status,'ready')
  assert.equal(done.threadId,b)
  assert.equal(done.handoff,undefined)
  assert.ok(events().some(e=>e.action==='session-reset'))
})

test('freshSession after foundation preserves workspace, hands off integrate to a new session, and survives a failed handoff start',async t=>{
  const {dir,g,events,stop}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    req.onThread(a)
    if(req.phase==='create'){
      watch(req)
      writeFileSync(join(req.cwd,'index.html'),html)
      return {id:a,result:'ok',tokens:undefined}
    }
    writeFileSync(join(req.cwd,'loopit','partial.ts'),'// kept work')
    return halt.now()
  },passed),/任务已停止/)
  assert.equal(readGame(dir).run.phase,'integrate')
  // 首次换会话因暂无可用槽位失败在启动前：handoff 标记落盘，下次普通 resume 也能安全接手。
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,async()=>{
    throw Error('Claude 回合未完成 Auto-pick failed: No eligible slot available')
  },passed,undefined,true),/No eligible slot/)
  const waiting=readGame(dir)
  assert.deepEqual([waiting.threadId,waiting.handoff],[undefined,true])
  const calls:Request[]=[]
  const done=await resumeTurns(dir,waiting,signal,noop,async req=>{
    calls.push(req)
    assert.equal(brief(req).includes('loopit/'),true)
    assert.equal(readFileSync(join(req.cwd,'loopit','partial.ts'),'utf8'),'// kept work')
    req.onThread(b)
    return {id:b,result:'ok',tokens:undefined}
  },passed)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread,c.resumed,c.handoff]),[['integrate',undefined,false,true]])
  assert.ok(continued(calls[0],integration))
  assert.equal(done.status,'ready')
  assert.equal(done.threadId,b)
  assert.equal(done.handoff,undefined)
  assert.ok(events().some(e=>e.action==='session-reset'))
})

test('freshSession during repair preserves workspace and repair count under a new session',async t=>{
  const {dir,g,author,stop}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    if(req.phase==='integrate' && readGame(dir).run.repairs>0){
      writeFileSync(join(req.cwd,'loopit','fixing.ts'),'// repair wip')
      return halt.now()
    }
    return author(req)
  },async()=>{throw Error('check failed')}),/任务已停止/)
  assert.equal(readGame(dir).run.repairs,1)
  const calls:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    calls.push(req)
    assert.equal(readFileSync(join(req.cwd,'loopit','fixing.ts'),'utf8'),'// repair wip')
    req.onThread(b)
    return {id:b,result:'ok',tokens:undefined}
  },passed,undefined,true)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread,c.handoff]),[['integrate',undefined,true]])
  assert.match(calls[0].prompt,/check failed/)
  assert.deepEqual([done.status,done.threadId,done.run.repairs],['ready',b,1])
})
