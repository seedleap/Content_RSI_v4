import './drafts.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { appendFileSync, copyFileSync, readFileSync, realpathSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { copySource, digestSource, repo, sha, writeJSON } from '../workshop/files.ts'
import { readGame, type Game, type Evidence } from '../workshop/ledger.ts'
import { commands, project } from '../release/loopit.ts'
import { latest, publishTarget } from '../release/index.ts'
import { noRevision, revise } from '../revision.ts'
import { launchCard, confirmLaunch, launchPaths, checkLaunch, refreshCatalog, verifyClient, kit, kitDir } from '../trial.ts'
import { canResume } from '../workshop/resume.ts'
import { addFoundation, create, bind, instructions, savePrototype, integrate } from '../workshop/game.ts'
import { audit } from '../workshop/check.ts'
import { installBase, pinnedFiles } from '../workshop/foundation.ts'
import { writeProbe } from './probe.ts'
import { openDraft } from '../workshop/workspace.ts'
import { createGameEvents, validTrack } from '../../method/foundation/1214/src/events.ts'

// 分流客户端是私有组件。本机未放置时跳过需要真实客户端的用例，放置方法见 README。
const privateKit=Object.keys(kit).every(name=>existsSync(join(kitDir,name)))
const needsKit={skip:!privateKit && '本机未放置私有分流客户端 .Content_RSI_v4/trial-kit/'}

test('普通首发只在接入轮或一步到位的首轮给一页说明，实验说明由仓库显式路由',()=>{
  const text=(path:string)=>readFileSync(join(repo,path),'utf8').replaceAll('\r\n','\n').trim()
  const page=text('.agents/skills/loopit-content-iteration/references/01-首发埋点.md')
  // 发送的是英文，与这页中文逐行对应由 prompts-zh.test.ts 核对。
  for(const name of ['integrate','merged'])assert.ok(text('docs/prompts-zh/'+name+'.md').endsWith(page),name)
  const head='\n# First-release instrumentation\n'
  const [integrate,merged]=['integrate','merged'].map(name=>text('method/prompts/'+name+'.md').split(head))
  assert.deepEqual([integrate.length,merged.length],[2,2])
  assert.equal(integrate[1],merged[1])
  assert.ok(!text('method/prompts/create.md').includes(head.trim()))
  assert.ok(!page.includes('序贯') && !page.includes('实验卡'))
  assert.ok(text('AGENTS.md').includes('.agents/skills/loopit-content-iteration/SKILL.md'))
})

test('通用事件不按字段数量或整包字节数拒绝，敏感字段及非法值仍拒绝',()=>{
  const rows:{eventType:string,elementId:string,raw:Record<string,unknown>}[]=[]
  const game=createGameEvents(e=>{rows.push(e);return true})
  const live={active:true,ready:true,mode:'live',connection:'connected',roomId:'test-room'} as const
  const raw=Object.fromEntries(Array.from({length:80},(_,i)=>['step_'+i,'repeat_'.repeat(18)]))
  assert.ok(Buffer.byteLength(JSON.stringify(raw))>4096)
  assert.ok(validTrack('action_result','placed',raw))
  assert.ok(validTrack('action_result','placed',raw,true))
  assert.equal(validTrack('action_result','placed',{...raw,player_id:'x'}),false)
  assert.equal(validTrack('action_result','placed',{score:NaN}),false)
  assert.equal(validTrack('action_result','placed',{nested:{}}),false)
  game.observe({...live,mode:'practice'})
  assert.equal(game.firstAction('place'),false)
  game.observe(live)
  assert.ok(game.track('action_result','placed',raw))
  assert.equal(Object.keys(rows.find(x=>x.elementId==='placed')!.raw).length,80)
  assert.ok(game.firstAction('place'))
  assert.equal(game.firstAction('place'),false)
  assert.ok(game.milestone('level_5'))
  assert.ok(game.milestone('first_glider'))
  assert.ok(game.milestone('entered_harbor'))
  assert.ok(game.milestone('round_end','round_1'))
  assert.equal(game.milestone('round_end','round_1'),false)
  assert.ok(game.milestone('round_end','round_2'))
})

test('首发实验只在接入轮提供，签收后凭双端流程的正式回执认领原卡',needsKit,async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'first-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const trial of [false,true]){
    const file=join(root,'draft.json')
    writeJSON(file,{id:'intro_sound',unit:'user',change:'tap-ripple',primary:'touch twice',maxDays:3,
      background:'private-baseline',analysisPlan:{method:'exploratory'}})
    const g=create(root,'https://example.org/review',{model:'test',effort:'medium'},
      {id:trial?'with-test':'without-test',card:trial?file:undefined,localOnly:true})
    const dir=join(root,g.gameId)
    openDraft(dir,g)
    bind(g,randomUUID())
    const initial=instructions(dir,g)
    assert.ok(!initial.prompt.includes('tap-ripple'))
    writeFileSync(join(initial.work,'index.html'),'<script>document.title="Game";</script>')
    savePrototype(dir,g)
    integrate(dir,g)
    const next=instructions(dir,g)
    const work=join(next.work,'loopit')
    assert.equal(next.prompt.includes('tap-ripple'),trial)
    assert.ok(!next.prompt.includes('private-baseline'))
    assert.equal(existsSync(join(work,'src/experiment.ts')),trial)
    assert.equal(existsSync(join(work,'card.json')),false)
    if(!trial)continue
    const c=launchCard(dir,g)!
    assert.equal(c.project,undefined)
    assert.ok(Date.parse(c.startsAt)<=Date.now() && Date.parse(c.endsAt)>Date.now())
    assert.ok(!readFileSync(join(work,'src/trial-state.ts'),'utf8').includes('utf8.encode('))
    mkdirSync(join(work,'dist'),{recursive:true})
    writeFileSync(join(work,'dist/demo.js'),c.epoch)
    assert.throws(()=>checkLaunch(dir,g,work),/构建产物/)
    writeFileSync(join(work,'dist/demo.js'),c.epoch+c.revision)
    checkLaunch(dir,g,work)
    const current={runId:g.run.runId,methodId:g.run.methodId,digest:digestSource(work)}
    g.current=current
    const receipt={...current,gameId:g.gameId,projectId:randomUUID(),taskId:randomUUID(),releaseId:randomUUID(),
      target:'prod',status:'live',step:'release-status',publicationRev:'sample',checkedAt:'now',coverDigest:'x',profile:'test'} as const
    assert.throws(()=>confirmLaunch(dir,g,{...receipt,target:'staging'}),/正式回执/)
    confirmLaunch(dir,g,receipt)
    assert.equal(launchCard(dir,g)?.project,receipt.projectId)
    assert.ok(existsSync(join(dirname(launchPaths(dir,g)!.card),'accepted.json')))
    assert.throws(()=>confirmLaunch(dir,g,{...receipt,projectId:randomUUID()}),/不符/)
  }
})

