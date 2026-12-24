import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { bind, create, instructions, integrate, savePrototype } from '../workshop/game.ts'
import { openDraft } from '../workshop/workspace.ts'
import { codexArgs, resumeCheck, runTurns, type Request } from '../workshop/codex.ts'
import { canResume, resumePoint, resumeTurns } from '../workshop/resume.ts'
import { RoomCheckError } from '../workshop/roomCheck.ts'
import { SetupError } from '../workshop/runtime.ts'
import { restoreSnapshot, snapshots } from '../workshop/snapshot.ts'
import { copySource, digestSource, gamePath, repo, sha, writeJSON } from '../workshop/files.ts'
import { checkHash, evidenceOf, logState, readGame, readMethod, type Game } from '../workshop/ledger.ts'
import { noteViewing } from '../review/record.ts'

const a='ab000000-1234-1234-1234-123456789abc'
const actor={model:'test-model',effort:'high'}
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

function setup(t:TestContext,multiplayer=false){
  const root=mkdtempSync(join(tmpdir(),'Content_RSI_v4-resume-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const g=create(root,link,actor,{id:'sample',localOnly:true,multiplayer})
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
  assert.deepEqual(calls.map(c=>c.compact),[false,true])
  // Frames seen before the stop count. Both turns keep the same viewer and record.
  for(const c of calls)assert.deepEqual(c.review,{url:link,record:join(dir,'runs',g.run.runId,'review.jsonl')})
  // The real argument builder must accept both: round one may only go back to its own session.
  const notes=calls.map(c=>codexArgs(c.cwd,c.actor,c.thread,c.phase,c.images,c.resumed))
  assert.deepEqual(notes[0].slice(-3),['resume',a,'-'])
  assert.doesNotMatch(notes[0].find(s=>s.startsWith('developer_instructions='))!,/1214|loopit|底座|接入|INTEGRATION/i)
  assert.equal(calls[0].cwd,draft)
  assert.ok(continued(calls[0],opening))
  assert.doesNotMatch(calls[0].prompt,/1214|loopit|底座/i)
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

// The acceptance code digest is a record. It never decides whether work may go on.
function recorded(dir:string,g:Game,patch:{checksHash?:string,foundationHash?:string}){
  const old={...readMethod(dir,g.run.methodId),...patch}
  writeJSON(join(dir,'method.json'),old)
  g.run.methodId=sha(JSON.stringify(old))
  logState(dir,g,'started')
  return old
}
test('a production recorded under any other acceptance code resumes and rechecks under the current one',async t=>{
  const checksHash='0123456789abcdef'.repeat(4)
  assert.notEqual(checksHash,checkHash())
  {
    const {dir,g,author}=setup(t)
    recorded(dir,g,{checksHash})
    await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
      if(req.thread)throw Error('integration dropped')
      return author(req)
    },passed),/integration dropped/)
    removeDraft(t,g.draft)
    const done=await resumeTurns(dir,readGame(dir),signal,noop,author,passed)
    assert.equal(done.status,'ready')
    assert.equal(done.current!.methodId,g.run.methodId)
    // The method keeps the digest it was recorded with, and the log names both.
    assert.equal(readMethod(dir,done.run.methodId).checksHash,checksHash)
    assert.ok(readFileSync(join(dir,'runs',g.run.runId,'events.jsonl'),'utf8')
      .includes('验收代码在建档后有更新（01234567 → '+checkHash().slice(0,8)+'），按当前验收核对'))
  }
  const {dir,g,author}=setup(t)
  recorded(dir,g,{checksHash})
  await assert.rejects(runTurns(dir,g,signal,noop,author,async()=>{throw Error('zh-CN 仍有键盘或鼠标引导')}),/键盘或鼠标引导/)
  assert.equal(readGame(dir).run.repairs,1)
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
  assert.equal(calls[0].compact,true)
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
  // A continued integration keeps the work it already did in context.
  assert.equal(again[0].compact,false)
  assert.equal(done.status,'ready')
  assert.equal(readFileSync(join(dir,'current','README.md'),'utf8'),'partial')
})

