import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGameEvents } from '../../method/foundation/1214/src/events.ts'

const live = { active:true,ready:true,mode:'live',connection:'connected',roomId:'room_one',trialUser:'user_one' } as const
function scenario() {
  const sent:string[]=[]
  let time=0, visible=true, acknowledged=true
  const events=createGameEvents(e=>{sent.push(e.eventType+'/'+e.elementId);return acknowledged},()=>time,()=>visible)
  events.observe(live)
  const fill=(n=8)=>{for(let i=0;i<n;i++)assert.equal(events.track('feedback_state','tap'),true)}
  return {events,sent,fill,at:(ms:number)=>{time=ms},show:(ok:boolean)=>{visible=ok},accept:(ok:boolean)=>{acknowledged=ok}}
}

test('快速首操的业务详情立即发一次，普通流量和总上限不变',async()=>{
  const {events:g,at,sent}=scenario()
  for (const ms of [37,120,405,438,520,573,573,573]){
    at(ms)
    assert.ok(g.track('tutorial_state','step'))
  }
  assert.equal(g.track('goal_state','next'),false)
  at(904)
  assert.equal(g.track('challenge_start','run'),false)
  at(905)
  assert.ok(g.firstAction('launch'))
  assert.ok(g.track('gameplay_launch','detail'))
  assert.deepEqual(sent.slice(-2),['first_core_action/launch','gameplay_launch/detail'])
  assert.equal(g.track('feedback_state','another'),false)
  assert.equal(g.trackError(),'rate')
  assert.ok(g.track('cycle_complete','one'))
  assert.ok(g.milestone('bonus'))
  assert.equal(g.track('goal_state','extra'),false)
  assert.equal(g.track('action_result','extra'),false)
  at(5000)
  await Promise.resolve()
  assert.equal(sent.filter(x=>x==='gameplay_launch/detail').length,1)
  assert.ok(g.track('feedback_state','fresh'))
})

test('一条同步详情共用结果余量，不能积攒、跨轮或由重复里程碑获取',async()=>{
  const {events:g,fill}=scenario()
  fill()
  assert.ok(g.milestone('first'))
  assert.ok(g.milestone('second'))
  assert.ok(g.track('goal_state','one'))
  assert.equal(g.track('goal_state','two'),false)
  assert.equal(g.milestone('second'),false)
  assert.equal(g.track('goal_state','three'),false)
  assert.ok(g.milestone('third'))
  await Promise.resolve()
  assert.equal(g.track('goal_state','late'),false)
  assert.ok(g.firstAction('real'))
  assert.ok(g.track('goal_state','four'))
  assert.equal(g.firstAction('real'),false)
})

test('没有有效回执、换座、暂停和刷新不能借用优先级',()=>{
  for(const state of ['reconnect','room','suspend','identity','snapshot','practice','inactive']){
    const {events:g,fill}=scenario()
    fill()
    assert.ok(g.firstAction('launch'))
    if(state==='suspend')g.suspend()
    else if(state==='identity')g.observe({...live,trialUser:'other'})
    else if(state==='room')g.observe({...live,roomId:'room_two'})
    else if(state==='inactive')g.observe({...live,active:false})
    else if(state==='practice')g.observe({...live,mode:'practice'})
    else if(state==='reconnect')g.observe({...live,connection:'reconnecting'})
    else g.observe(live)
    assert.equal(g.track('goal_state','retry'),false,state)
    g.observe(live)
    assert.equal(g.track('goal_state','new'),false,state)
  }
})

test('校验、前台、正式座位和未知送达边界照旧，绝不补发',async()=>{
  const {events:g,fill,sent,show,accept}=scenario()
  fill()
  show(false)
  assert.equal(g.firstAction('early'),false)
  show(true)
  assert.equal(g.track('goal_state','early'),false)
  assert.ok(g.firstAction('real'))
  assert.equal(g.track('goal_state','detail',{player_id:'x'}),false)
  assert.equal(g.trackError(),'invalid_or_sensitive')
  assert.equal(g.track('goal_state','reuse'),false)
  assert.ok(g.milestone('next'))
  show(false)
  assert.equal(g.track('goal_state','detail'),false)
  show(true)
  assert.equal(g.track('goal_state','detail'),false)
  assert.ok(g.milestone('follow'))
  accept(false)
  assert.equal(g.track('goal_state','submitted'),true)
  accept(true)
  await Promise.resolve()
  assert.equal(sent.filter(x=>x==='goal_state/submitted').length,1)
  assert.ok(!sent.includes('goal_state/detail'))
})

test('每分钟预留十条，触顶后不积压或回放，窗口到期再收新事件',()=>{
  const {events:g,sent,at,fill}=scenario()
  for(let i=0;i<14;i++){at(i*1000);fill(i<13?8:6)}
  at(15000)
  assert.equal(g.track('feedback_state','too_many'),false)
  for(let i=0;i<10;i++){
    assert.ok(g.milestone('level','n'+i))
    assert.ok(g.track('goal_state','level'))
  }
  at(16000)
  assert.ok(g.firstAction('launch'))
  assert.equal(g.track('goal_state','full'),false)
  assert.equal(g.trackError(),'rate')
  at(60000)
  assert.equal(g.track('goal_state','too_many'),false)
  assert.ok(g.track('action_result','new'))
  assert.equal(sent.includes('goal_state/full'),false)
})

test('收银台结果不受前后台、断线和结算限制，其余事件照旧拒绝',()=>{
  const away={
    hidden:{...live,active:false,mode:'blocked'},reconnect:{...live,mode:'blocked',connection:'reconnecting',roomId:undefined},
    loading:{...live,mode:'practice'},ended:{...live,mode:'blocked',ended:true},
  } as const
  for(const [name,state] of Object.entries(away)){
    const {events:g,sent,show}=scenario()
    g.observe(state)
    show(false)
    assert.ok(g.track('gameplay_purchase_result','shop',{product:'coin_pouch',price:80,outcome:'cancelled'}),name)
    assert.equal(sent.at(-1),'gameplay_purchase_result/shop')
    assert.equal(g.track('gameplay_purchase_start','shop',{product:'coin_pouch',price:80}),false,name)
    assert.equal(g.track('gameplay_shop_open','shop'),false,name)
  }
  const {events:g,fill}=scenario()
  // 普通事件用满后结果仍有余量，总上限、字段校验和进游之前的拒绝不变。
  fill()
  assert.equal(g.track('gameplay_purchase_start','shop'),false)
  assert.ok(g.track('gameplay_purchase_result','shop',{outcome:'unknown',code:'TIMEOUT'}))
  assert.ok(g.track('gameplay_purchase_result','shop',{outcome:'delivered'}))
  assert.equal(g.track('gameplay_purchase_result','shop',{outcome:'delivered'}),false)
  assert.equal(g.trackError(),'rate')
  const fresh=scenario().events
  assert.equal(fresh.track('gameplay_purchase_result','shop',{token:'x'}),false)
  assert.equal(fresh.trackError(),'invalid_or_sensitive')
  assert.equal(createGameEvents(()=>true).track('gameplay_purchase_result','shop'),false)
})
