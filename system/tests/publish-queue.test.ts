// 队列怎么发布：断线后降速、只停发布、一直试发到恢复，以及和人工暂停、重启、重复发布的关系。
// 替身命令按真实格式写回执，时钟可以拨动。只用临时游戏库，不联系平台。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { defaultPublish, queue } from '../queue/index.ts'
import { notify } from '../queue/notify.ts'
import { defaultMax } from '../queue/ramp.ts'
import { createRunner, probeGap, type Deps } from '../queue/run.ts'
import { openStore, type Config } from '../queue/store.ts'
import { CommandFailure } from '../release/diagnostics.ts'
import { latest, type Receipt } from '../release/index.ts'
import type { Target } from '../release/loopit.ts'
import { ping } from '../release/reach.ts'
import { nextStep } from '../release/recovery.ts'
import { writeJSON } from '../workshop/files.ts'
import { create } from '../workshop/game.ts'

const minute = 60*1000
const failure = (command:string, stderr:string, ms=9) => new CommandFailure('loopit',command,ms,{code:1,stderr})
const cut = failure('publish','Tool call /tools/request failed: tool_unavailable - fetch failed\nloopit: fetch failed')
const stalled = failure('deploy-colyseus','loopit: fetch failed',404312)
const locked = failure('deploy-colyseus','loopit: The API Key was refused. It may be revoked or expired.')
const broken = failure('deploy-colyseus','loopit: The game declares an unsupported room')
// live 发成，bumpy 是中途在原交付里再试过才发成。review 传上去了等审核。cut、stalled 断线和超时。
// game 是作品自己的问题。held 是原交付还占用着，没有重新上传。dark 是连查询都没成。taken 是写锁已被别的进程拿走。
type Way = 'live'|'bumpy'|'review'|'cut'|'stalled'|'locked'|'removed'|'game'|'held'|'dark'|'taken'

