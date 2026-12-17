import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { bind, create, instructions, integrate, savePrototype } from '../workshop/game.ts'
import { openDraft } from '../workshop/workspace.ts'
import { codexArgs, resumeCheck, runTurns, type Request } from '../workshop/codex.ts'
import { resumeTurns } from '../workshop/resume.ts'
import { copySource, digestSource, gamePath, repo, sha, writeJSON } from '../workshop/files.ts'
import { logState, readGame, readMethod } from '../workshop/ledger.ts'
import { noteViewing } from '../review/record.ts'

const a='ab000000-1234-1234-1234-123456789abc'
const actor={model:'test-model',effort:'high'}
const link='https://example.org/review'
const html='<button>Tap</button><script>document.querySelector("button").onclick=e=>e.target.innerText="ok"</script>'
const signal=new AbortController().signal
const noop=()=>{}
async function accept(){}
async function passed(){return {core:'verified',action:'tap',steps:1,touch:'single'} as const}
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

function setup(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'Content_RSI_v4-resume-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const g=create(root,link,actor,{id:'sample',localOnly:true})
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
  },passed,accept),/任务已停止/)
  removeDraft(t,draft)
  const stopped=readGame(dir)
  assert.equal(stopped.status,'interrupted')
  assert.equal(stopped.threadId,a)
  await assert.rejects(runTurns(dir,stopped,signal,noop,never,passed,accept),/resume/)
  const calls:Request[]=[]
  const done=await resumeTurns(dir,stopped,signal,noop,async req=>{
    calls.push(req)
    req.onThread(a)
    if(req.phase==='create'){
      assert.equal(readFileSync(join(req.cwd,'index.html'),'utf8'),'<p>half</p>')
      writeFileSync(join(req.cwd,'index.html'),html)
    }
    return {id:a,result:'ok',tokens:{input_tokens:5,output_tokens:1}}
  },passed,accept)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread]),[['create',a],['integrate',a]])
  assert.deepEqual(calls.map(c=>c.resumed),[true,false])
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

test('finished turns are skipped and an unfinished integration continues in work/',async t=>{
  const {dir,g,author,stop}=setup(t)
  const sealing=stop()
  await assert.rejects(runTurns(dir,g,sealing.signal,noop,author,passed,async()=>sealing.now()),/任务已停止/)
  removeDraft(t,g.draft)
  assert.equal(readGame(dir).status,'interrupted')
  const calls:Request[]=[]
  const joining=stop()
  await assert.rejects(resumeTurns(dir,readGame(dir),joining.signal,noop,async req=>{
    calls.push(req)
    req.onThread(a)
    writeFileSync(join(req.cwd,'loopit','README.md'),'partial')
    return joining.now()
  },passed,accept),/任务已停止/)
  assert.deepEqual(calls.map(c=>c.phase),['integrate'])
  assert.equal(calls[0].prompt,integration)
  assert.equal(readGame(dir).status,'interrupted')
  const again:Request[]=[]
  const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{
    again.push(req)
    assert.equal(readFileSync(join(req.cwd,'loopit','README.md'),'utf8'),'partial')
    return author(req)
  },passed,accept)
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
  await assert.rejects(runTurns(dir,g,checking.signal,noop,author,async()=>checking.now(),accept),/任务已停止/)
  const stopped=readGame(dir)
  assert.equal(stopped.status,'interrupted')
  assert.equal(stopped.run.repairs,0)
  let checks=0
  const done=await resumeTurns(dir,stopped,signal,noop,never,async()=>{checks++;return passed()},accept)
  assert.equal(checks,1)
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,0)
  await assert.rejects(resumeTurns(dir,done,signal,noop,never,passed,accept),/无需续作/)
})

test('an unfinished repair continues with the original failure and the count stays at one',async t=>{
  const {dir,g,author,events,ledger}=setup(t)
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    if(req.prompt.includes('missing firstAction'))throw Error('network down')
    return author(req)
  },async()=>{throw Error('missing firstAction')},accept),/network down/)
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
  },async()=>{checks++;throw Error('still broken')},accept),/still broken/)
  assert.equal(calls.length,1)
  assert.equal(calls[0].thread,a)
  assert.equal(calls[0].cwd,join(dir,'work'))
  assert.match(calls[0].prompt,/^本轮此前可能已部分执行[\s\S]*在原接入范围内修复[^\n]*\nmissing firstAction$/)
  assert.equal(checks,1)
  const failed=readGame(dir)
  assert.equal(failed.status,'failed')
  assert.equal(failed.run.repairs,1)
  const before=ledger()
  await assert.rejects(resumeTurns(dir,failed,signal,noop,never,passed,accept),/返修次数已用完.*still broken/)
  assert.deepEqual(ledger(),before)
  assert.equal(events().filter(e=>e.action==='repair-started').length,1)
  assert.ok(!existsSync(join(dir,'current')))
})