test('一步到位的首发实验随首轮提供',needsKit,t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'first-merged-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=join(root,'draft.json')
  writeJSON(file,{id:'intro_sound',unit:'user',change:'tap-ripple',primary:'touch twice',maxDays:3,background:'private-baseline'})
  const g=create(root,'https://example.org/review',{model:'claude-test',effort:'medium'},{id:'with-test',card:file,localOnly:true,merged:true})
  const dir=join(root,g.gameId)
  openDraft(dir,g,work=>addFoundation(dir,g,work))
  // 还没有会话动过，续作可以直接开始。
  assert.ok(canResume(dir,g))
  bind(g,randomUUID())
  const {work,prompt}=instructions(dir,g)
  assert.ok(prompt.includes('tap-ripple') && !prompt.includes('private-baseline'))
  assert.ok(existsSync(join(work,'loopit/src/experiment.ts')))
  savePrototype(dir,g)
  integrate(dir,g)
  verifyClient(join(dir,'work/loopit'),launchCard(dir,g)!,g.launchTrial!)
})

function setup(auditRevision?: typeof audit){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'rev-test-'))), gameId='game_1217_0001', dir=join(root,gameId)
  const cur=join(dir,'current')
  mkdirSync(join(cur,'src'),{recursive:true})
  mkdirSync(join(dir,'releases'))
  writeFileSync(join(cur,'index.html'),'baseline')
  writeFileSync(join(cur,'src','AGENTS.md'),'private')
  writeFileSync(join(cur,'src','app.ts'),'export {}')
  const base={digest:digestSource(cur),runId:randomUUID(),methodId:'b'.repeat(64)}
  writeJSON(join(dir,'game.json'),{schemaVersion:1,gameId,createdAt:new Date().toISOString(),status:'ready',
    current:base,run:{...base,phase:'done'}})
  for(const target of ['staging','prod']){
    writeJSON(join(dir,'releases',target+'.json'),{...base,target,gameId,projectId:randomUUID(),profile:target,
      releaseId:randomUUID(),taskId:randomUUID(),coverDigest:'a'.repeat(64),step:'release-status',status:'live',checkedAt:'now'})
  }
  const calls:string[]=[]
  let stop=true
  const deps={
    async verify(path:string,_signal:AbortSignal,_log:unknown,current:string):Promise<Evidence>{
      auditRevision?.(path,current)
      return {core:'verified',action:'use',steps:1}
    },
    async release(d:string,g:Game){
      assert.equal(d,dir)
      for(const t of ['staging','prod'] as const){
        const prev=latest(dir,t)!
        if(prev.digest===g.current?.digest)continue
        calls.push(t)
        writeJSON(join(dir,'releases',t+'.json'),{...prev,...g.current,baseTaskId:prev.taskId,
          taskId:randomUUID(),releaseId:randomUUID()})
        if(stop){stop=false;throw Error('paused')}
      }
      return {staging:latest(dir,'staging')!,prod:latest(dir,'prod')!}
    }
  }
  return {dir,cur,base,calls,remove:()=>rmSync(root,{force:true,recursive:true}),
    run:(...args:string[])=>revise(dir,args,new AbortController().signal,()=>{},deps)}
}

const base1214=join(repo,'method/foundation/1214')
// 把当前版换成签收过的 1214 作品，change 用来造出与现行底座不同的固定文件。
function signFoundation({dir,cur}:{dir:string,cur:string},change:(work:string)=>void){
  installBase(dir)
  const template=join(dir,'loopit')
  change(template)
  writeProbe(template)
  rmSync(cur,{recursive:true})
  renameSync(template,cur)
  const digest=digestSource(cur),game=readGame(dir)
  game.current!.digest=digest
  writeJSON(join(dir,'game.json'),game)
  for(const target of ['staging','prod'] as const)
    writeJSON(join(dir,'releases',target+'.json'),{...latest(dir,target),digest})
  return digest
}
const oldFiles=['src/events.ts','src/useSession.ts','server/room/persist.ts']
const older=(work:string)=>{for(const file of oldFiles)appendFileSync(join(work,file),'\n// earlier foundation\n')}
const usePinned=(from:string,to:string)=>{for(const file of pinnedFiles)copyFileSync(join(from,file),join(to,file))}