function setup(t:TestContext, config:Partial<Config> = {}, ends:Target[] = ['staging','prod']) {
  const library = realpathSync(mkdtempSync(join(tmpdir(),'v4-publish-queue-')))
  t.after(() => rmSync(library,{recursive:true,force:true}))
  const store = openStore(library,{max:defaultMax,publish:defaultPublish,draw:6,daily:null,memory:32,load:18,...config})
  store.ready()
  let now = Date.now(), count = 0, fresh = 0
  const calls:string[][] = [], told:string[] = [], log:string[] = [], at:number[] = []
  const dir = (id:string) => join(library,id)
  const file = (id:string, end:Target) => join(dir(id),'releases',end+'.json')
  const put = (id:string, end:Target, change:Partial<Receipt>, renew=false) => {
    const old = latest(dir(id),end)
    writeJSON(file(id,end),{...(renew || !old ? {releaseId:'r'+(++fresh),gameId:id,target:end,profile:end,digest:'d',projectId:id+'-'+end,baseTaskId:null} : old),
      checkedAt:new Date(now).toISOString(),...change})
  }
  // 每款作品接下来几次发布的结果，用完就按 usual。
  const plan = new Map<string,Way[]>()
  // gate 有值时发布停在闸门前，才看得出同时有几款。
  const f = {usual:'live' as Way,end:ends[0],reached:true,gate:undefined as (() => void)[]|undefined}
  function send(id:string):{code:number,problem?:string} {
    const way = plan.get(id)?.shift() ?? f.usual
    if (way==='live' || way==='bumpy' || way==='review') {
      for (const end of ends) if (latest(dir(id),end)?.status!=='live') {
        const old = latest(dir(id),end)
        put(id,end,{status:way==='review' ? 'in_review' : 'live',step:'release-status',taskId:'t',diagnostic:undefined,
          ...(way==='bumpy' ? {retried:['upload'] as const as Receipt['retried']} : {})},old?.status!=='in_review')
        if (way==='review') break
      }
      return {code:0}
    }
    if (way==='held') { put(id,f.end,{observed:'busy'}); return {code:1,problem:'原交付仍占用项目，没有重传也没有取消'} }
    if (way==='taken') { writeJSON(join(dir(id),'.writer'),{pid:process.pid,token:'manual'}); return {code:1,problem:'原操作仍在运行，进程号 '+process.pid} }
    if (way==='dark') return {code:1,problem:failure('release-status','loopit: Loopit could not be reached (ECONNRESET). (NETWORK)').message}
    if (way==='removed') return {code:1,problem:'正式号 API Key 被拒绝，已从号池删除。'+locked.message}
    for (const end of ends) if (end!==f.end && ends.indexOf(end)<ends.indexOf(f.end)) put(id,end,{status:'live',step:'release-status',taskId:'t'},true)
    const e = {cut,stalled,locked,game:broken}[way]
    put(id,f.end,{status:'unknown',step:e.diagnostic.command,diagnostic:e.diagnostic,deliveryTaskId:'t'+fresh,...(way==='game' ? {} : {repeat:'allowed' as const})},true)
    return {code:1,problem:f.end+' 阶段未确认。'+e.message}
  }
  const deps:Deps = {
    gauge:() => ({freeGB:100,load:1,lately:1}), usage:() => new Map(), now:() => now, log:s => log.push(s), notify:s => told.push(s),
    async call(args) {
      const [verb,id] = args
      if (verb==='status') {
        const seen = {staging:latest(dir(id),'staging'),prod:latest(dir(id),'prod')}
        const all = ends.every(end => seen[end]?.status==='live')
        const row = (r?:Receipt) => r ? {status:r.status,next:nextStep(r)} : null
        return {code:0,out:{status:'ready',current:{digest:'d'},publication:!all ? 'incomplete' : ends.includes('prod') ? 'live' : 'staging-live',
          releases:{staging:row(seen.staging),prod:row(seen.prod)}}}
      }
      calls.push(args)
      if (verb==='queue') return f.reached ? {code:0} : {code:1,problem:'loopit release-status 网络连接异常'}
      if (verb==='cover') { cover(id); return {code:0} }
      if (verb==='publish') {
        at.push(now)
        writeJSON(join(dir(id),'.writer'),{pid:process.pid,token:'publish'})
        if (f.gate) await new Promise<void>(done => f.gate!.push(done))
        rmSync(join(dir(id),'.writer'),{force:true})
        return send(id)
      }
      if (verb==='material') return {code:0,out:{id:'link-new',state:'ready'}}
      if (verb==='make') {
        create(library,args[1],{model:'claude-test',effort:'high'},{id:args[args.indexOf('--id')+1],queue:args[args.indexOf('--queue')+1]})
        writeJSON(join(dir(args[args.indexOf('--id')+1]),'.writer'),{pid:process.pid,token:'make'})
      }
      return {code:0}
    },
  }
  const cover = (id:string) => {
    mkdirSync(join(dir(id),'releases'),{recursive:true})
    writeJSON(join(dir(id),'releases/cover.json'),{schemaVersion:1,gameId:id,digest:'c'.repeat(64),source:'ai',pinnedAt:new Date().toISOString()})
  }
  let runner = createRunner(library,store,deps)
  const more = {
    library,store,calls,told,log,plan,dir,put,at,
    get now() { return now }, get memory() { return runner.memory },
    // 已签收、封面已固定的作品。
    signed(n:number, drawn=true) {
      return Array.from({length:n},() => {
        const id = 'game_0101_'+String(++count).padStart(4,'0'), item = store.add('https://example.org/review/'+id,{},new Date(now).toISOString())
        create(library,item.input,{model:'claude-test',effort:'high'},{id,queue:item.id})
        if (drawn) cover(id)
        store.save({...item,state:'signed',gameId:id,signedAt:now+count})
        runner.requests()
        return id
      })
    },
    async tick(ms=15000) { now += ms; runner.tick(); await runner.idle() },
    // 走一轮但不等停在闸门前的命令。
    async round(ms=15000) { now += ms; runner.tick(); await new Promise(done => setTimeout(done,20)) },
    async open(n=99) { f.gate!.splice(0,n).forEach(go => go()); await new Promise(done => setTimeout(done,20)) },
    async ticks(n:number, ms?:number) { for (let i=0; i<n; i++) await this.tick(ms) },
    restart() { runner = createRunner(library,store,deps) },
    item:(id:string) => store.list().find(i => i.gameId===id)!,
    states:() => store.list().map(i => i.state),
    sent:() => calls.filter(c => c[0]==='publish').map(c => c[1]),
    did:(verb:string) => calls.filter(c => c[0]===verb).length,
  }
  return Object.defineProperties(f,Object.getOwnPropertyDescriptors(more)) as typeof f & typeof more
}
type Fixture = ReturnType<typeof setup>
// 三款接连发不出去，发布停下。
async function down(f:Fixture, way:Way='cut') {
  const ids = f.signed(3)
  f.usual = way
  await f.ticks(3)
  assert.ok(f.memory.outage,'连续三款发不出去就停发')
  return ids
}

