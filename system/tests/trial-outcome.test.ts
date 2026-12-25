import assert from 'node:assert/strict'
import { test } from 'node:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { kit, kitDir, outcomeRegistration, prepareCard, reschedule, verifyClient, type Card } from '../trial.ts'
import { repo } from '../workshop/files.ts'
import { releaseTags } from '../release/revs.ts'

const id='a'.repeat(32)
const revision='r_'+id
const env=releaseTags('b'.repeat(64),id)!
const tag=env.VITE_RSI_PUBLICATION_REV
const card:Card={id:'room_check',unit:'room',epoch:'e_'+id,revision,startsAt:'2030-01-01T00:00:00Z',
  endsAt:'2030-01-03T00:00:00Z',change:'change',primary:'test',
  metric:{event:'action_result',element:'first_training',seconds:10}}
const hasKit=Object.keys(kit).every(name=>existsSync(join(kitDir,name)))
const skip=hasKit?false:'需要本机私有分流客户端'
const milestone={event:'round_or_milestone',element:'first_crossing',seconds:90}
test('只配置登记的整房或核心结果，普通按人事件和无指标卡沿用原代码',()=>{
  assert.equal(outcomeRegistration({...card,metric:undefined}),'')
  assert.equal(outcomeRegistration({...card,unit:'user'}),'')
  assert.match(outcomeRegistration({...card,unit:'user',metric:milestone}),/first_crossing/)
  assert.equal(outcomeRegistration(card),outcomeRegistration({...card,startsAt:'2030-01-02T00:00:00Z'}))
})