test('改版的固定文件须整套与签收快照或现行底座一致，不能逐个混用，发布续办不覆盖底座',async t=>{
  const f=setup(audit),{cur,run,remove}=f
  t.after(remove)
  const digest=signFoundation(f,older)
  const {work}=await run('--plain')
  assert.equal(digestSource(work),digest)
  writeFileSync(join(work,'README.md'),'Play the new test round.')
  // 没有签收快照可对照时只认现行底座。
  assert.throws(()=>audit(work),/1214 底座缺少或改动了/)
  for(const mixed of oldFiles){
    copyFileSync(join(base1214,mixed),join(work,mixed))
    await assert.rejects(run('--check'),error=>String(error).includes('改动了 '+mixed+'。'))
    copyFileSync(join(cur,mixed),join(work,mixed))
  }
  writeFileSync(join(work,'server/game.ts'),'invalid')
  await assert.rejects(run('--check'),/改动了 server\/game\.ts。/)
  // 整套换成现行底座可以，整套保持签收快照也可以。
  usePinned(base1214,work)
  assert.equal((await run('--check')).phase,'checked')
  usePinned(cur,work)
  assert.equal((await run('--check')).phase,'checked')
  assert.equal(digestSource(cur),digest)
  await assert.rejects(run('--publish'),/paused/)
  assert.equal((await run('--publish')).phase,'done')
  const restored=await run('--restore')
  assert.equal(digestSource(restored.work),digest)
  assert.equal((await run('--check')).phase,'checked')
})

// 已签收作品里仍在用的三个埋点旧版，按首次提交取原文。
for(const commit of ['d4e9033','93704e0','69bf435'])
test('新建改版时只把埋点旧版换成现行版，其余固定文件不动 '+commit,async t=>{
  const old=spawnSync('git',['show',commit+':method/foundation/1214/src/events.ts'],{cwd:repo})
  if(old.status!==0)return t.skip('浅克隆未包含这一版埋点')
  const f=setup(audit),{cur,run,remove}=f
  t.after(remove)
  const digest=signFoundation(f,work=>{
    older(work)
    writeFileSync(join(work,'src/events.ts'),old.stdout)
  })
  const {work}=await run('--plain')
  const events=join(work,'src/events.ts')
  assert.deepEqual(readFileSync(events),readFileSync(join(base1214,'src/events.ts')))
  for(const file of pinnedFiles.filter(file=>file!=='src/events.ts'))
    assert.deepEqual(readFileSync(join(work,file)),readFileSync(join(cur,file)),file)
  assert.equal(digestSource(cur),digest)
  assert.equal((await run('--check')).phase,'checked')
  copyFileSync(join(cur,'src/events.ts'),events)
  writeFileSync(join(work,'README.md'),'Keep the signed set.')
  assert.equal((await run('--check')).phase,'checked')
  writeFileSync(events,'export {}')
  await assert.rejects(run('--check'),/改动了 src\/events\.ts。/)
})

test('新建改版时购买代码整组换成现行版，缺配套文件或自己改过的不换',async t=>{
  const shop=['src/commerce.ts','src/baseCopy.ts'], before='89c8275'
  const old=Object.fromEntries(['src/events.ts',...shop].map(file=>[file,spawnSync('git',['show',before+':method/foundation/1214/'+file],{cwd:repo})]))
  if(Object.values(old).some(r=>r.status!==0))return t.skip('浅克隆未包含这一版购买代码')
  const signed=(change:(work:string)=>void=()=>{})=>{
    const f=setup(audit)
    t.after(f.remove)
    signFoundation(f,work=>{for(const [file,r] of Object.entries(old))writeFileSync(join(work,file),r.stdout);change(work)})
    return f
  }
  const f=signed(), {work}=await f.run('--plain')
  for(const file of Object.keys(old))assert.deepEqual(readFileSync(join(work,file)),readFileSync(join(base1214,file)),file)
  for(const file of pinnedFiles.filter(file=>!(file in old)))assert.deepEqual(readFileSync(join(work,file)),readFileSync(join(f.cur,file)),file)
  assert.equal((await f.run('--check')).phase,'checked')
  // 一组里只换一个不放行，整组换回签收版可以。
  copyFileSync(join(f.cur,shop[0]),join(work,shop[0]))
  await assert.rejects(f.run('--check'),/改动了 src\/baseCopy\.ts。|改动了 src\/commerce\.ts。/)
  copyFileSync(join(f.cur,shop[1]),join(work,shop[1]))
  assert.equal((await f.run('--check')).phase,'checked')
  // 这两版只有购买页不同，底座文案已是现行版，同样会换。
  for(const commit of ['5cbb2aa','4bef25a']){
    const last=spawnSync('git',['show',commit+':method/foundation/1214/'+shop[0]],{cwd:repo})
    assert.equal(last.status,0)
    const recent=signed(work=>{writeFileSync(join(work,shop[0]),last.stdout);copyFileSync(join(base1214,shop[1]),join(work,shop[1]))})
    const {work}=await recent.run('--plain')
    for(const file of shop)assert.deepEqual(readFileSync(join(work,file)),readFileSync(join(base1214,file)),file)
    assert.equal((await recent.run('--check')).phase,'checked')
  }
  // 更早的作品没有底座文案，购买页也不是登记过的那一版。
  const early=signed(work=>{writeFileSync(join(work,shop[0]),'export const early = 1\n');rmSync(join(work,shop[1]))}), kept=(await early.run('--plain')).work
  assert.equal(readFileSync(join(kept,shop[0]),'utf8'),'export const early = 1\n')
  assert.ok(!existsSync(join(kept,shop[1])))
  assert.deepEqual(readFileSync(join(kept,'src/events.ts')),readFileSync(join(base1214,'src/events.ts')))
})