for (const [end,way] of [['staging','cut'],['prod','stalled']] as const)
  test('one '+end+' failure slows publishing to one at a time, and every game that goes out adds one back',async t => {
    const f = setup(t), ids = f.signed(11)
    const sending = () => f.states().filter(s => s==='publishing').length
    f.end = end
    f.gate = []
    await f.round()
    assert.equal(f.sent().length,5,'默认同时发五款')
    f.plan.set(ids[0],[way])
    await f.open(1)
    await f.round()
    // 已在发的四款不打断，直到在发数低于恢复中的上限才补位。
    assert.deepEqual([f.sent().length,f.memory.send,sending()],[5,1,4])
    await f.open(1)
    await f.round()
    assert.deepEqual([f.sent().length,f.memory.send,sending()],[5,2,3])
    await f.open(1)
    await f.round()
    assert.deepEqual([f.sent().length,f.memory.send,sending()],[6,3,3])
    await f.open()
    await f.round()
    assert.equal(f.memory.send,undefined)
    assert.equal(sending(),5,'回到五款')
    assert.equal(f.memory.outage,undefined)
    // 当场救回来的断线同样先降速。
    f.plan.set(f.sent().at(-1)!,['bumpy'])
    f.usual = 'review'
    await f.open()
    assert.equal(f.memory.send,1)
  })

test('three games that cannot go out stop only publishing: making and covers carry on',async t => {
  const f = setup(t)
  await down(f)
  assert.equal(f.store.paused(),undefined,'整队没有暂停')
  assert.match(f.told.join('\n'),/发布已暂停，制作和封面照常/)
  const sent = f.sent().length
  f.signed(2,false)
  f.store.add('https://example.org/review/new',{},new Date().toISOString())
  await f.ticks(4)
  assert.deepEqual([f.did('cover'),f.did('make'),f.sent().length],[2,1,sent])
  const status = await queue(f.library,['status'],new AbortController().signal,() => {}) as {publishing:{level:number,paused:{failed:number,reason:string}},paused?:object}
  assert.deepEqual([status.publishing.level,status.publishing.paused.failed,status.paused],[0,0,undefined])
  assert.match(status.publishing.paused.reason,/网络连接异常/)
})

test('probing goes on for as long as it takes: 15, then 30, then every 60 minutes, one game at a time, until one is public',async t => {
  const f = setup(t)
  await down(f)
  f.signed(4)
  f.at.length = 0
  let last = f.memory.outage!.at
  const gaps:number[] = []
  for (let n=0; n<170; n++) {
    const before = f.at.length
    await f.tick((n<36 ? 5 : 15)*minute)
    assert.ok(f.at.length-before<=1,'一次只试一款')
    if (f.at.length>before) { gaps.push(Math.floor((f.now-last)/minute)); last = f.now }
  }
  assert.deepEqual(gaps.slice(0,9),[15,15,15,15,30,30,60,60,60])
  assert.ok(gaps.length>=35 && gaps.slice(6).every(gap => gap===60),'过了一天多仍在试')
  assert.equal(f.memory.outage!.failed,gaps.length)
  // 只在停发和间隔拉长时提醒，不会每次都弹。
  assert.deepEqual([f.told.length,f.told.filter(s => /30 分钟后再试/.test(s)).length,f.told.filter(s => /60 分钟后再试/.test(s)).length],[3,1,1])
  assert.ok(!f.states().includes('held'),'停发期间不因为超过 3 小时或失败次数交给人')
  f.usual = 'live'
  await f.tick(61*minute)
  assert.deepEqual([f.memory.outage,f.memory.send,f.states().filter(s => s==='live').length],[undefined,1,1])
  assert.match(f.told.at(-1)!,/发布已恢复/)
  // 之后一款、两款、三款地加回。
  const seen:number[] = []
  for (let n=0; n<3; n++) { const before = f.sent().length; await f.tick(11*minute); seen.push(f.sent().length-before) }
  assert.deepEqual(seen,[1,2,3])
  assert.ok(!f.states().includes('held'))
})