async function setup(c:Card, cleanup:(fn:()=>void)=>void,prod=true,legacy=false,platform=false) {
  const root=mkdtempSync(join(tmpdir(),'trial-outcome-'))
  cleanup(()=>rmSync(root,{recursive:true,force:true}))
  const work=join(root,'work'),src=join(work,'src')
  mkdirSync(src,{recursive:true})
  const sdk=join(work,'node_modules/@seedleap/loopit-runtime')
  if(platform){
    mkdirSync(sdk,{recursive:true})
    writeFileSync(join(work,'package.json'),JSON.stringify({type:'module',dependencies:{'@seedleap/loopit-runtime':'test'}}))
    writeFileSync(join(sdk,'package.json'),'{"type":"module","exports":"./index.js"}')
    writeFileSync(join(sdk,'index.js'),`
      export const log=[]
      export function reportCustomProjectEvent(e){log.push(e);return true}
    `)
  }
  if(legacy)writeFileSync(join(src,'events.ts'),'export const customGameEvent = 1')
  else for(const name of ['events.ts','room-digest.ts','trial-schema.ts'])
    copyFileSync(join(repo,'method/foundation/1214/src',name),join(src,name))
  const pins={}
  prepareCard(pins,c,work,true)
  verifyClient(work,c,pins)
  const runtime=legacy?'trial-runtime/events.ts':'events.ts'
  const f=join(src,runtime)
  // Simulate the same two constants as the release build. Do not supply instance or room metadata.
  writeFileSync(f,'Object.assign(import.meta,{env:'+JSON.stringify({PROD:prod,...env})+'})\n'+readFileSync(f,'utf8'))
  if(platform){
    const client=join(src,'trial-client.ts')
    writeFileSync(client,'Object.assign(import.meta,{env:'+JSON.stringify({PROD:prod,...env})+'})\n'+readFileSync(client,'utf8'))
  }
  const load=(name:string)=>import(pathToFileURL(join(src,name)).href)
  const {experiment}=await load('experiment.ts')
  const {createGameEvents}=await load(runtime)
  const raw:Record<string,any>[]=[]
  function session(i:number,accept=true,canReport=()=>true) {
    const trialUser='player_'+i,roomId='test_room_'+i
    const state={active:true,ready:true,mode:'live',connection:'connected',roomId,trialUser}
    const evidence={authenticated:true,identitySource:'platform',identityStatus:'known',lateIdentity:false,
      accountSwitched:false,internalOverride:false,forcedOverride:false,foreground:true,mode:'live',accountEpoch:1,
      platformUserId:trialUser,roomId,roomSource:'room.roomId',sameSeat:true,seated:true}
    const game=createGameEvents((e:Record<string,any>)=>{raw.push(e);return accept},undefined,canReport)
    game.observe(state)
    return {state,evidence,game,bind:(name=c.id)=>experiment(game,Date.parse(c.startsAt)+1000,name).assign(evidence)}
  }
  const received=platform?(await import(pathToFileURL(join(sdk,'index.js')).href)).log:[]
  return {raw,session,work,pins,received,createGameEvents,experiment}
}
test('旧桥过滤核心事件时，平台仍在每次真实分配后独立收到完整版本，不要求机会或结果',{skip},async t=>{
  for(const unit of ['room','user'] as const){
    const x=await setup({...card,unit},fn=>t.after(fn),true,true,true)
    const groups=new Set<string>()
    for(let i=1;i<80 && groups.size<2;i++){
      const {state,evidence}=x.session(i)
      const game=x.createGameEvents((e:Record<string,any>)=>e.eventType==='gameplay_experiment')
      game.observe(state)
      assert.equal(x.experiment(game,Date.parse(card.endsAt)),undefined)
      const client=x.experiment(game,Date.parse(card.startsAt)+1)
      const count=x.received.length
      assert.ok(client.assign(evidence).ok)
      groups.add(client.state().arm)
      assert.deepEqual(x.received.slice(count),[{eventType:'iteration_version',elementId:'public',
        elementType:'game',raw:{creative_rev:tag}}])
      client.assign(evidence)
      assert.equal(x.received.length,count+1)
    }
    assert.equal(groups.size,2)
    const count=x.received.length
    assert.equal(x.session(90,false).bind().ok,false)
    assert.equal(x.received.length,count)
  }
  for(const [prod,legacy] of [[false,true],[true,false]]){
    const x=await setup(card,fn=>t.after(fn),prod,legacy,true)
    assert.ok(x.session(91).bind().ok)
    assert.equal(x.received.length,0)
  }
})
const paired:Card={...card,metric:{...milestone,missElement:'run_failed',outcomeVersion:2}}
test('普通额度用完仍可分配，已绑定的整房结果可用余量，旧房和未登记事件不继承',{skip},async t=>{
  for (const legacy of [false,true]) {
    const metric={event:'gameplay_outcome',element:'complete',seconds:60}
    const {raw,session}=await setup({...card,metric},fn=>t.after(fn),true,legacy)
    const {game,state,bind}=session(7)
    for (let i=0;i<8;i++)assert.ok(game.track('feedback_state','tap'))
    assert.equal(game.track(metric.event,metric.element),false)
    assert.ok(bind().ok)
    const assignment=raw.at(-1)!.raw
    assert.equal(game.track(metric.event,'another'),false)
    assert.ok(game.track(metric.event,metric.element))
    for (const field of ['rid','assigned_arm','play_inst']) {
      assert.ok(assignment[field])
      assert.equal(raw.at(-1)!.raw[field],assignment[field])
    }
    game.observe({...state,roomId:'changed'})
    assert.equal(game.track(metric.event,metric.element),false)
  }
})
test('只为新登记的房间双终局生成同一条归属路由',()=>{
  assert.equal(outcomeRegistration({...card,metric:{...milestone,missElement:'old'}}),
    outcomeRegistration({...card,metric:milestone}))
  assert.equal(outcomeRegistration(paired).match(/registerTrialOutcome\(/g)?.length,1)
  assert.match(outcomeRegistration(paired),/"missElement":"run_failed"/)
  assert.throws(()=>outcomeRegistration({...card,metric:{...milestone,outcomeVersion:2,missElement:milestone.element}}))
})
test('整房互斥结局保留原房、成员、版本和真实冲突，失焦、换房不补负例',{skip},async t=>{
  for(const legacy of [false,true]){
    const {raw,session}=await setup(paired,fn=>t.after(fn),true,legacy)
    let focused=true
    const s=session(3,true,()=>focused)
    assert.ok(s.bind().ok)
    const assigned=raw.at(-1)!.raw
    const n=raw.length
    focused=false
    assert.equal(s.game.milestone('run_failed'),false)
    assert.equal(raw.length,n)
    focused=true
    for(const key of ['run_failed','first_crossing']){
      assert.ok(s.game.milestone(key))
      const row=raw.at(-1)!
      assert.equal(row.elementId,key)
      assert.equal(row.raw.experiment_id,assigned.exp_id)
      assert.equal(row.raw.allocation_epoch,assigned.split_epoch)
      assert.equal(row.raw.experiment_id,paired.id)
      assert.equal(row.raw.allocation_epoch,paired.epoch)
      for(const k of ['assigned_arm','play_inst','rid']){
        assert.ok(assigned[k])
        assert.equal(row.raw[k],assigned[k])
      }
      assert.equal(row.raw.creative_rev,tag)
      assert.equal(row.raw.publication_rev,tag)
    }
    assert.equal(raw.length,n+2)
    s.game.observe({...s.state,roomId:'other_room'})
    assert.ok(s.game.milestone('run_failed','other'))
    assert.equal(raw.at(-1)!.raw.play_inst,undefined)
    const denied=session(4,false)
    assert.equal(denied.bind().ok,false)
    denied.game.milestone('run_failed')
    assert.equal(raw.at(-1)!.raw.rid,undefined)
  }
})
test('旧作副本自带实验依赖，保留同名业务文件，换房后不沿用原分配',{skip},async t=>{
  const {session,raw,work}=await setup({...card},fn=>t.after(fn),true,true)
  assert.equal(readFileSync(join(work,'src/events.ts'),'utf8'),'export const customGameEvent = 1')
  const {bind,game,state}=session(7)
  assert.ok(bind().ok)
  const a=raw.at(-1)!.raw
  assert.ok(game.track('action_result','first_training'))
  const result=raw.at(-1)!.raw
  assert.equal(result.rid,a.rid)
  assert.equal(result.play_inst,a.play_inst)
  assert.equal(result.publication_rev,tag)
  assert.ok(result.rid && result.play_inst)
  game.observe({...state,roomId:'another_room'})
  game.track('action_result','first_training')
  assert.equal(raw.at(-1)!.raw.rid,undefined)
})
test('空旧作和改期可加载，丢失依赖或同名冲突不静默覆盖',{skip},async t=>{
  const root=mkdtempSync(join(tmpdir(),'legacy-client-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const work=join(root,'work'),src=join(work,'src'),pins={},c={...card}
  mkdirSync(src,{recursive:true})
  prepareCard(pins,c,work,true)
  reschedule(c,work,'2034-01-01T00:00:00Z',pins)
  verifyClient(work,c,pins)
  assert.equal(typeof (await import(pathToFileURL(join(src,'experiment.ts')).href)).experiment,'function')
  const name=join(src,'trial-runtime/room-digest.ts')
  rmSync(name)
  assert.throws(()=>verifyClient(work,c,pins),/依赖已改变/)
  writeFileSync(name,'export const privateGameCode = 1')
  assert.throws(()=>prepareCard({},c,work,true),/同名冲突/)
  assert.equal(readFileSync(name,'utf8'),'export const privateGameCode = 1')
})
test('真实客户端两臂绑定原分配，更新房间和身份后不沿用；非目标事件不变',{skip},async t=>{
  const c=structuredClone(card)
  const {raw,session,work,pins}=await setup(c,fn=>t.after(fn))
  const arms=new Set()
  for(let i=0;i<80 && arms.size<2;i++) {
    const {game,state,bind}=session(i)
    const record=()=>{assert.ok(game.track('action_result','first_training',{amount:1}));return raw.at(-1)!.raw}
    assert.equal(record().assigned_arm,undefined)
    const a=bind()
    assert.ok(a.ok,a.reason||game.trialError())
    const assignment=raw.at(-1)!.raw
    const count=raw.length
    const out=record()
    assert.equal(raw.length,count+1)
    arms.add(out.assigned_arm)
    assert.equal(out.amount,1)
    assert.equal(out.experiment_id,c.id)
    assert.equal(out.allocation_epoch,c.epoch)
    assert.equal(out.creative_rev,revision)
    assert.equal(out.publication_rev,tag)
    assert.match(out.rid,/^[0-9a-f]{64}$/)
    for(const key of ['assigned_arm','play_inst','rid'])assert.equal(out[key],assignment[key])
    assert.ok(!Object.values(out).some(x=>x===state.trialUser || x===state.roomId))
    assert.equal(game.track('action_result','first_training',{rid:'fake'}),false)
    assert.ok(game.track('action_result','other',{amount:1}))
    assert.equal(raw.at(-1)!.raw.experiment_id,undefined)
    game.observe({...state,roomId:'changed_room'})
    assert.equal(record().assigned_arm,undefined)
  }
  assert.equal(arms.size,2)
  const s=session(81)
  assert.ok(s.bind().ok)
  s.game.observe({...s.state,trialUser:'switched'})
  assert.ok(s.game.track('action_result','first_training'))
  assert.equal(raw.at(-1)!.raw.play_inst,undefined)
  reschedule(c,work,'2030-01-01T01:00:00Z')
  verifyClient(work,c,pins)
})
test('核心里程碑保留公开版本，不重复上报，附加实例与实验标记',{skip},async t=>{
  const c:Card={...card,unit:'user',metric:milestone}
  const {raw,session}=await setup(c,fn=>t.after(fn))
  const s=session(4)
  assert.ok(s.bind().ok)
  const assigned=raw.at(-1)!.raw
  assert.ok(s.game.milestone('first_crossing'))
  const e=raw.at(-1)!.raw
  assert.equal(e.play_inst,assigned.play_inst)
  assert.equal(e.assigned_arm,assigned.assigned_arm)
  assert.equal(e.creative_rev,tag)
  assert.equal(e.publication_rev,tag)
  assert.equal(e.experiment_id,c.id)
  assert.equal(e.rid,undefined)
  assert.equal(s.game.milestone('first_crossing'),false)
  assert.equal(raw.filter(x=>x.elementId==='first_crossing').length,1)
})
test('并行实验命中同一结果不任选一组，不复制事件；失败分配与预览不串组',{skip},async t=>{
  const c:Card={...card,parallel:[{...card,id:'second',epoch:card.epoch+'_2'}]}
  const {raw,session}=await setup(c,fn=>t.after(fn))
  const s=session(5)
  assert.ok(s.bind().ok)
  assert.ok(s.bind('second').ok)
  const n=raw.length
  assert.ok(s.game.track('action_result','first_training'))
  assert.equal(raw.length,n+1)
  assert.equal(raw.at(-1)!.raw.assigned_arm,undefined)
  const rejected=session(9,false)
  assert.equal(rejected.bind().ok,false)
  rejected.game.track('action_result','first_training')
  assert.equal(raw.at(-1)!.raw.assigned_arm,undefined)
  const dev=await setup(card,fn=>t.after(fn),false)
  const sample=dev.session(7)
  assert.ok(sample.bind().ok)
  sample.game.track('action_result','first_training')
  assert.equal(dev.raw.at(-1)!.raw.assigned_arm,undefined)
})