test('跨底座回退只认同项目、已签收、完全一致的归档',async t=>{
  const f=setup(audit),{dir,cur,run,remove}=f
  t.after(remove)
  const digest=signFoundation(f,older)
  const promoted=await run('--plain')
  usePinned(base1214,promoted.work)
  await run('--check')
  await assert.rejects(run('--publish'),/paused/)
  await run('--publish')
  const id=readGame(dir).current!.runId, folder=join(dir,'revisions',id)
  const archived=join(folder,'previous'),meta=join(folder,'completed.json')
  const target=await run('--restore')
  assert.equal(digestSource(target.work),digest)
  assert.throws(()=>audit(target.work,cur),/events\.ts/)
  assert.equal((await run('--check')).phase,'checked')
  const stateFile=join(dir,'revision.json')
  const state=JSON.parse(readFileSync(stateFile,'utf8'))
  assert.equal(state.restoreFrom,id)
  // 没写明回退来源的副本不按归档放行。
  const {restoreFrom:_,...unmarked}=state
  writeJSON(stateFile,{...unmarked,phase:'editing',retired:['previous_test']})
  await assert.rejects(run('--check'),/events\.ts/)
  writeJSON(stateFile,state)
  const record=JSON.parse(readFileSync(meta,'utf8'))
  for(const changed of [{phase:'cancelled'},{next:{...record.next,digest:'wrong'}},
      {prod:{...record.prod,profile:'foreign'}},{staging:{...record.staging,projectId:randomUUID()}}]){
    writeJSON(meta,{...record,...changed})
    await assert.rejects(run('--check'),/events\.ts/)
  }
  writeJSON(meta,record)
  const previous=readFileSync(join(archived,'README.md'))
  writeFileSync(join(archived,'README.md'),'tampered archive')
  await assert.rejects(run('--check'),/摘要|存档与验收/)
  writeFileSync(join(archived,'README.md'),previous)
  writeFileSync(join(target.work,'README.md'),'not exact')
  await assert.rejects(run('--check'),/events\.ts/)
  await run('--cancel')
  const specific=await run('--restore-from',id)
  assert.equal((await run('--check')).phase,'checked')
  writeFileSync(join(specific.work,'server/game.ts'),'illegal')
  await assert.rejects(run('--check'),/server\/game\.ts/)
  await run('--cancel')
  // 手工拼出的同内容副本没有回退来源，同样不放行。
  const plain=await run('--plain')
  usePinned(archived,plain.work)
  assert.equal(digestSource(plain.work),digest)
  await assert.rejects(run('--check'),/events\.ts/)
})

test('已发布的标准实验可同包接续或明确停止，原属不清时不覆盖',needsKit,async t=>{
  const {dir,run,remove,cur}=setup()
  t.after(remove)
  const f=join(dir,'input.json')
  const first={id:'active_hint',change:'首次反馈',unit:'user',primary:'重复操作',maxDays:1,maxUnits:300}
  writeJSON(f,first)
  const a=await run('--card',f)
  await assert.rejects(run('--check','--publish'),/实验改版.*标记/)
  assert.equal((await run('--status')).phase,'editing')
  const prev=dirname(a.work)
  const old=JSON.parse(readFileSync(a.card!,'utf8'))
  const proof=JSON.parse(readFileSync(join(dir,'revision.json'),'utf8'))
  await run('--cancel')
  for(const name of ['experiment.ts','trial-state.ts','trial-client.ts'])
    copyFileSync(join(a.work,'src',name),join(cur,'src',name))
  // This fixture starts with a bare src directory. A release includes its generated runtime.
  copySource(join(a.work,'src/trial-runtime'),join(cur,'src/trial-runtime'))
  const digest=digestSource(cur), g=readGame(dir)
  writeJSON(join(dir,'game.json'),{...g,current:{...g.current,digest,runId:proof.id}})
  for(const target of ['staging','prod'] as const)
    writeJSON(join(dir,'releases',target+'.json'),{...latest(dir,target),digest,runId:proof.id,publicationRev:'published'})
  writeJSON(join(prev,'completed.json'),{...proof,phase:'done'})
  writeJSON(join(prev,'accepted.json'),{project:old.project,publication:'published',cardHash:sha(readFileSync(a.card!))})
  await assert.rejects(run('--plain'),/--retire/)
  await assert.rejects(run('--restore'),/--retire/)
  const retiring=await run('--plain','--retire','retired, '+first.id+' ')
  assert.equal(retiring.phase,'editing')
  await run('--cancel')
  writeJSON(f,{...first,maxUnits:1800})
  await assert.rejects(run('--card',f),/跨批累计/)
  const second={...first,id:'another'}
  writeJSON(f,second)
  await assert.rejects(run('--card',f),/retire/)
  writeJSON(f,{...second,parallel:[first]})
  const kept=await run('--card',f)
  assert.ok(readFileSync(join(kept.work,'src/experiment.ts'),'utf8').includes(first.id))
  writeFileSync(join(kept.work,'index.html'),'custom')
  const shifted=new Date((Math.ceil(Date.now()/3600000)+24)*3600000).toISOString()
  await assert.rejects(run('--reschedule','bad'),/整点/)
  const moved=await run('--reschedule',shifted)
  assert.equal(moved.work,kept.work)
  assert.equal(readFileSync(join(kept.work,'index.html'),'utf8'),'custom')
  const rebooked=JSON.parse(readFileSync(moved.card!,'utf8'))
  assert.equal(rebooked.startsAt,shifted)
  assert.equal(rebooked.parallel[0].startsAt,shifted)
  assert.equal(Date.parse(rebooked.endsAt)-Date.parse(shifted),86400000)
  await run('--cancel')
  writeJSON(f,{...second,retire:[first.id]})
  const replacement=await run('--card',f)
  assert.ok(!readFileSync(join(replacement.work,'src/experiment.ts'),'utf8').includes(first.id))
  assert.equal(digestSource(cur),digest)
})