test('查询原任务发现正式号已被删出号池，只停受影响的作品，其他号继续发',async t=>{
  const f=setup(t,{},['prod']), games=f.signed(4)
  for(const game of games.slice(0,3)){
    f.put(game,'prod',{status:'in_review',step:'release-status',taskId:'t'})
    f.plan.set(game,['removed'])
  }
  await f.ticks(3,11*minute)
  assert.deepEqual(f.states(),['held','held','held','live'])
  assert.equal(f.memory.outage,undefined)
  assert.deepEqual(f.sent(),games)
  assert.doesNotMatch(f.told.join('\n'),/请重新登录/)
})

test('a platform account that lost its login stops publishing until a person signs in, and making goes on',async t => {
  const f = setup(t), signal = new AbortController().signal, quiet = () => {}
  await down(f,'locked')
  assert.equal(f.memory.outage!.login,true)
  assert.match(f.told.join('\n'),/平台账号登录失效，请重新登录/)
  const sent = f.sent().length, told = f.told.length
  f.store.add('https://example.org/review/new',{},new Date().toISOString())
  await f.ticks(8,61*minute)
  assert.deepEqual([f.sent().length,f.did('make')],[sent,1],'不自己试发，制作照常')
  assert.ok(f.told.length<=told+1,'不反复提醒')
  f.restart()
  assert.equal(f.memory.outage!.login,true)
  const paused = (await queue(f.library,['status'],signal,quiet) as any).publishing.paused
  assert.deepEqual([paused.nextAt,paused.next],[undefined,'npm run -s v4 -- queue run --detach'])
  // 登录后由人恢复，先试一款，原来几款都不重复发布。
  f.usual = 'live'
  writeJSON(join(f.store.dir,'.writer'),{pid:process.pid,token:'queue'})
  await queue(f.library,['run'],signal,quiet)
  await f.tick()
  assert.deepEqual([f.sent().length,f.memory.outage],[sent+1,undefined])
  await f.ticks(6,11*minute)
  assert.equal(f.states().filter(s => s==='live').length,3)
  assert.equal(f.sent().length,sent+3)
})

test('time spent while publishing is stopped does not count towards the three hours of a cut release',async t => {
  const f = setup(t), [a,b,c] = await down(f)
  // a 的原交付一直没释放。停发 5 小时后由 c 试发恢复。
  f.plan.set(a,Array<Way>(40).fill('held'))
  f.plan.set(b,Array<Way>(40).fill('held'))
  for (let n=0; n<20; n++) await f.tick(15*minute)
  f.usual = 'live'
  for (let n=0; f.memory.outage && n<8; n++) await f.tick(15*minute)
  assert.deepEqual([f.memory.outage,f.item(c).state],[undefined,'live'])
  await f.ticks(4,11*minute)
  assert.equal(f.item(a).state,'signed','停发的 5 小时不算')
  // 恢复之后照常计时，仍不能确认就交给人。
  await f.ticks(16,11*minute)
  assert.equal(f.item(a).state,'held')
  assert.match(f.item(a).problem!,/超过 3 小时仍不能确认安全/)
})

