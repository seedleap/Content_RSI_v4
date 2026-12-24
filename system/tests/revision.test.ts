import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { copyFileSync, readFileSync, realpathSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { copySource, digestSource, repo, sha, writeJSON } from '../workshop/files.ts'
import { readGame, type Game, type Evidence } from '../workshop/ledger.ts'
import { commands, project } from '../release/loopit.ts'
import { latest, publishTarget } from '../release/index.ts'
import { noRevision, revise } from '../revision.ts'
import { launchCard, confirmLaunch, launchPaths, checkLaunch, refreshCatalog, kit, kitDir } from '../trial.ts'
import { create, bind, instructions, savePrototype, integrate } from '../workshop/game.ts'
import { audit } from '../workshop/check.ts'
import { installBase, pinnedFiles } from '../workshop/foundation.ts'
import { writeProbe } from './probe.ts'
import { openDraft } from '../workshop/workspace.ts'
import { createGameEvents, validTrack } from '../../method/foundation/1214/src/events.ts'

// 分流客户端是私有组件。本机未放置时跳过需要真实客户端的用例，放置方法见 README。
const privateKit=Object.keys(kit).every(name=>existsSync(join(kitDir,name)))
const needsKit={skip:!privateKit && '本机未放置私有分流客户端 .Content_RSI_v4/trial-kit/'}

test('普通首发只在接入轮给一页说明，实验说明由仓库显式路由',()=>{
  const text=(path:string)=>readFileSync(join(repo,path),'utf8').replaceAll('\r\n','\n').trim()
  const page=text('.agents/skills/loopit-content-iteration/references/01-首发埋点.md')
  assert.ok(text('method/prompts/integrate.md').endsWith(page))
  assert.ok(!text('method/prompts/create.md').includes(page))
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

// 依次为 SDK retry 前、对方移动改为底座回放前、试玩转正式改为不重建场景前、读写档失败改为一直重试前的底座。
for(const before of ['10f83fa91f5d11e4c7b9cc9994fe864990d4e741','7b112c1','2bc4c74','3203619'])
test('改版只接受与原签收一致的整套旧版 1214，保留原作，发布续办不覆盖底座 '+before.slice(0,7),async t=>{
  if(spawnSync('git',['cat-file','-e',before+'^{commit}'],{cwd:repo}).status!==0)
    return t.skip('浅克隆未包含这一版历史底座')
  const {dir,cur,run,remove}=setup(audit)
  t.after(remove)
  installBase(dir)
  const template=join(dir,'loopit')
  rmSync(cur,{recursive:true})
  // 从历史提交还原受保护文件，测试运行时不联网，正式验收不依赖 Git。
  for(const file of pinnedFiles)
    writeFileSync(join(template,file),execFileSync('git',['show',before+':method/foundation/1214/'+file],{cwd:repo}))
  writeProbe(template)
  renameSync(template,cur)
  const digest=digestSource(cur), game=readGame(dir)
  game.current!.digest=digest
  writeJSON(join(dir,'game.json'),game)
  for(const target of ['staging','prod'] as const)
    writeJSON(join(dir,'releases',target+'.json'),{...latest(dir,target),digest})
  const {work}=await run('--plain')
  writeFileSync(join(work,'README.md'),'Play the new test round.')
  assert.throws(()=>audit(work),/1214 底座缺少或改动了/)
  assert.throws(()=>audit(work,join(repo,'method/foundation/1214')),/1214 底座缺少或改动了/)
  // 混入一个两版之间确实不同的现行文件。
  const mixed=pinnedFiles.find(file=>file!=='src/events.ts' &&
    !readFileSync(join(cur,file)).equals(readFileSync(join(repo,'method/foundation/1214',file))))
  assert.ok(mixed)
  copyFileSync(join(repo,'method/foundation/1214',mixed),join(work,mixed))
  await assert.rejects(run('--check'),error=>String(error).includes(mixed))
  // 相同的非法混合版即便被同时传入，也不能自行建立信任。
  assert.throws(()=>audit(work,work),/1214 底座缺少或改动了/)
  copyFileSync(join(cur,mixed),join(work,mixed))
  const server='server/game.ts'
  writeFileSync(join(work,server),'invalid')
  await assert.rejects(run('--check'),/server\/game\.ts/)
  copyFileSync(join(cur,server),join(work,server))
  assert.equal((await run('--check')).phase,'checked')
  assert.equal(digestSource(cur),digest)
  await assert.rejects(run('--publish'),/paused/)
  assert.equal((await run('--publish')).phase,'done')
  const restored=await run('--restore')
  assert.equal(digestSource(restored.work),digest)
  assert.equal((await run('--check')).phase,'checked')
})

test('恢复跨埋点版本只允许同项目、已签收、完全一致的历史归档',async t=>{
  const before='10f83fa91f5d11e4c7b9cc9994fe864990d4e741'
  if(spawnSync('git',['cat-file','-e',before+'^{commit}'],{cwd:repo}).status!==0)
    return t.skip('浅克隆未包含原始 1214 底座')
  const {dir,cur,run,remove}=setup(audit)
  t.after(remove)
  installBase(dir)
  const template=join(dir,'loopit')
  rmSync(cur,{recursive:true})
  for(const file of pinnedFiles)
    writeFileSync(join(template,file),execFileSync('git',['show',before+':method/foundation/1214/'+file],{cwd:repo}))
  writeProbe(template)
  renameSync(template,cur)
  const digest=digestSource(cur),game=readGame(dir)
  game.current!.digest=digest
  writeJSON(join(dir,'game.json'),game)
  for(const target of ['staging','prod'] as const)
    writeJSON(join(dir,'releases',target+'.json'),{...latest(dir,target),digest})
  const promoted=await run('--plain')
  assert.deepEqual(readFileSync(join(promoted.work,'src/events.ts')),readFileSync(join(repo,'method/foundation/1214/src/events.ts')))
  assert.equal(digestSource(cur),digest)
  writeFileSync(join(promoted.work,'README.md'),'New gameplay with a required fix.')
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
  const old=JSON.parse(readFileSync(stateFile,'utf8'))
  delete old.restoreFrom
  writeJSON(stateFile,{...old,phase:'editing',retired:['previous_test']})
  assert.equal((await run('--check')).phase,'checked')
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
  const plain=await run('--plain')
  for(const file of ['src/events.ts','README.md'])copyFileSync(join(archived,file),join(plain.work,file))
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
  rmSync(join(dir,'releases/prod.json'))
  refreshCatalog(dirname(dir),m=>warnings.push(m),cfg)
  assert.equal(warnings.length,1)
  assert.equal(readFileSync(catalog,'utf8'),first)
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

test('旧作按原编号准备实验草稿，不编造新回执或开放发布',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'legacy-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const gameId='old-ladder',dir=join(root,gameId),cur=join(dir,'current')
  mkdirSync(join(dir,'origin'),{recursive:true})
  mkdirSync(join(cur,'src'),{recursive:true})
  writeFileSync(join(cur,'src/Game.tsx'),'export {}')
  const digest=digestSource(cur)
  const projectId=randomUUID(), stagingId=randomUUID(),taskId=randomUUID()
  writeJSON(join(dir,'origin/record.json'),{gameId,projectId,stagingId,holds:['release_mismatch']})
  const proof=(id:string)=>({publication:{projectId,taskId:id,visibility:'public',state:'live'}})
  const record=join(dir,'origin/verified.json')
  writeJSON(record,{prod:{first:proof(taskId),second:proof(taskId),stable:true}})
  const draft=join(repo,'.agents/skills/loopit-content-iteration/assets/实验卡.json')
  const run=(...args:string[])=>revise(dir,args,new AbortController().signal,()=>{})
  const sampleOnly=join(repo,'.agents/skills/loopit-content-iteration/assets/多人邀请.json')
  await assert.rejects(run('--card',sampleOnly),/endsAt/)
  assert.ok(!existsSync(join(dir,'revisions')))
  const r=await run('--card',draft)
  assert.equal(r.project,projectId)
  const first=JSON.parse(readFileSync(r.card!,'utf8'))
  assert.equal(first.gameId,gameId)
  assert.equal(first.baseDigest,digest)
  assert.equal(first.sourceTask,taskId)
  assert.ok(first.rationale.length && first.sources.length)
  assert.equal(Date.parse(first.endsAt)-Date.parse(first.startsAt),2*86400000)
  assert.ok('localOnly' in r && r.localOnly)
  assert.equal(r.feedback,join(dirname(r.card!),'feedback.md'))
  assert.ok(existsSync(join(r.work,'src/experiment-plan.ts')))
  assert.equal((await run('--status')).work,r.work)
  await assert.rejects(run('--publish'),/禁止发布/)
  await assert.rejects(run('--card',draft),/已有/)
  writeJSON(record,{prod:{first:proof(taskId),second:proof(randomUUID()),stable:true}})
  await assert.rejects(run('--check'),/公开核验未匹配/)
  await run('--cancel')
  writeJSON(record,{prod:{first:proof(taskId),second:proof(taskId),stable:true}})
  const direct=await run('--plain')
  assert.equal(direct.card,undefined)
  assert.ok(!existsSync(join(dirname(direct.work),'card.json')))
  assert.ok('mode' in direct && direct.mode==='direct')
  assert.equal(digestSource(direct.work),digest)
  assert.ok(!existsSync(join(direct.work,'src/experiment-plan.ts')))
  mkdirSync(join(direct.work,'public'))
  writeJSON(join(direct.work,'public/loopit-project-metadata.json'),{projectId:'',referenceRuntimeVersion:'test'})
  const status=await run('--status')
  assert.ok('changedBindingFields' in status)
  assert.deepEqual(status.changedBindingFields,['projectId','referenceRuntimeVersion'])
  await assert.rejects(run('--publish'),/禁止发布/)
  await run('--cancel')
  rmSync(record)
  writeJSON(join(dir,'game.json'),{gameId,status:'ready',adoption:{projectId,stagingId}})
  const follow=join(root,'follow.json')
  const endsAt=new Date((Math.floor(Date.now()/3600000)+72)*3600000).toISOString()
  writeJSON(follow,{id:first.id,unit:'user',primary:'本人首次触碰后十秒内再次触碰',change:'联动视觉与音量',maxUnits:800,endsAt})
  const imported=await run('--card',follow)
  const second=JSON.parse(readFileSync(imported.card!,'utf8'))
  assert.equal(second.endsAt,endsAt)
  assert.notEqual(second.epoch,first.epoch)
  assert.notEqual(second.revision,first.revision)
  assert.equal(second.maxUnits,800)
  const history=(...args:string[])=>{
    const x=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',join(repo,'system/feedback.py'),
      'history',gameId,'--id',first.id,...args],{encoding:'utf8',env:{...process.env,CONTENT_RSI_V4_GAMES_DIR:root}})
    assert.equal(x.status,0,x.stdout)
    return JSON.parse(x.stdout)
  }
  assert.equal(history().count,2)
  const one=history('--epoch',first.epoch)
  assert.equal(one.count,1)
  assert.equal(one.records[0].state,'cancelled')
  assert.equal(one.records[0].card,r.card)
  assert.equal(one.records[0].evidence,join(dirname(r.card!),'evidence'))
  assert.ok('scope' in imported && imported.scope==='legacy_project_only')
  assert.ok(!existsSync(join(dir,'releases')))
  assert.equal(digestSource(cur),digest)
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