test('实验卡示例只读预检，拒绝错项目且不创建副本',t=>{
  const {dir,remove}=setup()
  t.after(remove)
  const python=process.platform==='win32'?'python':'python3'
  const game=readGame(dir).gameId
  const plan=(card:string)=>spawnSync(python,['-B','-X','utf8',join(repo,'system/feedback.py'),'plan',game,'--card',card],
    {encoding:'utf8',env:{...process.env,CONTENT_RSI_V4_GAMES_DIR:dirname(dir),LOOPIT_READER:''}})
  const before=digestSource(dir)
  for(const name of ['实验卡','结算后再玩','多人邀请','多组与并行']){
    const r=plan(join(repo,'.agents/skills/loopit-content-iteration/assets',name+'.json'))
    if((r.error as NodeJS.ErrnoException)?.code==='ENOENT')return t.skip('缺少实验预检所需的 Python')
    assert.equal(r.status,0,r.stdout||r.stderr)
    const json=JSON.parse(r.stdout)
    assert.equal(json.status,'local_check_only')
    assert.equal(json.binding.project,latest(dir,'prod')!.projectId)
    assert.equal(json.trial.unit,name==='多人邀请'?'room':'user')
    assert.deepEqual(json.contextToReview,[])
    assert.equal(json.needsDeadline,name==='多人邀请')
    if(name==='多组与并行'){
      assert.deepEqual(json.trial.arms,['A','B','C'])
      assert.equal(json.experiments.length,2)
    }
  }
  const probe=join(dirname(dir),'probe.json')
  const base={id:'tiny',unit:'user',primary:'first interaction',change:'hint'}
  const accepted=(extra:object)=>{writeJSON(probe,{...base,...extra});return plan(probe).status===0}
  const budgetException={reason:'全平台入口决策',evidence:'首轮 180/1250',source:'research.md#baseline'}
  assert.ok(accepted({maxDays:14,maxUnits:2000}))
  assert.ok(!accepted({maxUnits:2001}))
  assert.ok(!accepted({maxDays:15}))
  assert.ok(!accepted({maxDays:16,budgetException:{reason:'重要'}}))
  assert.ok(!accepted({maxDays:1,budgetException,parallel:[{...base,id:'nested',maxDays:15}]}))
  assert.ok(accepted({maxDays:15,maxUnits:2400,budgetException}))
  assert.ok(!accepted({unit:'room',maxUnits:1200,maxPeople:3000}))
  assert.ok(accepted({unit:'room',maxUnits:640,maxPeople:1280}))
  assert.ok(!accepted({startsAt:'2030-03-01T00:00:00Z',endsAt:'2030-03-15T01:00:00Z'}))
  assert.ok(accepted({maxDays:2,parallel:[{...base,id:'second',maxDays:1,source:'posts'}]}))
  const other=join(dirname(dir),'other.json')
  writeJSON(other,{...JSON.parse(readFileSync(join(repo,'.agents/skills/loopit-content-iteration/assets/实验卡.json'),'utf8')),
    project:latest(dir,'staging')!.projectId})
  const blocked=plan(other)
  assert.equal(blocked.status,1)
  assert.equal(JSON.parse(blocked.stdout).status,'blocked')
  assert.equal(digestSource(dir),before)
  assert.ok(!existsSync(join(dir,'revisions')))
  rmSync(join(dir,'releases/staging.json'))
  const scope=spawnSync(python,['-B','-X','utf8',join(repo,'system/feedback.py'),'scope'],
    {encoding:'utf8',env:{...process.env,CONTENT_RSI_V4_GAMES_DIR:dirname(dir)}})
  assert.equal(JSON.parse(scope.stdout).ready[0].project,latest(dir,'prod')!.projectId)
  assert.equal(plan(other).status,1)
})

test('前台只更新明确配置的采集清单。失败不覆盖上一版',t=>{
  const {dir,cur,remove}=setup()
  t.after(remove)
  const catalog=join(dirname(dir),'catalog.json'), cfg=join(dirname(dir),'collector.json')
  const warnings:string[]=[]
  writeJSON(catalog,{mode:'discovery_only',ready:[]})
  writeJSON(cfg,{catalog})
  refreshCatalog(dirname(dir),m=>warnings.push(m),cfg)
  const first=readFileSync(catalog,'utf8')
  assert.equal(JSON.parse(first).ready[0].project,latest(dir,'prod')!.projectId)
  assert.ok(!first.includes(cur))
  assert.equal(warnings.length,0)
  // 内容没变就不重写。
  const {mtimeMs}=statSync(catalog)
  refreshCatalog(dirname(dir),m=>warnings.push(m),cfg)
  assert.equal(statSync(catalog).mtimeMs,mtimeMs)
  rmSync(join(dir,'releases/prod.json'))
  refreshCatalog(dirname(dir),m=>warnings.push(m),cfg)
  assert.equal(warnings.length,1)
  assert.equal(readFileSync(catalog,'utf8'),first)
})