test('a pause made by a person outranks probing, and queue run afterwards tries a single game',async t => {
  const f = setup(t), signal = new AbortController().signal, quiet = () => {}
  await down(f)
  f.signed(4)
  await queue(f.library,['pause'],signal,quiet)
  const sent = f.sent().length
  await f.ticks(6,61*minute)
  assert.equal(f.sent().length,sent,'人工暂停期间不试发')
  // 恢复后马上试一款，没成就接着等，不会一下放开。
  writeJSON(join(f.store.dir,'.writer'),{pid:process.pid,token:'queue'})
  await queue(f.library,['run'],signal,quiet)
  await f.ticks(3)
  assert.deepEqual([f.sent().length,f.memory.outage?.failed],[sent+1,1])
  // 刚试过也可以要求再试。
  await queue(f.library,['run'],signal,quiet)
  await f.tick()
  assert.equal(f.sent().length,sent+2)
  // 试发途中暂停：在发的那款跑完并记下结果，但不再开始新的，发成了也一样。
  f.gate = []
  await f.round(61*minute)
  assert.equal(f.sent().length,sent+3)
  await queue(f.library,['pause'],signal,quiet)
  f.usual = 'live'
  await f.open()
  f.gate = undefined
  await f.ticks(3,61*minute)
  assert.deepEqual([f.memory.outage,f.sent().length,f.store.paused()?.kind],[undefined,sent+3,'user'])
  await queue(f.library,['run'],signal,quiet)
  await f.tick()
  assert.equal(f.sent().length,sent+4)
})

test('a pause made while the platform is being checked keeps the game back',async t => {
  const f = setup(t)
  f.memory.send = 1
  const [id] = f.signed(1), call = f.did
  // 探路的那一刻人工暂停。
  Object.defineProperty(f,'reached',{get:() => { f.store.pause({at:'',kind:'user',reason:'人工暂停'}); return true }})
  await f.ticks(2)
  assert.deepEqual([call('queue'),call('publish'),f.item(id).state,f.item(id).publish!.day],[1,0,'signed',undefined])
})

test('games that already have a project are tried first, and a new one only after the platform answers',async t => {
  const f = setup(t), old = await down(f)
  const [fresh] = f.signed(1)
  f.reached = false
  f.usual = 'held'
  // 原交付都还占用着，说明不了平台好没好，不算试发，马上换下一款。轮到新作时先探路，没通就不发。
  await f.tick(15*minute)
  await f.ticks(5)
  assert.deepEqual(f.sent().slice(3),old,'三款各查一次，还没到再查的时候')
  assert.deepEqual([f.did('queue'),f.memory.outage!.failed,f.item(fresh).state],[1,1,'signed'])
  assert.equal(f.item(fresh).publish!.day,undefined,'没有发出去不占当天名额')
  f.reached = true
  f.usual = 'live'
  for (const id of old) f.plan.set(id,['held','held'])
  await f.tick(15*minute)
  await f.ticks(3)
  assert.deepEqual([f.item(fresh).state,f.did('queue'),f.memory.outage],['live',2,undefined])
  // 平时不探路。
  const g = setup(t)
  g.signed(2)
  await g.tick()
  assert.deepEqual([g.did('queue'),g.sent().length],[0,2])
})

test('a query that fails counts as a missed probe, a game of its own fault does not and is left to a person',async t => {
  const f = setup(t), [a,b,c] = await down(f)
  f.plan.set(a,['dark','held'])
  await f.tick(15*minute)
  assert.deepEqual([f.sent().at(-1),f.memory.outage!.failed],[a,1])
  f.plan.set(b,['game'])
  f.plan.set(c,['live'])
  await f.tick(15*minute)
  await f.tick()
  assert.deepEqual([f.item(b).state,f.memory.outage?.failed],['held',1])
  assert.match(f.told.at(-1)!,/发布要人工处理/)
  await f.tick()
  assert.equal(f.memory.outage,undefined,'马上换了一款并发成')
  // 三款都是自己的问题时不停发。
  const g = setup(t)
  g.signed(5)
  g.usual = 'game'
  await g.ticks(4)
  assert.deepEqual([g.states().every(s => s==='held'),g.memory.outage,g.memory.send],[true,undefined,undefined])
})