test('an interrupted final check reruns once the repair is on disk',async t=>{
  const {dir,g,author}=setup(t)
  const checking=new AbortController()
  let checks=0
  await assert.rejects(runTurns(dir,g,checking.signal,noop,author,async()=>{
    if(++checks===1)throw Error('missing firstAction')
    checking.abort()
    throw Error('任务已停止')
  },accept),/任务已停止/)
  assert.equal(readGame(dir).status,'interrupted')
  assert.equal(readGame(dir).run.repairs,1)
  const done=await resumeTurns(dir,readGame(dir),signal,noop,never,async()=>{checks++;return passed()},accept)
  assert.equal(checks,3)
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,1)
})

test('a review that could not be watched is not resumed',async t=>{
  const {dir,g,ledger}=setup(t)
  await assert.rejects(runTurns(dir,g,signal,noop,blind,passed,accept),/测评无法观看/)
  removeDraft(t,g.draft)
  const before=ledger()
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed,accept),/不再续作.*测评无法观看/)
  assert.deepEqual(ledger(),before)
})

test('a stop right after an unwatchable report still ends without a prototype',async t=>{
  const {dir,g,stop}=setup(t)
  const halt=stop()
  await assert.rejects(runTurns(dir,g,halt.signal,noop,async req=>{
    const reply=await blind(req)
    try{halt.now()}catch{}
    return reply
  },passed,accept),/aborted/)
  removeDraft(t,g.draft)
  assert.equal(readGame(dir).status,'interrupted')
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed,async()=>{throw Error('不应封存')}),/测评无法观看/)
  assert.equal(readGame(dir).status,'blocked')
  assert.ok(!existsSync(join(dir,'prototype')))
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed,accept),/不再续作/)
})

test('resume never replaces the original draft or opens a second session over it',async t=>{
  {
    // An empty draft without a session was never handed over, so the first turn starts normally.
    const {dir,g,author}=setup(t)
    openDraft(dir,g)
    removeDraft(t,g.draft)
    const calls:Request[]=[]
    const done=await resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed,accept)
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
    await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed,accept),/没有会话记录/)
    assert.deepEqual(ledger(),before)
  }
  {
    const {dir,g}=setup(t)
    openDraft(dir,g)
    bind(g,a)
    logState(dir,g,'session')
    const draft=g.draft!
    rmSync(dirname(draft),{recursive:true})
    await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed,accept),/首轮工作区缺失/)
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
    // Like a round one from before the viewing record: no record, so no frame check.
    // The rename landed, the ledger did not.
    copySource(draft,join(dir,'prototype'))
    if(changed)writeFileSync(join(dir,'prototype','index.html'),'<p>other</p>')
    const calls:Request[]=[]
    const result=resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed,accept)
    if(changed){
      await assert.rejects(result,/原型已存在，拒绝覆盖/)
      assert.equal(readGame(dir).status,'blocked')
      assert.equal(readFileSync(join(dir,'prototype','index.html'),'utf8'),'<p>other</p>')
      await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed,accept),/不再续作/)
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
    await savePrototype(dir,g,signal,accept)
    const sealed=readFileSync(join(dir,'game.json'))
    integrate(dir,g)
    // The copy landed, the ledger did not.
    writeFileSync(join(dir,'game.json'),sealed)
    if(changed)writeFileSync(join(dir,'work','loopit','notes.md'),'local edit')
    const calls:Request[]=[]
    const result=resumeTurns(dir,readGame(dir),signal,noop,async req=>{calls.push(req);return author(req)},passed,accept)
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

test('a changed acceptance method stops resume before any dispatch',async t=>{
  const {dir,g,ledger}=setup(t)
  const stale={...readMethod(dir,g.run.methodId),checksHash:'stale'}
  writeJSON(join(dir,'method.json'),stale)
  g.run.methodId=sha(JSON.stringify(stale))
  logState(dir,g,'started')
  const before=ledger()
  await assert.rejects(resumeTurns(dir,readGame(dir),signal,noop,never,passed,accept),/验收方法已变化/)
  assert.deepEqual(ledger(),before)
  assert.equal(readGame(dir).draft,undefined)
})