test('几款同时发完时，采集清单以写完后再次生成的为准',{skip:process.platform==='win32' && '替身 Python 需要 POSIX'},t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'v4-catalog-'))), old=process.env.PATH
  t.after(()=>{process.env.PATH=old;rmSync(root,{recursive:true,force:true})})
  const catalog=join(root,'catalog.json'), cfg=join(root,'collector.json')
  writeJSON(catalog,{mode:'discovery_only',ready:[]})
  writeJSON(cfg,{catalog})
  // 第一次生成时另一款还没公开，写入时它已公开。
  writeFileSync(join(root,'python3'),`#!/bin/sh
echo x >> '${root}/calls'
[ "$(wc -l < '${root}/calls')" -gt 1 ] && more=',{"project":"b"}'
echo '{"mode":"discovery_only","conflicts":0,"ready":[{"project":"a"}'"$more"']}'
`,{mode:0o700})
  process.env.PATH=root+':'+old
  refreshCatalog(root,m=>assert.fail(m),cfg)
  assert.deepEqual(JSON.parse(readFileSync(catalog,'utf8')).ready,[{project:'a'},{project:'b'}])
  assert.equal(readFileSync(join(root,'calls'),'utf8').trim().split('\n').length,3)
})

test('旧清单给出事件线索，但不会授权采集筛选字段或忽略新版清单',t=>{
  const {dir,cur,remove}=setup()
  t.after(remove)
  mkdirSync(join(cur,'record'))
  const outcome={event:'cycle_complete',element:'delivered',match:{coins:1}}
  writeJSON(join(cur,'record/telemetry.json'),{schema:1,coreLoop:outcome,extra:[outcome,{event:'other',element:'hint'}]})
  const info=()=>{
    const p=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',join(repo,'system/feedback.py'),'identify',readGame(dir).gameId],
      {encoding:'utf8',env:{...process.env,CONTENT_RSI_V4_GAMES_DIR:dirname(dir)}})
    assert.equal(p.status,0,p.stdout||p.stderr)
    return JSON.parse(p.stdout)
  }
  const legacy=info()
  assert.equal(legacy.registry,'legacy')
  assert.equal(legacy.eventCount,2)
  assert.equal(legacy.primaryEvent,'cycle_complete:delivered')
  assert.deepEqual(legacy.fields,[])
  const rootRegistry={schema:1,game:readGame(dir).gameId,load:outcome,firstInput:outcome,coreLoop:outcome,
    extra:[{event:'new',element:'hint',fields:['coins']}]}
  writeJSON(join(cur,'telemetry.json'),rootRegistry)
  assert.equal(info().registrySource,'telemetry.json')
  assert.equal(info().eventCount,2)
  assert.deepEqual(info().fields,[])
  for(const changed of [{game:'other'}, {schema:true}, {schemaVersion:2}, {extra:[{event:'bad'}]}, {events:'wrong'}]){
    writeJSON(join(cur,'telemetry.json'),{...rootRegistry,...changed})
    assert.equal(info().registry,'invalid')
  }
  rmSync(join(cur,'telemetry.json'))
  for(const invalid of [{schema:2},[]]){
    writeJSON(join(cur,'record/telemetry.json'),invalid)
    const bad=info()
    assert.equal(bad.registry,'invalid')
    assert.equal(bad.binding.project,latest(dir,'prod')!.projectId)
  }
  writeJSON(join(cur,'telemetry.json'),{events:[{eventType:'result',elementId:'balance',fields:['coins']}]})
  assert.deepEqual(info().fields,[['result','balance','coins']])
})

test('history 从本地改版目录找回各批次的原卡和材料，不依赖公开回执',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'history-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const gameId='old-ladder',id='sound_garden_repeat'
  const batch=(epoch:string,startsAt:string,endsAt:string,extra:object={})=>{
    const folder=join(root,gameId,'revisions',randomUUID())
    mkdirSync(join(folder,'evidence'),{recursive:true})
    writeJSON(join(folder,'card.json'),{id,unit:'user',epoch,revision:'r_'+epoch,startsAt,endsAt,...extra})
    return folder
  }
  const first=batch('e_1','2026-12-01T00:00:00Z','2026-12-03T00:00:00Z',{localOnly:true})
  writeJSON(join(first,'cancelled.json'),{at:'2026-12-02T00:00:00Z'})
  batch('e_2','2026-12-04T00:00:00Z','2026-12-06T00:00:00Z')
  const history=(...args:string[])=>{
    const x=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',join(repo,'system/feedback.py'),
      'history',gameId,'--id',id,...args],{encoding:'utf8',env:{...process.env,CONTENT_RSI_V4_GAMES_DIR:root}})
    assert.equal(x.status,0,x.stdout)
    return JSON.parse(x.stdout)
  }
  assert.equal(history().count,2)
  const one=history('--epoch','e_1')
  assert.equal(one.count,1)
  assert.equal(one.records[0].state,'cancelled')
  assert.equal(one.records[0].localOnly,true)
  assert.equal(one.records[0].card,join(first,'card.json'))
  assert.equal(one.records[0].evidence,join(first,'evidence'))
})

test('验收期间标记暂停时保留已验收候选，不进入发布',async t=>{
  const {dir,run,calls,remove}=setup(()=>{
    writeJSON(join(dir,'game.json'),{...readGame(dir),localOnly:true})
  })
  t.after(remove)
  const {work}=await run('--plain')
  writeFileSync(join(work,'index.html'),'changed')
  await assert.rejects(run('--check','--publish'),/暂停发布/)
  assert.equal((await run('--status')).phase,'checked')
  assert.deepEqual(calls,[])
})