test('an upload that waits for review is not yet a recovery, going public is',async t => {
  const f = setup(t), [a] = await down(f)
  f.plan.set(a,['review','review','live'])
  f.usual = 'held'
  await f.tick(15*minute)
  assert.deepEqual([f.item(a).problem,f.memory.outage!.sent,f.memory.outage!.failed],['平台审核中',[f.item(a).id],0])
  await f.tick()
  assert.equal(f.sent().at(-1),a,'间隔没到不再试')
  await f.tick(15*minute)
  assert.equal(f.sent().at(-1),a,'先看审核中的那款')
  assert.ok(f.memory.outage)
  await f.tick(15*minute)
  assert.equal(f.memory.outage,undefined)
})

test('a game that fails three times while others go out is handed over, and one that is alone stops publishing instead',async t => {
  const f = setup(t), [bad] = f.signed(1)
  f.plan.set(bad,['cut','cut','cut','cut'])
  for (let n=0; n<3; n++) { f.signed(1); await f.ticks(2,11*minute) }
  assert.equal(f.item(bad).state,'held')
  assert.match(f.item(bad).problem!,/其他作品都能发，只有这一款连续 3 次没有发出去/)
  assert.deepEqual([f.sent().filter(id => id===bad).length,f.memory.outage],[3,undefined])
  assert.equal(f.states().filter(s => s==='live').length,3)
  const g = setup(t), [only] = g.signed(1)
  g.usual = 'cut'
  await g.ticks(3,11*minute)
  assert.deepEqual([g.item(only).state,!!g.memory.outage],['signed',true])
})

test('a restart in the middle of a probe neither starts it twice nor resets the wait',async t => {
  const f = setup(t)
  await down(f)
  f.signed(2)
  await f.ticks(4,15*minute)
  assert.equal(f.memory.outage!.failed,4)
  f.gate = []
  await f.round(30*minute)
  const sent = f.sent().length, probe = f.memory.outage!.probe
  assert.ok(probe)
  // 调度进程没了，发布命令还在跑。
  f.restart()
  await f.round(61*minute)
  assert.deepEqual([f.sent().length,f.memory.outage!.probe,f.memory.outage!.failed],[sent,probe,4])
  f.gate.length = 0
  f.gate = undefined
  // 命令跑完，结果由新的调度进程按回执认出来，只记一次。
  const id = f.store.list().find(i => i.id===probe)!.gameId!
  f.put(id,'staging',{status:'unknown',step:'publish',diagnostic:cut.diagnostic,repeat:'allowed',deliveryTaskId:'x'},true)
  rmSync(join(f.dir(id),'.writer'),{force:true})
  await f.tick()
  assert.deepEqual([f.memory.outage!.failed,f.memory.outage!.probe,Math.round((f.memory.outage!.nextAt-f.now)/minute)],[5,undefined,probeGap(5)/minute])
  f.restart()
  await f.ticks(2,14*minute)
  assert.equal(f.sent().length,sent,'重启不提前试')
  await f.tick(3*minute)
  assert.equal(f.sent().length,sent+1)
})

test('a game another process is publishing is passed over without counting as a failure',async t => {
  const f = setup(t), [taken,next] = f.signed(2)
  writeJSON(join(f.dir(taken),'.writer'),{pid:process.pid,token:'manual'})
  await f.ticks(3,11*minute)
  assert.deepEqual([f.sent(),f.item(taken).state,f.item(next).state],[[next],'signed','live'])
  rmSync(join(f.dir(taken),'.writer'))
  // 刚派出去就发现别人先拿到了写锁，以前会误标成要人工处理。
  f.plan.set(taken,['taken'])
  await f.ticks(3,11*minute)
  assert.deepEqual([f.sent(),f.item(taken).state,f.item(taken).problem],[[next,taken],'signed','另一个发布进程还在运行'])
  assert.deepEqual([f.memory.send,f.memory.outage,f.memory.cuts],[undefined,undefined,[]])
  // 那个进程发完了，接着核对。
  rmSync(join(f.dir(taken),'.writer'))
  await f.tick()
  assert.equal(f.item(taken).state,'live')
})