test('an interrupted multiplayer round continues in work/, and a finished one is never sent again',async t=>{
  const {dir,g,author,stop,events}=setup(t,true)
  const wanted=readFileSync(join(repo,'method/prompts/multiplayer.md'),'utf8').trim()
  const work=join(dir,'work'), halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    if(req.phase==='create')return author(req)
    writeFileSync(join(req.cwd,'lan.mjs'),'half')
    return halt.now()
  },passed),/任务已停止/)
  assert.equal(readGame(dir).run.phase,'multiplayer')
  await assert.rejects(resumeCheck(dir,readGame(dir),signal,noop,never,passed),/接入回合已完成/)
  // The round finishes, but its output occupies the folder reserved for the foundation.
  const second:Request[]=[]
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    second.push(req)
    assert.equal(readFileSync(join(req.cwd,'lan.mjs'),'utf8'),'half')
    mkdirSync(join(req.cwd,'loopit'))
    writeFileSync(join(req.cwd,'loopit','own.txt'),'mine')
    return author(req)
  },passed),/预留的 loopit/)
  assert.deepEqual(second.map(c=>[c.phase,c.cwd,c.resumed,c.compact]),[['multiplayer',work,true,false]])
  assert.ok(continued(second[0],wanted))
  assert.equal(readFileSync(join(work,'loopit','own.txt'),'utf8'),'mine')
  // Moved aside, integration starts fresh without repeating the multiplayer round.
  rmSync(join(work,'loopit'),{recursive:true})
  const last:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{last.push(req);return author(req)},passed)
  assert.deepEqual(last.map(c=>[c.phase,c.cwd,c.resumed,c.compact]),[['integrate',work,false,true]])
  assert.equal(last[0].prompt,integration)
  assert.equal(done.status,'ready')
  assert.equal(events().filter(e=>e.action==='multiplayer').length,1)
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
  assert.match(calls[0].prompt,/^本轮此前可能已部分执行[\s\S]*在原接入范围内修复[^\n]*\nmissing firstAction$/)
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
    if(req.prompt.includes('在原接入范围内修复')){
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
  assert.match(prompts[1],/\nproblem 3\n\n官方房间检查的报错摘录[^\n]*\nexcerpt 3$/)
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
    if(req.prompt.includes('在原接入范围内修复')){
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
  assert.doesNotMatch(calls[0].prompt,/快照/)
  assert.deepEqual(restoreSnapshot(dir,readGame(dir)),{snapshot:'repair-1',replaced:'replaced-1'})
  assert.equal(readFileSync(file,'utf8'),'integrated')
  const restored=readGame(dir)
  assert.deepEqual([restored.status,restored.problem,restored.run.repairs,restored.run.restored],['integrating',undefined,1,'repair-1'])
  assert.equal(events().at(-1).action,'restored')
  assert.deepEqual(resumePoint(dir,restored),{step:'recheck',resumed:undefined})
  await assert.rejects(resumeTurns(dir,restored,signal,noop,engine,async()=>{throw Error('as before')}),/as before/)
  assert.match(calls[1].prompt,/当前目录已换回先前的快照（repair-1）[^\n]*\nas before$/)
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

test('a changed foundation stops resume before any dispatch, also after integration',async t=>{
  const foundationHash='f'.repeat(64)
  {
    const {dir,g,ledger}=setup(t)
    recorded(dir,g,{foundationHash})
    const before=ledger()
    assert.ok(!canResume(dir,readGame(dir)))
    await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/1214 底座已变化/)
    assert.deepEqual(ledger(),before)
    assert.equal(readGame(dir).draft,undefined)
  }
  // Such a build can never be signed, so an unfinished integration or a failed one is not continued either.
  for(const drop of [true,false]){
    const {dir,g,ledger,author}=setup(t)
    await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
      if(drop && req.thread)throw Error('integration dropped')
      return author(req)
    },async()=>{throw Error('build failed')}))
    removeDraft(t,g.draft)
    recorded(dir,g,{foundationHash})
    const before=ledger()
    await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed),/1214 底座已变化/)
    assert.deepEqual(ledger(),before)
  }
})