test('普通改版验收通过后接着发布，中断只续原单，回退也可一次完成',async t=>{
  const {run,calls,cur,base,remove}=setup()
  t.after(remove)
  const {work}=await run('--plain')
  await assert.rejects(run('--check','--publish'),/没有改动/)
  writeFileSync(join(work,'index.html'),'changed')
  await assert.rejects(run('--check','--publish','--cancel'))
  assert.deepEqual(calls,[])
  await assert.rejects(run('--check','--publish'),/paused/)
  assert.equal((await run('--status')).phase,'publishing')
  assert.deepEqual(calls,['staging'])
  await assert.rejects(run('--check','--publish'),/不可复验/)
  const done=await run('--publish')
  assert.equal(done.phase,'done')
  assert.deepEqual(done.releases.map(r=>[r.target,r.status,r.candidate]),[
    ['staging','live',true],['prod','live',true]])
  assert.deepEqual(calls,['staging','prod'])
  await run('--restore')
  assert.equal((await run('--check','--publish')).phase,'done')
  assert.equal(digestSource(cur),base.digest)
  assert.deepEqual(calls,['staging','prod','staging','prod'])
})

test('同作改版不动原件，两端中断沿原项目续办，可从上一版创建回退候选',async t=>{
  const {dir,cur,base,calls,run,remove}=setup()
  t.after(remove)
  const project=latest(dir,'prod')!.projectId
  const {work}=await run('--plain')
  assert.ok(!existsSync(join(work,'src/AGENTS.md')))
  assert.ok(existsSync(join(cur,'src/AGENTS.md')))
  assert.throws(()=>noRevision(dir))
  await assert.rejects(run('--check'),/没有改动/)
  writeFileSync(join(work,'index.html'),'changed')
  await run('--check')
  writeFileSync(join(work,'index.html'),'unverified')
  await assert.rejects(run('--publish'))
  assert.deepEqual(calls,[])
  writeFileSync(join(work,'index.html'),'changed')
  await assert.rejects(run('--publish'),/paused/)
  const interrupted=await run('--status')
  assert.equal(interrupted.phase,'publishing')
  assert.deepEqual(interrupted.releases.map(r=>[r.target,r.status,r.candidate]),[
    ['staging','live',true],['prod','live',false]])
  assert.deepEqual(calls,['staging'])
  assert.equal(digestSource(cur),base.digest)
  await assert.rejects(run('--cancel'))
  assert.equal((await run('--publish')).phase,'done')
  assert.equal(latest(dir,'prod')!.projectId,project)
  assert.equal(readGame(dir).current?.digest,digestSource(cur))
  assert.deepEqual(calls,['staging','prod'])
  const revision=JSON.parse(readFileSync(join(dir,'last-revision.json'),'utf8')).id
  assert.equal(digestSource((await run('--restore-from',revision)).work),base.digest)
  await run('--cancel')
  assert.equal(digestSource((await run('--restore')).work),base.digest)
  await run('--check')
  await run('--publish')
  assert.equal(digestSource(cur),base.digest)
  noRevision(dir)
})

test('验证发布标记与 Creator 替身核原绑定、旧单校验、部署、双端发布顺序',async t=>{
  const {dir,run,base,remove}=setup()
  t.after(remove)
  const {work}=await run('--plain')
  mkdirSync(join(work,'src'),{recursive:true})
  for(const f of ['events.ts','room-digest.ts','trial-schema.ts'])
    copyFileSync(join(repo,'method/foundation/1214/src',f),join(work,'src',f))
  writeFileSync(join(work,'index.html'),'<script type="module" src="/main.js"></script>')
  writeFileSync(join(work,'main.js'),"import {createGameEvents} from './src/events.ts';window.test=createGameEvents;")
  const prod={...base,dir,candidate:work,gameId:readGame(dir).gameId,digest:digestSource(work),runId:randomUUID(),
    cover:Buffer.from('test'),coverDigest:'a'.repeat(64),listing:{title:'test',description:'game'},listingDigest:'test'}
  for (const target of ['staging','prod'] as const){
    const prev=latest(dir,target)!, projectId=prev.projectId, task=randomUUID()
    const calls:string[]=[]
    let live=prev.taskId
    const stub:typeof commands=(_home,_temp,_signal,_binary,tags)=>({
      async build(cwd){
        assert.ok(tags)
        // 工坊不再依赖 Vite。日常单测校验参数和产物门禁，集成环境可传底座的真实构建模块。
        const entry=process.env.LOOPIT_TEST_VITE_ENTRY
        if(!entry){
          assert.ok(tags.VITE_RSI_CREATIVE_REV && tags.VITE_RSI_PUBLICATION_REV)
          mkdirSync(join(cwd,'dist'),{recursive:true})
          writeFileSync(join(cwd,'dist/game.js'),'const revision='+JSON.stringify(tags.VITE_RSI_PUBLICATION_REV))
          return
        }
        const {build}=await import(pathToFileURL(entry).href)
        await build({root:cwd,configFile:false,envFile:false,logLevel:'silent',define:{
          'import.meta.env.VITE_RSI_PUBLICATION_REV':JSON.stringify(tags.VITE_RSI_PUBLICATION_REV),
          'import.meta.env.VITE_RSI_CREATIVE_REV':JSON.stringify(tags.VITE_RSI_CREATIVE_REV)}})
      },
      async call(cwd,op){
        calls.push(op)
        const local=join(cwd,'.loopit/local')
        if(op==='deploy-colyseus'){
          assert.deepEqual(project(cwd),{projectId,taskId:prev.taskId})
          writeJSON(join(local,'delivery.json'),{task_id:task})
          return JSON.stringify({kind:'game.colyseus',status:'registered',projectId,deployment:{projectId,taskId:task,deployed:true}})
        }
        if(op==='publish'){
          writeJSON(join(local,'project.json'),{project_id:projectId,base_task_id:task})
          rmSync(join(local,'delivery.json'))
          return JSON.stringify({kind:'game.publication',status:'published',projectId,task_id:task})
        }
        if(op==='release')live=task
        return JSON.stringify([{projectId,status:'live',publication:{state:'live',task_id:live}}])
      }
    })
    const send=()=>publishTarget(prod,target,{profile:target,home:dir},undefined,new AbortController().signal,()=>{},0,true,stub)
    if(target==='staging'){
      live='external'
      await assert.rejects(send(),/回执未对应/)
      assert.deepEqual(calls.splice(0),['release-status'])
      live=prev.taskId
    }
    const result=await send()
    assert.equal(result.status,'live')
    assert.equal(result.projectId,projectId)
    assert.equal(result.baseTaskId,prev.taskId)
    assert.equal(result.publicationRev,'v3_'+prod.digest+'_'+prod.runId.replaceAll('-',''))
    assert.deepEqual(calls,['release-status','deploy-colyseus','publish','release','release-status'])
  }
})