test('the daily cap holds probes back as well, a usage limit on making does not',async t => {
  const f = setup(t)
  await down(f)
  const [fresh] = f.signed(1)
  f.usual = 'held'
  f.store.configure({daily:3})
  await f.ticks(4,15*minute)
  assert.ok(!f.sent().includes(fresh),'当天名额用完，新作不试')
  const sent = f.sent().length
  // 制作的用量到顶不影响试发，仍按发布自己的间隔。
  f.memory.waits = {limit:{at:f.now,reason:'模型用量到顶',failed:0,nextAt:f.now+999*minute}}
  f.store.add('https://example.org/review/new',{},new Date().toISOString())
  await f.ticks(3,61*minute)
  assert.ok(f.sent().length>sent)
  assert.equal(f.did('make'),0)
})

test('the platform check only reads the status of the last public game, whichever account it is on',{skip:process.platform==='win32'},async t => {
  const f = setup(t), [a,b,c] = f.signed(3), root = realpathSync(mkdtempSync(join(tmpdir(),'v4-ping-')))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const tool = join(root,'loopit'), seen = join(root,'seen'), signal = new AbortController().signal
  const answer = (body:string) => writeFileSync(tool,`#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(seen)},process.argv.slice(2).filter((v,i,all)=>v!=='--workspace'&&all[i-1]!=='--workspace').join(' ')+'\\n');${body}`,{mode:0o700})
  const account = {accounts:[{home:root,profile:'staging'},{home:root,profile:'prod'}],binary:tool}
  answer('console.log(JSON.stringify({results:[{projectId:"x",status:"live"}]}))')
  assert.deepEqual(await ping(f.library,signal,account),{reached:null},'还没有公开过的作品，不拦')
  f.put(a,'staging',{status:'live',checkedAt:'2026-01-01T00:00:00.000Z'})
  f.put(b,'staging',{status:'live',checkedAt:'2026-01-02T00:00:00.000Z'})
  f.put(c,'staging',{status:'unknown',checkedAt:'2026-01-03T00:00:00.000Z'})
  assert.deepEqual(await ping(f.library,signal,account),{reached:true})
  // 只发正式号的作品没有测试号回执，照样能探路。账号已不在用的跳过。
  f.put(a,'prod',{status:'live',checkedAt:'2026-01-04T00:00:00.000Z'})
  f.put(b,'prod',{status:'live',profile:'retired',checkedAt:'2026-01-05T00:00:00.000Z'})
  assert.deepEqual(await ping(f.library,signal,account),{reached:true})
  assert.equal(readFileSync(seen,'utf8'),'release-status --project '+b+'-staging\nrelease-status --project '+a+'-prod\n')
  answer('console.error("loopit: Loopit could not be reached (ECONNRESET). (NETWORK)");process.exit(1)')
  await assert.rejects(ping(f.library,signal,account),/loopit release-status 网络连接异常/)
})

test('a notice is passed to the system as plain text and can be switched off',t => {
  const ran:string[][] = [], run = ((file:string, args:string[]) => { ran.push([file,...args]) }) as never
  const old = process.env.CONTENT_RSI_V4_QUEUE_NOTIFY
  t.after(() => { if (old===undefined) delete process.env.CONTENT_RSI_V4_QUEUE_NOTIFY; else process.env.CONTENT_RSI_V4_QUEUE_NOTIFY = old })
  delete process.env.CONTENT_RSI_V4_QUEUE_NOTIFY
  notify('发布已暂停" & (do shell script "x")','darwin',run)
  assert.deepEqual([ran.length,ran[0][0],ran[0].at(-2),ran[0].at(-1)],[1,'/usr/bin/osascript','发布已暂停" & (do shell script "x")','V4 队列'])
  assert.ok(ran[0].slice(1,-2).every(part => !part.includes('发布已暂停')))
  notify('x','linux',run)
  process.env.CONTENT_RSI_V4_QUEUE_NOTIFY = '0'
  notify('x','darwin',run)
  assert.equal(ran.length,1)
})
