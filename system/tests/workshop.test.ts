import './drafts.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { addFoundation, bind, create, check, instructions, integrate, savePrototype, reviewLink } from '../workshop/game.ts'
import { preview } from '../workshop/preview.ts'
import { openDraft } from '../workshop/workspace.ts'
import { copySource, digestSource, gamePath, newGameId, nextGameId, repo, validGame, withLock, writeJSON } from '../workshop/files.ts'
import { assertPinned } from '../workshop/foundation.ts'
import { checkHash, evidenceOf, heldReason, readGame, readMethod, recoverSwitch, type Evidence } from '../workshop/ledger.ts'
import { brief, type Request } from '../workshop/opus.ts'
import { resumeCheck, runTurns } from '../workshop/produce.ts'
import { SetupError, late } from '../workshop/runtime.ts'
import { RoomCheckError } from '../workshop/roomCheck.ts'
import { noteViewing } from '../review/record.ts'

const a='ab000000-1234-1234-1234-123456789abc'
const b='ab000000-1234-1234-1234-123456789def'
const actor={model:'claude-test',effort:'high'}
const link='https://example.org/review'
const html='<button>Tap</button><script>document.querySelector("button").onclick=e=>e.target.innerText="ok"</script>'
const signal=new AbortController().signal
const noop=()=>{}
// Words that belong to the integration round. Round one must not see any of them.
const closed=/1214|loopit|foundation|integrat/i
const verified:Evidence={core:'verified',action:'tap',steps:1}
// What the viewer writes when frames of the review went back to the session.
const watch=(req:Request)=>noteViewing(req.review!.record,{tool:'review_watch',frames:4,from:0,to:40,duration:95})
async function passed(){return verified}
function setup(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'Content_RSI_v4-unit-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const g=create(root,link,actor,{id:'sample'})
  const dir=gamePath(root,g.gameId)
  const work=join(dir,'work')
  const events=()=>readFileSync(join(dir,'runs.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
  const open=()=>{
    openDraft(dir,g)
    bind(g,a)
    const draft=instructions(dir,g).work
    writeFileSync(join(draft,'index.html'),html)
    return draft
  }
  t.after(()=>{
    if(g.draft)rmSync(dirname(g.draft),{recursive:true,force:true})
  })
  function first(){
    open()
    savePrototype(dir,g)
  }
  async function author(req:Request){
    req.onThread(a)
    if(!req.thread){
      watch(req)
      writeFileSync(join(req.cwd,'index.html'),html)
    }
    return {id:a,result:'ok',tokens:undefined}
  }
  const ledger=()=>readFileSync(join(dir,'runs',g.run.runId,'events.jsonl'),'utf8')
  return {root,g,dir,work,events,open,first,author,ledger}
}
test('dated game directories use local month and day, four digits and no zero ID',t=>{
  const {root}=setup(t)
  for(const id of ['game_0101_0001','game_0229_0001','game_0430_0009','game_1231_9999']){
    assert.ok(newGameId.test(id))
    assert.ok(validGame.test(id))
  }
  for(const id of ['game_0001_0001','game_0132_0001','game_0230_0001','game_0431_0001','game_1301_0001','game_1214_0000','game_1214_001','game_1214_10000']){
    assert.ok(!newGameId.test(id))
    assert.ok(!validGame.test(id))
  }
  assert.ok(validGame.test('first-game')&&!newGameId.test('first-game'))
  const lastDay=new Date(2026,11,31,23,59)
  for(const id of ['game_1231_0001','game_1231_0002'])mkdirSync(join(root,id))
  assert.equal(nextGameId(root,lastDay),'game_1231_0003')
  assert.equal(nextGameId(root,new Date(2027,0,1,0,1)),'game_0101_0001')
  for(let n=3;n<=9998;n++)writeFileSync(join(root,'game_1231_'+String(n).padStart(4,'0')),'')
  assert.equal(nextGameId(root,lastDay),'game_1231_9999')
  mkdirSync(join(root,'game_1231_9999'))
  assert.throws(()=>nextGameId(root,lastDay),/已用完/)
})
test('public references only, stable link and method across fresh productions',t=>{
  assert.equal(reviewLink('https://bilibili.com/video/BV1234567890?share=x&p=2'),'https://www.bilibili.com/video/BV1234567890/?p=2')
  for(const u of ['http://example.org','https://localhost/x','https://user:pass@example.org','https://a.b.com/?token=x'])assert.throws(()=>reviewLink(u))
  const {root,g,dir}=setup(t)
  const other=create(root,link,actor)
  assert.equal(g.url,other.url)
  assert.equal(g.run.methodId,other.run.methodId)
  assert.notEqual(g.gameId,other.gameId)
  assert.notEqual(g.run.runId,other.run.runId)
  assert.throws(()=>create(root,link,actor,{id:g.gameId}))
  assert.throws(()=>gamePath(root,'..'))
  assert.throws(()=>create(root,link,actor,{id:'../a'}))
  assert.equal(readMethod(dir,g.run.methodId).checksHash,checkHash())
})
test('round one sees only the creative prompt and review, the sealed prototype then opens integration to the same session',async t=>{
  const {dir,g,events,root}=setup(t)
  g.title='尚未公开的标题'
  const template=readFileSync(join(repo,'method/prompts/create.md'),'utf8')
  const expected=template.replace('{{review_url}}',link)
  const integration=readFileSync(join(repo,'method/prompts/integrate.md'),'utf8').trim()
  const calls:Request[]=[]
  const next=await runTurns(dir,g,signal,noop,async req=>{
    calls.push(req)
    req.onThread(a)
    if(!req.thread){
      assert.equal(req.phase,'create')
      assert.deepEqual(readdirSync(req.cwd),[])
      assert.deepEqual(readdirSync(dirname(req.cwd)),['work'])
      assert.ok(!req.cwd.startsWith(repo+sep)&&!req.cwd.startsWith(root+sep))
      assert.deepEqual(req.review,{url:link,record:join(dir,'runs',g.run.runId,'review.jsonl')})
      assert.equal(readFileSync(req.review!.record,'utf8'),'')
      assert.equal(req.prompt,expected)
      assert.ok(req.prompt.includes(link))
      assert.ok(!req.prompt.includes('{{review_url}}'))
      assert.deepEqual(req.actor,actor)
      assert.ok(!req.cwd.includes(g.gameId))
      assert.ok(!req.cwd.includes(g.run.runId))
      assert.doesNotMatch(req.prompt,closed)
      assert.doesNotMatch(brief(req),closed)
      assert.ok(!existsSync(join(dir,'prototype'))&&!existsSync(join(dir,'work')))
      watch(req)
      writeFileSync(join(req.cwd,'index.html'),html)
    }else{
      assert.equal(req.phase,'integrate')
      assert.equal(req.thread,a)
      // Integration may look at the same review again. The record keeps growing in one place.
      assert.deepEqual(req.review,calls[0].review)
      assert.equal(req.prompt,integration)
      assert.match(req.prompt,/1214/)
      assert.match(brief(req),/has been sealed/)
      assert.ok(existsSync(join(req.cwd,'loopit','INTEGRATION.md')))
      // Opened only now: the draft is gone, the seal is on record and the work
      // copy is exactly that prototype plus the untouched foundation.
      assert.ok(!existsSync(calls[0].cwd))
      const sealed=readGame(dir)
      assert.equal(sealed.status,'integrating')
      assert.equal(sealed.prototype?.digest,digestSource(join(dir,'prototype')))
      assert.equal(digestSource(join(req.cwd,'loopit')),readMethod(dir,g.run.methodId).foundationHash)
      const copy=mkdtempSync(join(tmpdir(),'Content_RSI_v4-sealed-'))
      try{
        copySource(req.cwd,copy)
        rmSync(join(copy,'loopit'),{recursive:true})
        assert.equal(digestSource(copy),sealed.prototype?.digest)
      }finally{rmSync(copy,{recursive:true,force:true})}
    }
    return {id:a,tokens:{input_tokens:42,output_tokens:1},result:'ok'}
  },passed)
  assert.equal(calls.length,2)
  assert.notEqual(calls[0].cwd,calls[1].cwd)
  assert.ok(!existsSync(calls[0].cwd))
  assert.equal(calls[1].cwd,join(dir,'work'))
  assert.equal(readFileSync(join(calls[1].cwd,'index.html'),'utf8'),html)
  assert.equal(readGame(dir).draft,undefined)
  assert.equal(next.status,'ready')
  assert.equal(next.run.inputTokens,84)
  assert.equal(events().at(-1).current.digest,digestSource(join(dir,'current')))
  assert.ok(!existsSync(join(dir,'prototype','loopit')))
})
test('the foundation and integration prompt stay closed until the prototype is sealed',async t=>{
  const {dir,g,work}=setup(t)
  const calls:Request[]=[]
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    calls.push(req)
    req.onThread(a)
    watch(req)
    return {id:a,result:'ok',tokens:undefined}
  },passed),/没有可封存的源文件/)
  assert.deepEqual(calls.map(c=>[c.phase,c.thread]),[['create',undefined]])
  assert.ok(!existsSync(work)&&!existsSync(join(dir,'prototype')))
  const blocked=readGame(dir)
  assert.equal(blocked.status,'blocked')
  assert.throws(()=>instructions(dir,{...blocked,run:{...blocked.run,phase:'integrate'}}),/尚未封存/)
})
test('integration opens only to the original session over an intact seal',async t=>{
  const {dir,g,first}=setup(t)
  first()
  assert.throws(()=>instructions(dir,g),/首轮不能重开/)
  integrate(dir,g)
  const opened=instructions(dir,g)
  assert.equal(opened.prompt,readFileSync(join(repo,'method/prompts/integrate.md'),'utf8').trim())
  assert.equal(opened.work,join(dir,'work'))
  assert.throws(()=>instructions(dir,{...g,threadId:undefined}),/原会话/)
  writeFileSync(join(dir,'prototype','index.html'),'tampered')
  assert.throws(()=>instructions(dir,g),/存档/)
})
test('a repair never starts over a changed prototype',async t=>{
  const {dir,g,author}=setup(t)
  const calls:Request[]=[]
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    calls.push(req)
    return author(req)
  },async()=>{
    writeFileSync(join(dir,'prototype','index.html'),'tampered')
    throw Error('bad build')
  }),/存档/)
  assert.deepEqual(calls.map(c=>c.phase),['create','integrate'])
  assert.equal(readGame(dir).status,'blocked')
  assert.equal(readGame(dir).run.repairs,1)
})
test('draft stays isolated after a refused seal, cannot be rebound or replaced with local files',t=>{
  const {dir,g,work,open}=setup(t)
  const draft=open()
  assert.throws(()=>instructions(dir,{...g,draft:work}),/首轮工作区/)
  assert.throws(()=>instructions(dir,{...g,run:{...g.run,runId:b}}),/首轮工作区/)
  mkdirSync(join(draft,'loopit'))
  writeFileSync(join(draft,'loopit','early.md'),'early')
  assert.throws(()=>savePrototype(dir,g),/预留的 loopit/)
  assert.equal(instructions(dir,readGame(dir)).work,draft)
  assert.equal(readFileSync(join(draft,'index.html'),'utf8'),html)
  assert.ok(!readdirSync(dir).some(name=>name.startsWith('.prototype-')))
  rmSync(draft,{recursive:true})
  mkdirSync(work)
  writeFileSync(join(work,'index.html'),html)
  assert.throws(()=>savePrototype(dir,g),/首轮工作区缺失/)
  assert.ok(!existsSync(join(dir,'prototype')))
})
// The verdict comes from the viewer's record, never from how the report is worded.
const blind=(seen?:Parameters<typeof noteViewing>[1])=>async(req:Request)=>{
  req.onThread(a)
  if(seen)noteViewing(req.review!.record,seen)
  writeFileSync(join(req.cwd,'index.html'),html)
  return {id:a,result:'原型已完成',tokens:undefined}
}
test('a first round without review frames never produces a game, even with an index.html',async t=>{
  for(const [seen,reason] of [
    [undefined,/测评无法观看：首轮没有拿到测评视频画面，会话没有调用观看工具/],
    [{tool:'review_watch',error:'测评页面没有出现可播放的视频：视频去哪了呢？'},
      /测评无法观看：首轮没有拿到测评视频画面，观看工具报告：测评页面没有出现可播放的视频：视频去哪了呢？/],
    [{tool:'review_watch',frames:0,from:0,to:60,duration:95},/测评无法观看：首轮没有拿到测评视频画面$/],
  ] as const){
    const {dir,g}=setup(t)
    await assert.rejects(runTurns(dir,g,signal,noop,blind(seen),passed),reason)
    const after=readGame(dir)
    assert.equal(after.status,'blocked')
    assert.match(after.problem!,reason)
    assert.equal(after.run.repairs,0)
    assert.ok(!existsSync(join(dir,'prototype')))
    assert.ok(!existsSync(join(dir,'work')))
    rmSync(dir,{recursive:true})
  }
})
test('frames that reached round one let the prototype through, whatever the report says',async t=>{
  const {dir,g,ledger}=setup(t)
  const engine=blind({tool:'review_frame',frames:2,from:31,to:31.1,duration:95})
  const done=await runTurns(dir,g,signal,noop,async req=>{
    const reply=await engine(req)
    return req.thread?reply:{...reply,result:'后半段无法观看测评，已按前半段完成原型'}
  },passed)
  assert.equal(done.status,'ready')
  assert.match(ledger(),/首轮看到测评画面 2 张，连续播放 0:00 \/ 全长 1:35/)
})
test('a different thread can neither integrate nor repair the prototype',async t=>{
  const {dir,g,author}=setup(t)
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    if(!req.thread)return author(req)
    req.onThread(b)
    return {id:b,result:'',tokens:undefined}
  },passed),/不一致/)
  assert.equal(readGame(dir).threadId,a)
  assert.ok(!readGame(dir).current)
})
test('one command sends one repair at most, with both failures recorded',async t=>{
  const {dir,g,author,events}=setup(t)
  const calls:Request[]=[]
  let attempts=0
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    calls.push(req)
    return author(req)
  },async()=>{attempts++;throw Error('build failed')}),/build failed/)
  assert.equal(attempts,2)
  assert.deepEqual(calls.map(c=>c.thread),[undefined,a,a])
  assert.equal(calls[1].cwd,calls[2].cwd)
  assert.match(calls[2].prompt,/build failed/)
  assert.equal(events().filter(e=>e.action==='failed').length,2)
  assert.equal(readGame(dir).run.repairs,1)
  assert.ok(!existsSync(join(dir,'current')))
  await assert.rejects(runTurns(dir,readGame(dir),signal,noop,author,passed),/重复执行/)
})
test('a failed room check hands its redacted excerpt to the repair, other failures do not',async t=>{
  const excerpt='TypeError: boom\n  at Game.onJoin (server/game.ts:3:35)\n    > 3 | this.players.get(id).seat = 1'
  const {dir,g,author,ledger}=setup(t)
  const prompts:string[]=[]
  let n=0
  const done=await runTurns(dir,g,signal,noop,async req=>{prompts.push(req.prompt);return author(req)},async()=>{
    if(n++===0)throw new RoomCheckError('Loopit 官方房间检查未通过。[room_check_failed] 复查',excerpt)
    return verified
  })
  assert.equal(done.run.repairs,1)
  assert.equal(prompts.length,3)
  assert.ok(prompts[2].endsWith('[room_check_failed] 复查\n\nError excerpt from the official room check (redacted, paths relative to loopit/):\n'+excerpt))
  assert.equal(readFileSync(join(dir,'runs',g.run.runId,'repair-detail.md'),'utf8'),excerpt+'\n')
  assert.match(ledger(),/报错摘录已随返修说明交给原会话/)
  const other=setup(t), seen:string[]=[]
  await runTurns(other.dir,other.g,signal,noop,async req=>{seen.push(req.prompt);return other.author(req)},async()=>{
    if(seen.length===2)throw Error('build failed')
    return verified
  })
  assert.doesNotMatch(seen[2],/Error excerpt/)
  assert.ok(!existsSync(join(other.dir,'runs',other.g.run.runId,'repair-detail.md')))
})
// 商品随正式发布真实上架，所以两个方向都要拦：要求了却没做，没要求却自带。
test('only a production created with a shop is asked for one, and only such a production may carry a catalog',async t=>{
  const catalog='public/commerce.json'
  const sell=(req:Request,enabled=true)=>writeFileSync(join(req.cwd,'loopit',catalog),JSON.stringify({products:[{enabled}]}))
  const {root}=setup(t)
  const run=async(id:string,iap:boolean|undefined,turn:(req:Request,n:number)=>void)=>{
    const g=create(root,link,actor,{id,iap}), dir=gamePath(root,id), prompts:string[]=[]
    t.after(()=>{if(g.draft)rmSync(dirname(g.draft),{recursive:true,force:true})})
    const done=await runTurns(dir,g,signal,noop,async req=>{
      req.onThread(a)
      if(!req.thread){
        watch(req)
        writeFileSync(join(req.cwd,'index.html'),html)
        assert.doesNotMatch(req.prompt,/内购|in-app purchase/i)
      }else turn(req,prompts.length)
      prompts.push(req.prompt)
      return {id:a,result:'ok',tokens:undefined}
    },passed)
    return {done,prompts,saved:readGame(dir)}
  }
  const integration=readFileSync(join(repo,'method/prompts/integrate.md'),'utf8').trim()
  const shop=await run('with-shop',true,(req,n)=>{if(n===2)sell(req)})
  assert.equal(shop.saved.iap,true)
  assert.ok(shop.prompts[1].startsWith(integration+'\n\nIn-app purchases are enabled for this game. ') && shop.prompts[1].includes('内购（按需）'))
  assert.match(shop.prompts[2],/本作要求内购，但没有 public\/commerce\.json/)
  assert.equal(shop.done.run.repairs,1)
  await assert.rejects(run('empty-shop',true,req=>sell(req,false)),/没有已上架的商品/)
  const plain=await run('without-shop',undefined,(req,n)=>{
    if(n===1)sell(req)
    else rmSync(join(req.cwd,'loopit',catalog))
  })
  assert.equal(plain.saved.iap,undefined)
  assert.equal(plain.prompts[1],integration)
  assert.match(plain.prompts[2],/本作没有要求内购，请移除/)
  assert.ok(!existsSync(join(gamePath(root,'without-shop'),'current',catalog)))
})
test('a repaired build is checked from scratch and archived once',async t=>{
  const {dir,g,author,events}=setup(t)
  const locations:string[]=[]
  const done=await runTurns(dir,g,signal,noop,async req=>{
    if(req.prompt.includes('fix this')){
      assert.equal(readGame(dir).run.repairs,1)
      writeFileSync(join(req.cwd,'loopit','README.md'),'fixed')
    }
    return author(req)
  },async cwd=>{
    locations.push(cwd)
    if(locations.length===1)throw Error('fix this')
    assert.equal(readFileSync(join(cwd,'README.md'),'utf8'),'fixed')
    return verified
  })
  assert.notEqual(locations[0],locations[1])
  assert.ok(locations.every(path=>!existsSync(path)))
  assert.equal(events().filter(e=>e.action==='accepted').length,1)
  assert.equal(done.current?.digest,digestSource(join(dir,'current')))
  assert.equal(done.run.repairs,1)
  await assert.rejects(runTurns(dir,done,signal,noop,author,passed),/重复执行/)
  assert.throws(()=>integrate(dir,done),/新作/)
})
test('a repair that could not be sent stays the current one',async t=>{
  const {dir,g,author}=setup(t)
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    if(req.prompt.includes('bad build'))throw Error('writer failed')
    return author(req)
  },async()=>{throw Error('bad build')}),/writer failed/)
  assert.equal(readGame(dir).run.repairs,1)
  assert.equal(readGame(dir).status,'blocked')
  assert.ok(!readGame(dir).current)
})
test('never overwrite local edits while integrating a sealed prototype',async t=>{
  const {dir,g,first,work}=setup(t)
  first()
  mkdirSync(work)
  writeFileSync(join(work,'draft.md'),'my draft')
  assert.throws(()=>integrate(dir,g),/拒绝覆盖/)
  assert.equal(readFileSync(join(work,'draft.md'),'utf8'),'my draft')
  assert.equal(readGame(dir).status,'prototype')
})
test('an altered archive never boots, even when work/ is valid',async t=>{
  const {dir,first,g}=setup(t)
  first()
  integrate(dir,g)
  await check(dir,g,signal,noop,passed)
  writeFileSync(join(dir,'current','README.md'),'tampered')
  await assert.rejects(preview(dir,signal),/存档与验收记录不符/)
})
test('a changed original or source edits during checks block acceptance',async t=>{
  const {dir,first,work,g}=setup(t)
  first()
  integrate(dir,g)
  await assert.rejects(check(dir,g,signal,noop,async()=>{
    writeFileSync(join(work,'loopit','bad'),'edit')
    return verified
  }),/存档/)
  writeFileSync(join(dir,'prototype','index.html'),'tampered')
  await assert.rejects(check(dir,g,signal,noop,passed),/存档/)
  assert.ok(!readGame(dir).current)
})
test('recover the accepted snapshot exactly once on either side of the rename',async t=>{
  for(const renamed of [false,true]){
    const {dir,first,g,work,events}=setup(t)
    first()
    integrate(dir,g)
    const tx=join(dir,'.switch')
    mkdirSync(tx)
    const {runId,methodId}=g.run
    const source=join(work,'loopit')
    const digest=digestSource(source)
    copySource(source,renamed?join(dir,'current'):join(tx,'next'))
    writeJSON(join(tx,'intent.json'),{runId,methodId,digest})
    recoverSwitch(dir)
    recoverSwitch(dir)
    assert.equal(readGame(dir).current?.digest,digest)
    assert.equal(digestSource(join(dir,'current')),digest)
    assert.equal(events().filter(e=>e.action==='accepted').length,1)
  }
})
test('concurrent mutations refuse a second writer and snapshots reject symlinks',async t=>{
  const {open,dir,g}=setup(t)
  await withLock(dir,async()=>assert.rejects(withLock(dir,async()=>{}),/操作在进行/))
  const draft=open()
  symlinkSync(join(draft,'index.html'),join(draft,'leak'))
  assert.throws(()=>savePrototype(dir,g),/软链接/)
})
test('a changed method or template cannot skip checks on an in-flight work copy',async t=>{
  const {dir,g,first,work}=setup(t)
  first()
  integrate(dir,g)
  const method=readMethod(dir,g.run.methodId)
  assert.equal(method.foundationHash,digestSource(join(work,'loopit')))
  writeJSON(join(dir,'method.json'),{...method,checksHash:'stale'})
  await assert.rejects(check(dir,g,signal,noop,passed),/方法记录已变更/)
  assert.ok(!readGame(dir).current)
})
test('an unverified first core action gets one repair, then signs off without automatic publication',async t=>{
  const {dir,g,author}=setup(t)
  const prompts:string[]=[]
  let checks=0
  const done=await runTurns(dir,g,signal,noop,async req=>{
    prompts.push(req.prompt)
    return author(req)
  },async()=>{
    checks++
    return {core:'unverified',problem:'首个核心操作回放未通过：找不到标记'}
  })
  assert.equal(checks,2)
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,1)
  assert.match(prompts[2],/首个核心操作回放未通过/)
  assert.deepEqual(evidenceOf(done),{core:'unverified',problem:'首个核心操作回放未通过：找不到标记',digest:done.current!.digest})
  assert.match(heldReason(done)!,/未自动公开.*找不到标记/)
})
test('verified evidence is bound to the archived digest and permits automatic publication',async t=>{
  const {dir,g,author}=setup(t)
  const done=await runTurns(dir,g,signal,noop,author,passed)
  assert.deepEqual(evidenceOf(done),{...verified,digest:done.current!.digest})
  assert.equal(heldReason(done),undefined)
  assert.match(heldReason({...done,evidence:{...verified,digest:'0'.repeat(64)}})!,/缺少验收证据/)
  assert.match(heldReason({...done,evidence:undefined})!,/未自动公开/)
})
test('environment failures keep the repair, and the original work copy can be rechecked once fixed',async t=>{
  const {dir,g,author}=setup(t)
  const calls:Request[]=[]
  const engine=async(req:Request)=>{
    calls.push(req)
    return author(req)
  }
  await assert.rejects(runTurns(dir,g,signal,noop,engine,async()=>{throw new SetupError('找不到 Loopit 官方房间检查')}),SetupError)
  let saved=readGame(dir)
  assert.equal(saved.status,'failed')
  assert.equal(saved.run.repairs,0)
  assert.match(saved.problem!,/未占用返修.*check 复验/)
  assert.equal(calls.length,2)
  const missing=Object.assign(new Error('spawn pnpm ENOENT'),{code:'ENOENT',syscall:'spawn pnpm'})
  await assert.rejects(resumeCheck(dir,saved,signal,noop,engine,async()=>{throw missing}),/ENOENT/)
  saved=readGame(dir)
  assert.equal(saved.run.repairs,0)
  assert.equal(calls.length,2)
  let n=0
  const done=await resumeCheck(dir,saved,signal,noop,engine,async()=>{
    if(n++===0)throw Error('build failed')
    return verified
  })
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,1)
  assert.equal(calls.length,3)
  assert.equal(calls[2].thread,a)
  assert.match(calls[2].prompt,/build failed/)
  await assert.rejects(resumeCheck(dir,done,signal,noop,engine,passed),/只有接入回合已完成/)
})
test('a check that times out is retried once on a clean copy before it can cost the repair',async t=>{
  for(const again of [false,true]){
    const {dir,g,author,events}=setup(t)
    const calls:Request[]=[], copies:boolean[]=[]
    let n=0
    const done=await runTurns(dir,g,signal,noop,async req=>{calls.push(req);return author(req)},async cwd=>{
      copies.push(existsSync(join(cwd,'half-built')))
      writeFileSync(join(cwd,'half-built'),'')
      n++
      if(n===1 || (again && n===2))throw late(new Error('首位玩家 50 秒内未进入正式局'))
      rmSync(join(cwd,'half-built'))
      return verified
    })
    assert.equal(done.status,'ready')
    assert.deepEqual(copies,again?[false,false,false]:[false,false])
    // Slow once costs nothing. Slow twice in a row is the game's to fix.
    assert.equal(done.run.repairs,again?1:0)
    assert.equal(calls.length,again?3:2)
    if(again)assert.match(calls[2].prompt,/50 秒内未进入正式局/)
    const actions=events().map(e=>e.action)
    assert.equal(actions.filter(a=>a==='check-retry').length,1)
    assert.equal(actions.filter(a=>a==='failed').length,again?1:0)
  }
})
test('signing off clears the dependencies of the work copy and nothing else',async t=>{
  const {dir,g,author,work}=setup(t)
  await runTurns(dir,g,signal,noop,async req=>{
    if(req.thread){
      mkdirSync(join(req.cwd,'loopit','node_modules','pkg'),{recursive:true})
      writeFileSync(join(req.cwd,'loopit','node_modules','pkg','index.js'),'')
      mkdirSync(join(req.cwd,'loopit','.screenshots'),{recursive:true})
      writeFileSync(join(req.cwd,'loopit','.screenshots','a.png'),'')
    }
    return author(req)
  },passed)
  assert.ok(!existsSync(join(work,'loopit','node_modules')))
  assert.ok(existsSync(join(work,'loopit','.screenshots','a.png')) && existsSync(join(work,'loopit','package.json')))
})
test('a recheck needs a finished integration turn',async t=>{
  const {dir,g,author}=setup(t)
  await assert.rejects(runTurns(dir,g,signal,noop,async req=>{
    if(req.thread)throw Error('integration interrupted')
    return author(req)
  },passed),/integration interrupted/)
  assert.equal(readGame(dir).status,'blocked')
  await assert.rejects(resumeCheck(dir,readGame(dir),signal,noop,author,passed),/只有接入回合已完成/)
})
test('a changed foundation file is restored before the checks and costs no repair on its own',async t=>{
  const original=readFileSync(join(repo,'method/foundation/1214/src/events.ts'),'utf8')
  const edit=(req:Request)=>writeFileSync(join(req.cwd,'loopit','src/events.ts'),original.replace("'room_joined'","'room_seen'"))
  {
    const {dir,g,author}=setup(t)
    const done=await runTurns(dir,g,signal,noop,async req=>{
      if(req.thread)edit(req)
      return author(req)
    },async cwd=>{
      assertPinned(cwd)
      return verified
    })
    assert.equal(done.status,'ready')
    assert.equal(done.run.repairs,0)
    assert.equal(readFileSync(join(dir,'current','src/events.ts'),'utf8'),original)
  }
  // Another failure still starts a repair, and the repair learns what was put back.
  const {dir,g,author}=setup(t)
  const prompts:string[]=[]
  let n=0
  const done=await runTurns(dir,g,signal,noop,async req=>{
    prompts.push(req.prompt)
    if(req.thread)edit(req)
    return author(req)
  },async cwd=>{
    assertPinned(cwd)
    if(n++===0)throw Error('build failed')
    return verified
  })
  assert.equal(done.status,'ready')
  assert.equal(done.run.repairs,1)
  assert.match(prompts[2],/工坊已把 src\/events\.ts 恢复为 1214 原版.*build failed/)
  assert.equal(readFileSync(join(dir,'current','src/events.ts'),'utf8'),original)
})
test('两类首轮提示词只有第一段和第三段不同，流程和定价要的几条都在，首轮和接入都不要模拟玩家',()=>{
  const text=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8').replaceAll('\r\n','\n')
  const [game,other,integrate,merged]=['create','create-non-game','integrate','merged'].map(text)
  // 第一项是测评链接。改共同的要求时两份都要改。
  const [a,b]=[game,other].map(body=>body.split('\n\n'))
  assert.equal(a.length,b.length)
  assert.deepEqual(a.flatMap((part,i)=>part===b[i]?[]:[i]),[1,3])
  assert.match(a[3],/^Preserve its best interactions, look, and feel\./)
  assert.match(b[1],/Find the action or moment in it that is most addictive to watch, and make it the core action I perform\./)
  assert.match(b[3],/^Preserve its look, texture, and mood\./)
  for(const part of [a[1],b[1]])assert.match(part,/Drop me straight into the action\. Keep it fast and satisfying for an hour\.$/)
  // 画面比例关系到验收视口，定价说明缺了会把单价压到几个币。
  for(const part of ['Never have me repeat the same action over and over.','Fit the visuals to a 400*600 phone aspect ratio.',
    'not the total price of all the items added together; a typical single top-up is 40 coins, so price the main items at that order of magnitude, and do not push them all down to a few coins',
    'Do not make simulated players, except for gameplay that cannot start with a single player.',
    'Split the source code into files by feature, and in CODEMAP.md use a few lines to state what each file is responsible for.'])
    assert.deepEqual([game,integrate,merged].map(body=>body.includes(part)),[true,false,false],part)
  assert.match(integrate,/^Unless the game cannot start with a single player, there must be no simulated players such as NPC, BOT, or COMPUTER in the game\.\n/)
  const wait='Your work counts as delivered as soon as your reply ends; checks still running in the background will not be waited for. After the last change, run one complete round of self-testing, and wrap up only when all the results are in.'
  assert.ok(integrate.split('# Delivery\n')[1].split('\n# ')[0].includes('\n\n'+wait+'\n\n'))
  assert.deepEqual([game,other,merged].map(body=>body.includes(wait)),[false,false,false])
})
test('a merged round one carries the shop request, the two-round one keeps it for integration',t=>{
  const {root}=setup(t)
  const ask=/In-app purchases are enabled for this game\./
  for(const merged of [true,false]){
    const g=create(root,link,actor,{merged,iap:true}), dir=gamePath(root,g.gameId)
    openDraft(dir,g,merged?work=>addFoundation(dir,g,work):undefined)
    t.after(()=>{if(g.draft)rmSync(dirname(g.draft),{recursive:true,force:true})})
    const {prompt,work}=instructions(dir,g)
    assert.equal(ask.test(prompt),merged)
    const goal=merged?'make a game that can keep me playing for an hour':'Keep it fast and satisfying for an hour'
    const start=merged?'no splash screen and no start screen':'Drop me straight into the action'
    const shop=merged?'Add monetization entry points; the form of the items is not limited':'Make the shop easy to find, with irresistible starter offers'
    for(const part of [goal,start,shop])assert.ok(prompt.includes(part),part)
    assert.equal(prompt.includes('Unless it is separately stated that in-app purchases are enabled, a tap takes effect directly in the game; do not connect a real shop, and do not create public/commerce.json'),merged)
    assert.equal(existsSync(join(work,'loopit')),merged)
    assert.equal(readGame(dir).merged,merged||undefined)
    if(!merged)continue
    bind(g,a)
    savePrototype(dir,g)
    integrate(dir,g)
    // The copy in work/ is the delivery as sealed. No second foundation goes over it.
    assert.equal(digestSource(join(dir,'work')),g.prototype?.digest)
  }
})