test('计划冻结后，任一端基线换单即停',async t=>{
  const {dir,run,calls,remove}=setup()
  t.after(remove)
  await run('--plain')
  writeJSON(join(dir,'releases/prod.json'),{...latest(dir,'prod'),taskId:'new'})
  await assert.rejects(run('--check'),/偏离/)
  assert.deepEqual(calls,[])
})

test('原生底座按人和房间多组、不同权重及并行实绘，过期不分配',needsKit,async t=>{
  for(const unit of ['user','room'])for(const multi of [false,true]){
    const {dir,run,cur,remove}=setup()
    t.after(remove)
    for (const f of ['events.ts','room-digest.ts','trial-schema.ts']){
      copyFileSync(join(repo,'method/foundation/1214/src',f),join(cur,'src',f))
    }
    const digest=digestSource(cur)
    const g=readGame(dir)
    writeJSON(join(dir,'game.json'),{...g,current:{...g.current,digest}})
    for(const target of ['staging','prod'] as const)
      writeJSON(join(dir,'releases',target+'.json'),{...latest(dir,target),digest})
    const input=join(dir,'draft.json')
    const extra=multi?{arms:['A','B','C'],weights:[2,1,1],
      parallel:[{id:'side_note',maxDays:1,change:'换配色',unit,primary:'再次操作',arms:['old','blue','red']}]}:{}
    writeJSON(input,{id:'demo_hint',change:'换提示',unit,primary:'首次交货者中再次交货占比',maxDays:3,mdePp:5,...extra})
    const r=await run('--card',input)
    const module=(file:string)=>import(pathToFileURL(join(r.work,'src',file)).href)
    const {experiment}=await module('experiment.ts')
    const {createGameEvents}=await module('events.ts')
    const seen=new Set(), side=new Set()
    for(let i=0;i<80 && (seen.size<(multi?3:2) || (multi&&side.size<3));i++){
      const stages:string[]=[]
      const packets:Record<string,string|number>[]=[]
      const game=createGameEvents((e:{eventType:string,elementId:string,raw:Record<string,string|number>})=>{
        if(e.eventType==='gameplay_experiment'){stages.push(e.elementId);packets.push(e.raw)}
        return true
      })
      const roomId='seat_'+i,trialUser='player_'+i
      game.observe({active:true,ready:true,mode:'live',connection:'connected',roomId,trialUser})
      assert.equal(experiment(game,Date.now()-1000),undefined)
      assert.equal(experiment(game,Date.now()+5*86400000),undefined)
      if(multi){
        assert.equal(experiment(game,Date.now()+3*3600000),undefined)
        assert.equal(experiment(game,Date.now()+2*86400000,'side_note'),undefined)
      }
      const client=experiment(game,Date.now()+3*3600000,multi?'demo_hint':undefined)
      const evidence={authenticated:true,identitySource:'platform',identityStatus:'known',lateIdentity:false,
        accountSwitched:false,internalOverride:false,forcedOverride:false,foreground:true,mode:'live',accountEpoch:1,
        platformUserId:trialUser,roomId,roomSource:'room.roomId',sameSeat:true,seated:true}
      const assignment=client.assign(evidence)
      assert.ok(assignment.ok,assignment.reason || game.trialError())
      const start=client.beginOpportunity(evidence),{arm,opportunityId:id}=start
      assert.ok(start.ok,start.reason)
      assert.ok(client.deliver(id,{...evidence,deliveredArm:arm,fallback:false}).ok)
      assert.ok(client.confirmRender(id,{...evidence,painted:true,visible:true,renderedArm:arm,
        controlUnchanged:arm==='A',treatmentApplied:arm!=='A'},()=>evidence).ok)
      assert.equal(stages.length,5)
      assert.ok(packets.every(p=>p.assigned_arm===arm && p.split_bp===(multi&&arm!=='A'?2500:5000)))
      assert.equal(packets[4].rendered_arm,arm)
      if(multi){
        const other=experiment(game,Date.now()+3*3600000,'side_note')
        assert.ok(other.assign(evidence).ok)
        const o=other.beginOpportunity(evidence)
        assert.ok(o.ok)
        assert.equal(other.deliver(o.opportunityId,{...evidence,deliveredArm:o.arm==='old'?'blue':'old',fallback:false}).ok,false)
        assert.equal(packets[5].exp_id,'side_note')
        assert.notEqual(packets[5].split_epoch,packets[0].split_epoch)
        assert.equal(client.state().arm,arm)
        side.add(o.arm)
      }
      seen.add(arm)
    }
    assert.equal(seen.size,multi?3:2)
    if(multi)assert.deepEqual([...side].sort(),['blue','old','red'])
    writeFileSync(r.card!,'{}')
    await assert.rejects(run('--check'),/卡已变更/)
  }
})
