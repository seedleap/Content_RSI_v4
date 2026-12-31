// 批量队列。前半用替身命令和可拨动的时钟核对调度规则，作品档案由真实的建档函数写在临时游戏库。
// 最后一例用真实命令行和替身会话，核对队列进程中途退出后接着跑，不重做、不打断在途制作。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Gauge } from '../queue/gauge.ts'
import { defaultPublish, queue } from '../queue/index.ts'
import { ceiling } from '../queue/ramp.ts'
import { createRunner, day, lanes, siteOf, timings, type Deps } from '../queue/run.ts'
import { openStore, type Config } from '../queue/store.ts'
import { cutOff, limited, resetAt, troubleOf } from '../queue/upstream.ts'
import { idOf, openMaterials } from '../material/store.ts'
import { nextGameId, readJSON, repo, writeJSON } from '../workshop/files.ts'
import { create } from '../workshop/game.ts'
import { logState, readGame } from '../workshop/ledger.ts'
import { writer } from '../workshop/progress.ts'
import { fakeHub } from './fake-hub.ts'
import { putMaterial } from './material-kit.ts'

const minute = 60*1000
const link = (n:number) => 'https://example.org/review/'+n
const actor = {model:'claude-test',effort:'high'}

function setup(t:TestContext, config:Partial<Config> = {}, opts:{pacing?:boolean} = {}) {
  const library = realpathSync(mkdtempSync(join(tmpdir(),'v4-queue-')))
  t.after(() => rmSync(library,{recursive:true,force:true}))
  const store = openStore(library,{max:ceiling,publish:defaultPublish,draw:6,daily:null,memory:32,load:18,...config})
  store.ready()
  let now = Date.now()
  const machine:Gauge = {freeGB:100,load:1,lately:1}
  const calls:string[][] = [], log:string[] = [], told:string[] = [], env:(Record<string,string>|undefined)[] = []
  const dir = (id:string) => join(library,id)
  const busy = (id:string) => writeJSON(join(dir(id),'.writer'),{pid:process.pid,token:'fake'})
  // 每款作品下一次 status 的结果，由用例设定。
  const status = new Map<string,object>()
  // 替身命令。用例可以换掉某一步的行为。
  type Done = {code:number,problem?:string,stopped?:true,out?:object}
  const act = {
    // 第一步，备素材。
    material(args:string[]):Done|Promise<Done> { return {code:0,out:{id:'link-'+args[2].split('/').at(-1),state:'ready'}} },
    make(args:string[]):{code:number,problem?:string} {
      const at = (name:string) => args[args.indexOf(name)+1]
      create(library,args[1],actor,{id:at('--id'),queue:at('--queue'),localOnly:args.includes('--local-only'),stagingOnly:args.includes('--staging-only')})
      busy(at('--id'))
      return {code:0}
    },
    resume(args:string[]):{code:number,problem?:string} { busy(args[1]); return {code:0} },
    // 画成的封面固定在作品档案里。
    cover(args:string[]):Done|Promise<Done> {
      mkdirSync(join(dir(args[1]),'releases'),{recursive:true})
      writeJSON(join(dir(args[1]),'releases/cover.json'),{schemaVersion:1,gameId:args[1],digest:'c'.repeat(64),source:'ai',pinnedAt:new Date().toISOString()})
      return {code:0}
    },
    publish(_args:string[]):Done|Promise<Done> { return {code:0} },
    creator(_args:string[]):Done|Promise<Done> { return {code:0,out:{}} },
  }
  const materials = openMaterials(join(store.dir,'materials'))
  const deps:Deps = {
    materials,
    ...(opts.pacing ? {} : {fastFreshGap:0}),
    gauge:() => machine, usage:() => new Map(), now:() => now, log:s => log.push(s), notify:s => told.push(s),
    async call(args,_name,extra) {
      if (args[0]==='status') return {code:0,out:status.get(args[1])}
      calls.push(args)
      env.push(extra)
      return act[args[0] as keyof typeof act](args)
    },
  }
  let runner = createRunner(library,store,deps)
  const f = {
    library,store,materials,machine,calls,log,told,env,act,status,dir,busy,deps,
    get runner() { return runner },
    get now() { return now },
    // 素材已经备好的条目，只看第二步的调度。
    add:(count:number, options={}) => { for (let n=0; n<count; n++) {
      const item = store.add(link(store.list().length+1),options,new Date().toISOString())
      store.save({...item,material:'link-'+item.id})
    } },
    // 刚加入的链接，要先备素材。
    links:(...inputs:string[]) => inputs.map(input => store.add(input,{},new Date().toISOString()).id),
    // 走一轮并等派出的命令返回。
    async tick(ms=15000) { now += ms; runner.tick(); await runner.idle() },
    async ticks(count:number, ms?:number) { for (let n=0; n<count; n++) await f.tick(ms) },
    restart() { runner = createRunner(library,store,deps) },
    item:(n:number) => store.list()[n-1],
    states:() => store.list().map(i => i.state),
    did:(verb:string) => calls.filter(c => c[0]===verb),
    // 制作进程结束，留下这份 status。
    end(n:number, result:object) {
      const id = f.item(n).gameId!
      rmSync(join(dir(id),'.writer'),{force:true})
      const at = new Date(now).toISOString()
      writeJSON(join(dir(id),'detached.json'),{kind:'make',pid:1,startedAt:at,endedAt:at})
      status.set(id,result)
    },
    // 会话已经开始，wrote 时还在工作目录里写了文件。
    session(n:number, wrote=true) {
      const at = dir(f.item(n).gameId!), work = join(at,'work'), time = new Date(now+1000)
      appendFileSync(join(at,'runs.jsonl'),JSON.stringify({action:'session',at:new Date(now).toISOString()})+'\n')
      if (!wrote) return
      mkdirSync(work,{recursive:true})
      writeFileSync(join(work,'index.html'),String(now))
      utimesSync(join(work,'index.html'),time,time)
    },
    // 正在试跑的条目。
    trial:() => Number(runner.memory.trial?.item ?? 0),
    status_:async () => await queue(library,['status'],new AbortController().signal,() => {}) as any,
  }
  return f
}
const signed = {status:'ready',current:{digest:'a'},localOnly:false,acceptance:{evidence:{core:'verified'}},publication:'local-only',releases:{staging:null,prod:null}}
const stopped = (problem:string) => ({status:'blocked',resume:'npm run -s v4 -- resume x',problem})
const released = (staging:string|null, prod:string|null, problem='') => ({...signed,publication:'incomplete',problem,
  releases:{staging:staging && {status:staging},prod:prod && {status:prod}}})
const live = {...released('live','live'),publication:'live'}
const staged = {...released('live',null),publication:'staging-live',stagingOnly:true}

test('a new Creator is switched to between deliveries, then publishing resumes one at a time',async t => {
  const f = setup(t)
  f.deps.creator = true
  f.add(3)
  await f.ticks(3)
  const [a,b,c] = [1,2,3].map(n => f.item(n).gameId!)
  for (const id of [a,b,c]) await f.act.cover(['cover',id])
  // 第一款还在发，这时新版备好了。
  let finish = () => {}
  f.act.publish = args => args[1]===a ? new Promise(done => { finish = () => done({code:0}) }) : {code:0}
  f.act.creator = args => ({code:0,out:args.includes('--now') ? {latest:'0.2.23',updated:true} : {latest:'0.2.23',ready:'0.2.23'}})
  f.end(1,signed)
  await f.tick()
  const round = async () => { f.runner.tick(); await sleep(5) }
  f.runner.memory.creator!.nextAt = 0
  await round()
  assert.equal(f.item(1).state,'publishing')
  f.end(2,signed)
  f.end(3,signed)
  for (let n=0; n<4; n++) await round()
  assert.deepEqual(f.states(),['publishing','signed','signed'],'备好后不发新的')
  assert.ok(!f.did('creator').some(args => args.includes('--now')),'在发的没发完，不切换')
  f.status.set(a,live)
  finish()
  for (let n=0; n<3; n++) await round()
  assert.deepEqual(f.did('creator').at(-1),['creator','update','--now'])
  assert.match(f.told.join(),/Creator 已升级到 0\.2\.23/)
  f.status.set(b,live)
  f.status.set(c,live)
  await f.ticks(4)
  assert.deepEqual(f.states(),['live','live','live'])
})

test('a Creator that cannot be installed is reported once and does not hold up publishing',async t => {
  const f = setup(t)
  f.deps.creator = true
  f.act.creator = () => ({code:1,problem:'Creator 0.2.23 没有装好',out:{problem:'Creator 0.2.23 没有装好'}})
  f.add(1)
  await f.tick()
  f.end(1,signed)
  await f.act.cover(['cover',f.item(1).gameId!])
  await f.tick()
  f.status.set(f.item(1).gameId!,live)
  await f.ticks(2)
  assert.deepEqual(f.states(),['live'])
  assert.equal(f.did('creator').length,1,'隔 15 分钟再试')
  assert.match((await f.status_()).creator.problem,/没有装好/)
  await f.ticks(2,15*minute)
  assert.equal(f.did('creator').length,3)
  assert.equal(f.told.filter(text => text.includes('没有装好')).length,1)
  // 断网查不到版本只记日志。
  f.act.creator = () => ({code:1,problem:'Command failed: gh api'})
  await f.tick(60*minute)
  assert.ok(!f.told.join().includes('gh api') && f.log.join().includes('gh api'))
})

test('games start one per round up to the limit, and each finished one makes room for the next',async t => {
  const f = setup(t,{max:3})
  f.add(1,{blind:true,noTag:true})
  f.add(4)
  await f.tick()
  assert.deepEqual(f.states(),['making','waiting','waiting','waiting','waiting'])
  await f.ticks(5)
  assert.deepEqual(f.states(),['making','making','making','waiting','waiting'])
  const [first] = f.calls
  // 改默认值之前加入的条目没有内购标记，派发时写明不要，不随新默认值改变。
  assert.deepEqual(first,['make',link(1),'--id',f.item(1).gameId,'--queue','0001','--detach','--blind','--no-iap','--no-tag'])
  assert.equal(new Set(f.calls.map(c => c[3])).size,3)
  f.end(2,{...signed,localOnly:true})
  await f.ticks(2)
  assert.deepEqual(f.states(),['making','done','making','making','waiting'])
  f.add(1,{iap:true})
  f.end(1,{...signed,localOnly:true})
  f.end(3,{...signed,localOnly:true})
  await f.ticks(4)
  assert.equal(f.did('make').at(-1)!.at(-1),'--iap')
  f.add(1,{iap:true,kind:'non-game'})
  f.end(4,{...signed,localOnly:true})
  f.end(5,{...signed,localOnly:true})
  await f.ticks(3)
  assert.deepEqual(f.did('make').at(-1)!.slice(-3),['--iap','--kind','non-game'],'指定过的不再判断')
  assert.equal(f.did('publish').length,0,'仅本地的不发布')
})

test('立即补位只在本批生效，按实测占用补到 40，仍为未测到的制作预留内存',async t => {
  const f = setup(t,{memory:12})
  f.add(41)
  f.deps.usage = jobs => new Map(jobs.map(j => [j.id,{memoryMB:500,cores:1}]))
  await f.ticks(10)
  f.machine.freeGB = 16
  await f.tick()
  assert.equal(f.did('make').length,10)
  f.store.request({op:'fill',max:40})
  f.machine.load = 19
  await f.tick()
  assert.equal(f.runner.memory.ramp.level,40)
  assert.equal(f.did('make').length,10,'仍受负载保护')
  f.machine.load = 2
  f.machine.freeGB = 14
  await f.tick()
  assert.equal(f.did('make').length,10,'扣掉底线后仍需够一款')
  f.machine.freeGB = 16
  await f.tick()
  await f.tick(2000)
  assert.equal(f.did('make').length,11,'还没测到新派作品的占用')
  f.restart()
  await f.ticks(30,30000)
  assert.equal(f.did('make').length,40)
  assert.equal(new Set(f.did('make').map(c => c[3])).size,40)
  assert.equal((await f.status_()).fill,true)
  f.machine.load = 20
  await f.tick()
  await f.tick(minute)
  assert.equal(f.runner.memory.ramp.level,38)
  assert.equal(f.runner.memory.ramp.fill,undefined)
})

test('low memory or a high load stops new games, leaves running ones alone, and every game keeps its memory reserved',async t => {
  const f = setup(t)
  f.add(6)
  f.machine.freeGB = 31
  await f.ticks(3)
  assert.equal(f.calls.length,0)
  f.machine.freeGB = 100
  f.machine.load = 18.5
  await f.tick()
  assert.equal(f.calls.length,0)
  f.machine.load = 2
  // 每款按 3 GB 留到做完，过多久都不提前放掉。36 GB 只够一款。
  f.machine.freeGB = 36
  await f.ticks(4)
  await f.tick(11*minute)
  assert.equal(f.calls.length,1)
  assert.match(f.runner.memory.hold!,/可用内存 36 GB.*不够再开一款（按 3\.0 GB）/)
  // 在途作品已经用掉的部分不重复预留。
  f.deps.usage = running => new Map(running.map(r => [r.id,{memoryMB:2900,cores:1}]))
  await f.tick(31000)
  await f.tick()
  assert.equal(f.calls.length,2)
  f.machine.freeGB = 100
  await f.tick()
  assert.equal(f.calls.length,3)
  f.machine.freeGB = 20
  await f.ticks(8)
  assert.deepEqual(f.states(),['making','making','making','waiting','waiting','waiting'])
})

test('a crash at any point of a dispatch never makes the same entry twice',async t => {
  const f = setup(t)
  f.add(2)
  // 已建档，队列还没来得及记下就退出。
  const first = f.item(1), id = nextGameId(f.library,new Date(f.now))
  create(f.library,first.input,actor,{id,queue:'0001'})
  f.busy(id)
  f.store.save({...first,state:'starting',gameId:id})
  // 编号已定，还没建档就退出。
  const reserved = id.replace(/\d{4}$/,'0002')
  f.store.save({...f.item(2),state:'starting',gameId:reserved})
  f.restart()
  await f.ticks(3)
  assert.deepEqual(f.states(),['making','making'])
  assert.deepEqual(f.calls.map(c => [c[0],c[3]]),[['make',reserved]])
  assert.equal(readGame(f.dir(id)).queue,'0001')
})

test('a number taken by a manual game in the meantime is replaced, not adopted',async t => {
  const f = setup(t), make = f.act.make
  f.add(1)
  f.act.make = args => {
    create(f.library,link(99),actor,{id:args[3]})
    f.act.make = make
    return {code:1,problem:'该编号已存在，请换新编号'}
  }
  await f.ticks(2)
  assert.equal(f.did('make').length,2)
  assert.notEqual(f.did('make')[0][3],f.did('make')[1][3])
  assert.equal(readGame(f.dir(f.item(1).gameId!)).queue,'0001')
  assert.equal(f.item(1).retries,0)
})

test('an interrupted game resumes twice under its own number, then fails; three failures in a row pause the queue',async t => {
  const f = setup(t,{daily:0})
  f.add(3)
  await f.ticks(3)
  const id = f.item(1).gameId
  for (const used of [1,2]) {
    f.end(1,stopped('网络断开'))
    await f.tick()
    assert.deepEqual([f.item(1).state,f.item(1).retries],['retry',used])
    await f.tick()
    assert.equal(f.did('resume').length,used-1,'稍等再续办')
    await f.ticks(2,used*5*minute)
    assert.equal(f.item(1).state,'making')
  }
  assert.deepEqual(f.did('resume'),[['resume',id,'--detach'],['resume',id,'--detach']])
  f.end(1,stopped('网络断开'))
  await f.tick()
  assert.deepEqual([f.item(1).state,f.item(1).problem],['failed','网络断开'])
  assert.equal(f.store.paused(),undefined)
  // 签收一款就重新计数。
  f.add(2)
  f.end(2,signed)
  await f.tick()
  for (const n of [3,4,5]) {
    await f.ticks(2)
    f.end(n,{status:'failed',problem:'返修后仍未通过'})
    assert.equal(f.store.paused(),undefined)
    await f.tick()
  }
  assert.equal(f.store.paused()?.kind,'failures')
  assert.match(f.store.paused()!.reason,/连续 3 款制作失败.*返修后仍未通过/)
  const before = f.calls.length
  f.add(1)
  await f.ticks(3)
  assert.equal(f.calls.length,before,'暂停后不派发也不发布')
})

test('a game that failed after its repair waits for a person, and a retry sends one more resume',async t => {
  const f = setup(t,{daily:0})
  f.add(1)
  await f.tick()
  const id = f.item(1).gameId!, dir = f.dir(id)
  // 返修已完成，复验仍未通过。status 给得出 resume，队列也不自动接着返修。
  const failed = (repairs:number) => {
    const g = readGame(dir), run = join(dir,'runs',g.run.runId)
    Object.assign(g.run,{phase:'integrate',repairs})
    g.status = 'failed'
    logState(dir,g,'failed')
    mkdirSync(run,{recursive:true})
    writeFileSync(join(run,repairs>1 ? 'repair-'+repairs+'.md' : 'repair.md'),'ok')
    f.end(1,{...stopped('首个核心操作回放未通过'),status:'failed',repairs})
  }
  for (const repairs of [1,2]) {
    failed(repairs)
    await f.ticks(4,10*minute)
    assert.deepEqual([f.item(1).state,f.item(1).problem],['failed','首个核心操作回放未通过'])
    assert.equal(f.did('resume').length,repairs-1)
    f.store.request({op:'retry',item:'0001'})
    await f.ticks(2)
    assert.equal(f.item(1).state,'making')
    assert.deepEqual(f.did('resume').at(-1),['resume',id,'--detach'])
    assert.equal(f.did('resume').length,repairs)
  }
  // 返修刚记下、会话还没派出就中断的，照常自动续办。
  const g = readGame(dir)
  g.run.repairs = 3
  logState(dir,g,'repair-started')
  f.end(1,stopped('首个核心操作回放未通过'))
  await f.tick()
  assert.equal(f.item(1).state,'retry')
})

test('a usage limit stops making without spending retries, and a reboot does not count either',async t => {
  for (const text of ['Claude 回合未完成 Claude usage limit reached, resets 3pm','You\'ve hit your weekly limit','已达到用量限额','API Error: 429 rate_limit_error']) assert.ok(limited(text),text)
  for (const text of ['首个核心操作回放未通过','返修次数已用完','Claude 回合未完成 退出 3','src/view.ts:429 error TS2304']) assert.ok(!limited(text),text)
  const f = setup(t)
  f.add(2)
  await f.ticks(2)
  f.end(1,stopped('Claude 回合未完成 usage limit reached'))
  await f.tick()
  assert.deepEqual([f.store.paused(),Object.keys(f.runner.memory.waits!),f.item(1).state,f.item(1).retries],[undefined,['limit'],'retry',0])
  assert.equal(f.did('resume').length,0)
  f.runner.memory.waits = undefined
  // 重启前的后台进程没有留下结果。
  const dir = f.dir(f.item(2).gameId!)
  rmSync(join(dir,'.writer'))
  writeJSON(join(dir,'detached.json'),{kind:'make',pid:process.pid,startedAt:'2001-01-01T00:00:00.000Z'})
  f.status.set(f.item(2).gameId!,stopped('制作中断'))
  await f.ticks(3)
  assert.deepEqual([f.item(1).state,f.item(2).state,f.item(2).retries],['making','making',0])
  assert.equal(f.did('resume').length,2)
})

const missing = {code:1,problem:'网页提示：你要观看的视频不存在',out:{id:'x',state:'failed'}}
test('links are turned into materials first, four at a time, without taking a place from games',async t => {
  const f = setup(t,{max:2})
  f.links(...[1,2,3,4,5,6].map(link))
  const waiting:(() => void)[] = []
  f.act.material = args => new Promise(done => waiting.push(() => done({code:0,out:{id:args[2],state:'ready'}})))
  const step = async () => { f.runner.tick(); await sleep(0) }
  await step(); await step()
  assert.deepEqual(f.states(),['preparing','preparing','preparing','preparing','waiting','waiting'])
  assert.deepEqual(f.did('material')[0],['material','get',link(1)])
  assert.match(f.runner.memory.hold!,/没有备好的素材可做，正在备 4 条/)
  assert.equal(f.did('make').length,0,'没备好的不做')
  // 备好一条就能开工，make 拿到的还是原链接。空出来的位置接着备下一条。
  waiting[1](); await sleep(0)
  await step()
  assert.deepEqual(f.states(),['preparing','making','preparing','preparing','preparing','waiting'])
  assert.equal(f.did('make')[0][1],link(2))
  const status = await queue(f.library,['status'],new AbortController().signal,() => {}) as any
  assert.deepEqual(status.preparing.map((p:any) => p.item),['0001','0003','0004','0005'])
  // 队列重启后再要一次，由 material get 等上一次的结果。
  f.restart()
  f.act.material = args => ({code:0,out:{id:args[2],state:'ready'}})
  await f.ticks(3)
  assert.deepEqual(new Set(f.states()),new Set(['making','waiting']))
  assert.ok(f.store.list().every(i => i.material),'两款在做时，其余素材也提前备好')
  assert.equal(f.did('make').length,2)
})

test('a site that keeps its best quality for people logged in is mentioned once a day and holds nothing up',async t => {
  const f = setup(t)
  f.links(...[1,2,3].map(n => 'https://www.douyin.com/video/'+n))
  f.act.material = args => ({code:0,out:{id:args[2],state:'ready',size:'720×1280',login:'高清 1080P'}})
  await f.ticks(4)
  assert.deepEqual(f.states(),['making','making','making'])
  assert.equal(f.told.length,1)
  assert.match(f.told[0],/^douyin\.com 登录后能取到 高清 1080P 的素材，现在先用 720×1280，不影响制作。.*login https:\/\/www\.douyin\.com\/$/)
  // status 只列当天的，用例的时钟比真实时间快一点，跨零点时不核对。
  const status = await queue(f.library,['status'],new AbortController().signal,() => {}) as any
  if (day(f.now)===day(Date.now())) assert.deepEqual(status.login,[{site:'douyin.com',level:'高清 1080P',next:'npm run -s v4 -- login https://www.douyin.com/'}])
  f.restart()
  f.links('https://www.douyin.com/video/4')
  await f.ticks(3)
  assert.equal(f.told.length,1,'同一天不重复提醒')
  await f.tick(25*60*minute)
  f.links('https://www.douyin.com/video/5')
  await f.ticks(3)
  assert.equal(f.told.length,2)
})

test('materials are still prepared while the model is used up, not while a person has paused the queue',async t => {
  const f = setup(t)
  f.links(link(1),link(2))
  f.store.pause({at:new Date().toISOString(),kind:'user',reason:'人工暂停'})
  await f.ticks(2)
  assert.equal(f.calls.length,0)
  f.store.unpause()
  f.runner.memory.waits = {limit:{at:f.now,reason:'用量',failed:0,nextAt:f.now+60*minute}}
  await f.ticks(2)
  assert.deepEqual([f.did('material').length,f.did('make').length],[2,0])
  assert.ok(f.runner.memory.waits)
})

test('a workshop version that still opens the link itself is not asked for ever',async t => {
  const f = setup(t)
  f.links(link(1))
  f.act.make = () => ({code:1,problem:cookies})
  await f.ticks(30,11*minute)
  assert.deepEqual([f.item(1).state,f.did('material').length,f.did('make').length],['failed',1,3])
  // 人工重试时重新备一次。
  f.store.request({op:'retry',item:'0001'})
  await f.tick()
  assert.equal(f.did('material').length,2)
})

test('games made from a link before the update go on as they were, without a material',async t => {
  const f = setup(t)
  f.add(2)
  await f.ticks(2)
  // 更新前的条目没有素材编号。
  for (const n of [1,2]) { const {material:_,...old} = f.item(n); f.store.save(old) }
  f.restart()
  f.end(1,stopped('测评无法观看：测评页面没有出现可播放的视频'))
  f.end(2,stopped(offline))
  await f.tick()
  assert.deepEqual([f.states(),f.item(1).retries],[['retry','retry'],1])
  await f.ticks(2,6*minute)
  assert.deepEqual(f.states(),['making','making'])
  assert.deepEqual([f.did('resume').length,f.did('material').length,f.did('make').length],[2,0,2])
})

test('explicit blocks are listed at once while the rest go on',async t => {
  const f = setup(t)
  const urls = [1,2,3,4,5].map(link)
  f.links(...urls)
  const {material} = f.act
  const reasons = [missing.problem,'网页提示：需要安全验证','网页提示：请登录后观看','网页提示：该视频已删除']
  f.act.material = args => args[2]===link(5) ? material(args) : {...missing,problem:reasons[urls.indexOf(args[2])]}
  await f.ticks(8,3*minute)
  assert.deepEqual(f.states(),['failed','failed','failed','failed','making'])
  assert.deepEqual([f.did('material').length,f.did('make').length],[5,1],'不反复访问网站，也不新建作品')
  assert.deepEqual(f.store.list().slice(0,4).map(i => i.problem),reasons.map(reason => '测评无法观看：'+reason))
  assert.equal(f.store.paused(),undefined,'不算连续失败')
  assert.equal(f.runner.memory.sites,undefined,'视频自己的问题，不怪网站')
})

const offline = 'Claude 回合未完成 Terminal did not reach ready state'
const reset = 'Claude 回合未完成 API Error: Connection dropped (ECONNRESET). Check the proxy set in https_proxy, then try again.'
const ssl = (site:string) => '测评无法观看：测评页面没有出现可播放的视频：'+site+'；下载也没成功：yt-dlp 退出 1 ERROR: [youtube] x: Unable to download API page: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol'
const down = 'Chrome: net::ERR_CONNECTION_RESET'
const cookies = '测评无法观看：测评页面没有出现可播放的视频：直播回放 - 抖音；下载也没成功：yt-dlp 退出 1 ERROR: [Douyin] 77: Fresh cookies (not necessarily logged in) are needed'

test('a broken connection is told apart from a game or video of its own fault, and links are grouped by site',() => {
  for (const text of [offline,reset,ssl('www.youtube.com'),'curl: (35) BoringSSL SSL_connect (SSL_ERROR_SYSCALL; error queue empty)','net::ERR_PROXY_CONNECTION_FAILED']) assert.ok(cutOff(text),text)
  for (const text of [cookies,'测评无法观看：Chrome 响应超时 Page.navigate','Claude 回合未完成 Timed out after 9000s','内购自测未通过']) assert.ok(!cutOff(text),text)
  assert.deepEqual(['https://www.douyin.com/video/1','https://v.douyin.com/a/','https://b23.tv/x','https://youtu.be/x','https://m.youtube.com/watch?v=x','https://a.example.co.uk/x','/tmp/a.mp4','C:\\a.mp4'].map(siteOf),
    ['douyin.com','douyin.com','bilibili.com','youtube.com','youtube.com','example.co.uk',undefined,undefined])
})

test('two games cut off together stop making without spending retries, each is tried in turn, and it goes on once one gets somewhere',async t => {
  const f = setup(t)
  f.add(6)
  await f.ticks(5)
  f.end(1,stopped(offline))
  await f.tick()
  assert.deepEqual([f.runner.memory.waits,f.item(1).state,f.item(1).retries],[undefined,'retry',0],'单独一次不停制作')
  f.end(2,stopped(reset))
  await f.tick()
  const network = () => f.runner.memory.waits?.network
  assert.deepEqual([f.store.paused(),!!network(),f.item(1).state,f.item(2).state,f.item(2).retries],[undefined,true,'retry','retry',0])
  assert.equal(f.told.length,1)
  assert.match(f.told[0],/^网络断开，制作已暂停，封面和发布照常/)
  const sent = () => f.did('make').length+f.did('resume').length, before = sent()
  // 在途的陆续断线，不推迟试跑。
  const {nextAt} = network()!
  await f.tick(2*minute)
  f.end(3,stopped(offline))
  await f.tick()
  assert.deepEqual([network()?.nextAt,sent()],[nextAt,before])
  // 断了一个小时，每 5 分钟只试一款，几款轮着来，哪一款都不耗续办次数，也不记失败。
  const tried:number[] = []
  for (let n=0; n<11; n++) {
    await f.tick(5*minute)
    assert.equal(sent(),before+n+1)
    tried.push(f.trial())
    f.end(f.trial(),stopped(offline))
    await f.tick()
  }
  assert.deepEqual(tried,[1,2,3,1,2,3,1,2,3,1,2],'续办的几款轮着试，不去新开第 6 款')
  f.restart()
  assert.deepEqual([f.states().slice(0,3),f.store.list().map(i => i.retries),network()?.failed],[['retry','retry','retry'],[0,0,0,0,0,0],11])
  assert.equal(f.told.length,1,'试跑没成只写日志')
  await f.tick(5*minute)
  assert.equal(f.trial(),3)
  // 会话开着但什么都没写出来，撑过三分钟也不算恢复。
  f.session(3,false)
  await f.ticks(3,2*minute)
  assert.ok(network())
  f.session(3)
  await f.tick(2*minute)
  assert.ok(network(),'写了文件，但还没撑过三分钟')
  await f.tick(minute)
  assert.equal(network(),undefined)
  assert.match(f.told.at(-1)!,/^制作已恢复，先同时做 10 款.*试跑有了进展/)
  assert.equal(f.runner.memory.ramp.level,10,'恢复后至少保住起步 10 款，不暴砍到 4 款')
  await f.ticks(4)
  assert.deepEqual(new Set(f.states()),new Set(['making']),'恢复后其余条目立即接着跑')
})

test('a game that alone keeps losing its connection is left to a person in the end, not counted as a failure',async t => {
  const f = setup(t)
  f.add(2)
  await f.ticks(2)
  for (let n=1; n<=6; n++) {
    f.end(1,stopped(reset))
    await f.tick()
    assert.deepEqual([f.store.paused(),f.runner.memory.waits],[undefined,undefined])
    if (n===6) break
    assert.deepEqual([f.item(1).state,f.item(1).retries],['retry',Math.max(0,n-3)])
    await f.tick(11*minute)
    assert.equal(f.item(1).state,'making')
  }
  assert.deepEqual([f.item(1).state,f.runner.memory.fails.make],['held',0])
  assert.match(f.told.at(-1)!,/条目 0001 .* 制作要人工处理：其他作品都正常/)
  assert.deepEqual((await f.status_()).attention.map((a:any) => a.next),['npm run -s v4 -- queue retry 0001'])
  // 验收里连不上本机服务是作品的问题。
  f.add(1)
  await f.tick()
  for (const n of [2,3]) f.end(n,stopped('内购自测未通过，connect ECONNREFUSED 127.0.0.1:5173'))
  await f.tick()
  assert.deepEqual([f.runner.memory.waits,f.item(2).retries,f.item(3).retries],[undefined,1,1])
})

test('the last game of a batch waits out a dead network as well',async t => {
  const f = setup(t)
  f.add(1)
  await f.tick()
  f.end(1,stopped(reset))
  await f.tick()
  assert.equal(f.runner.memory.waits,undefined)
  await f.tick(5*minute)
  for (let n=0; n<12; n++) {
    f.end(1,stopped(offline))
    await f.tick()
    assert.deepEqual([Object.keys(f.runner.memory.waits!),f.item(1).state,f.item(1).retries],[['network'],'retry',0])
    await f.tick(5*minute)
  }
  f.session(1)
  await f.tick(3*minute)
  assert.deepEqual([f.runner.memory.waits,f.item(1).state,f.told.length],[undefined,'making',2])
})

test('videos from two sites that cannot be reached mean the network is down, and none of them is given up',async t => {
  const f = setup(t), {material} = f.act
  f.links('https://www.youtube.com/watch?v=1','https://www.youtube.com/watch?v=2','https://www.tiktok.com/@a/video/3','https://www.youtube.com/watch?v=4')
  f.act.material = () => ({code:1,problem:down,out:{id:'x',state:'waiting'}})
  await f.ticks(3)
  assert.ok(f.runner.memory.waits?.network)
  assert.deepEqual(new Set(f.states()),new Set(['waiting']))
  const before = f.did('material').length
  await f.ticks(4,5*minute)
  assert.equal(new Set(f.did('material').slice(before).map(c => c[2])).size,4,'每 5 分钟换一条试')
  assert.ok(f.runner.memory.waits?.network)
  f.act.material = material
  await f.tick(5*minute)
  assert.deepEqual([f.did('make').length,f.states().filter(s => s==='waiting').length],[0,4])
  await f.tick()
  assert.equal(f.did('make').length,1,'网站连上了，马上放一款制作去试')
  f.session(f.trial())
  await f.tick(3*minute)
  assert.equal(f.runner.memory.waits,undefined)
  await f.ticks(20,minute)
  assert.deepEqual(f.states(),['making','making','making','making'])
})

const wall = {code:1,problem:'测评页面没有出现可播放的视频',out:{id:'x',state:'waiting'}}
test('a local material is usable during site and item cooldowns without reopening the site',async t => {
  const f = setup(t)
  f.links(...[1,2,3,4,5].map(link))
  f.act.material = () => wall
  await f.tick()
  assert.ok(f.item(1).nextAt! > f.now)
  const id = putMaterial(f.materials.dir,link(1))
  const lost = putMaterial(f.materials.dir,link(2))
  rmSync(join(f.materials.of(lost),'frames'),{recursive:true})
  f.restart()
  f.store.pause({at:new Date().toISOString(),kind:'user',reason:'人工暂停'})
  await f.tick()
  assert.equal(f.did('make').length,0)
  f.store.unpause()
  await f.ticks(3)
  assert.deepEqual([f.item(1).material,f.item(1).problem,f.item(1).nextAt,f.item(2).material],[id,undefined,undefined,undefined])
  assert.deepEqual(f.did('make').map(args => args[1]),[link(1)])
  assert.equal(f.did('material').length,4)
  assert.ok(f.runner.memory.sites!['example.org'])
})

test('three videos in a row from one site hold only that site, which is tried again until one can be fetched',async t => {
  const f = setup(t), {material} = f.act, douyin = (n:number) => 'https://www.douyin.com/video/'+n
  f.links(...[1,2,3,4,5,6].map(douyin),link(7),link(8))
  // 同一网站已经备好素材的，暂缓时照常做。
  f.store.save({...f.store.add(douyin(9),{},new Date().toISOString()),material:'douyin-9'})
  let blocked = true
  f.act.material = args => blocked && args[2].includes('douyin') ? wall : material(args)
  await f.ticks(5)
  assert.deepEqual(f.states(),['waiting','waiting','waiting','waiting','waiting','waiting','making','making','making'],'其他网站照常，先失败的也放回来')
  assert.deepEqual([f.did('material').length,f.did('make').length],[6,3],'第一轮四条一起取，之后不再碰这个网站')
  assert.equal(f.told.length,1)
  assert.match(f.told[0],/^douyin\.com 连续 3 条视频看不了/)
  assert.equal(f.store.paused(),undefined)
  const status = async () => await queue(f.library,['status'],new AbortController().signal,() => {}) as any
  assert.deepEqual((await status()).sites.map((s:any) => [s.site,s.waiting,s.failed]),[['douyin.com',6,0]])
  assert.deepEqual((await status()).attention,[])
  // 到时间只试一条，挑试得最少的。
  await f.ticks(4,3*minute)
  assert.equal(f.did('material').length,6)
  await f.ticks(3,2*minute)
  assert.equal(f.did('material').length,7)
  assert.equal(f.did('material').at(-1)![2],douyin(5))
  assert.equal(f.runner.memory.sites!['douyin.com'].failed,1)
  // 重启后接着等。登录后 queue run 会发来 probe，马上再试，取到一条就全部接着做。
  f.restart()
  await f.tick(minute)
  assert.equal(f.did('material').length,7)
  blocked = false
  f.store.request({op:'probe'})
  await f.tick()
  assert.equal(f.did('material').length,8)
  assert.deepEqual([f.runner.memory.sites,f.told.at(-1)],[{},'douyin.com 又能看了，接着做它的条目'])
  await f.tick(16*minute)
  await f.ticks(8)
  assert.deepEqual(new Set(f.states()),new Set(['making']))
  assert.equal((await status()).sites,undefined)
})

test('a video that cannot be fetched three times is given up, and a held site leaves nothing behind',async t => {
  const f = setup(t)
  f.links(...[1,2,3].map(n => 'https://www.douyin.com/video/'+n))
  f.act.material = () => wall
  await f.ticks(60,20*minute)
  assert.deepEqual([f.states(),f.did('material').length,f.did('make').length],[['failed','failed','failed'],9,0])
  assert.deepEqual([f.runner.memory.sites,f.store.paused()],[{},undefined])
  // 下一批重新数，不因为上一批失败过就马上暂缓。
  f.links('https://www.douyin.com/video/4')
  await f.ticks(2)
  assert.deepEqual([f.item(4).state,f.runner.memory.sites],['failed',{}])
})

test('a browser that does not start is tried again later and then given up without leaving a game',async t => {
  const f = setup(t)
  f.links(link(1))
  // 浏览器没起来时命令没有结果，只有原因。
  const problem = '工坊浏览器的资料目录正被另一个 Chrome 使用'
  f.act.material = () => ({code:1,problem})
  await f.ticks(12,3*minute)
  assert.deepEqual([f.did('material').length,f.did('make').length],[3,0])
  assert.deepEqual([f.item(1).state,f.item(1).problem],['failed',problem])
  assert.deepEqual(readdirSync(f.library),['.queue'])
})

test('signed games get six cover slots and five publishing slots, fewer under strain, with no daily cap unless one is set',async t => {
  const f = setup(t)
  f.add(9)
  f.runner.memory.ramp.level = 9
  await f.ticks(9)
  // 命令停在闸门前，才看得出同时有几款。
  const gate:(() => void)[] = [], cover = f.act.cover
  const open = async () => { gate.splice(0).forEach(go => go()); await f.runner.idle() }
  const round = async () => { f.runner.tick(); await sleep(20) }
  const held = (state:string) => f.states().filter(s => s===state).length
  f.act.cover = args => new Promise(done => gate.push(() => done(cover(args))))
  f.act.publish = args => new Promise(done => gate.push(() => { f.status.set(args[1],live); done({code:0}) }))
  for (let n=1; n<=9; n++) f.end(n,signed)
  await round()
  await round()
  assert.deepEqual([held('covering'),f.did('publish').length],[6,0],'封面没固定之前不发布')
  assert.deepEqual(f.did('cover')[0],['cover',f.item(1).gameId,'--ensure'])
  await open()
  await round()
  // 封面和发布各用各的名额。
  assert.deepEqual([held('covering'),held('publishing'),held('signed')],[3,5,1])
  assert.equal(f.env[f.calls.findIndex(c => c[0]==='publish')]?.CONTENT_RSI_V4_REVIEW_WAIT_MS,'120000')
  await open()
  f.machine.freeGB = 20
  await round()
  await round()
  assert.equal(held('publishing'),2,'内存不够时退回两款，不停下')
  await open()
  await round()
  await open()
  assert.equal(held('live'),9)
  assert.equal(new Set(f.did('cover').map(c => c[1])).size,9)
  assert.equal(f.did('cover').length,9)
  assert.equal(day(new Date(2026,0,5,23,59).getTime()),'2026-01-05')
  const at = (publish:number, freeGB:number, load:number) => Object.values(lanes({freeGB,load},{...f.store.config(),publish,draw:publish}))
  // 依次为画封面和发布的款数。负载高只减发布。
  assert.deepEqual(lanes({freeGB:100,load:30},f.store.config()),{draw:6,send:3})
  assert.deepEqual([at(6,100,1),at(6,100,30),at(6,20,30),at(20,100,30),at(3,100,30),at(1,20,30)],[[6,6],[6,3],[2,2],[20,10],[3,2],[1,1]])
})

test('a daily cap holds the rest until the next day and can be lifted again',async t => {
  const f = setup(t,{daily:0,publish:20})
  f.add(5)
  for (let n=1; n<=5; n++) { await f.ticks(2); f.end(n,signed) }
  await f.ticks(3)
  assert.deepEqual([new Set(f.states()),f.did('cover').length],[new Set(['signed']),5],'封面照画，只是不发')
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  f.store.configure({daily:2})
  await f.ticks(3)
  assert.equal(f.did('publish').length,2)
  await f.tick(24*60*minute)
  assert.equal(f.did('publish').length,4)
  f.store.configure({daily:null})
  await f.tick()
  assert.deepEqual(new Set(f.states()),new Set(['live']))
})

test('a cover that cannot be drawn is tried four times on its own, without holding up or pausing anything else',async t => {
  const f = setup(t), cover = f.act.cover
  f.add(5)
  f.runner.memory.ramp.level = 5
  await f.ticks(5)
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  const bad = [1,2,3,4].map(n => f.item(n).gameId!)
  f.act.cover = args => bad.includes(args[1]) ? {code:1,problem:'codex 退出 1 request timed out'} : cover(args)
  for (let n=1; n<=5; n++) f.end(n,signed)
  await f.ticks(3)
  assert.deepEqual(f.states(),['signed','signed','signed','signed','live'])
  const count = () => f.did('cover').filter(c => c[1]===bad[0]).length
  assert.deepEqual([count(),f.item(1).cover],[1,{tries:1}])
  await f.tick(4*minute)
  assert.equal(count(),1)
  await f.tick(minute)
  assert.equal(count(),2)
  await f.tick(15*minute)
  assert.equal(count(),3)
  // 其间服务恢复，画成后清掉次数，接着发布。
  f.act.cover = args => bad.slice(0,3).includes(args[1]) ? {code:1,problem:'codex 退出 1 request timed out'} : cover(args)
  await f.ticks(2,45*minute)
  assert.deepEqual(f.states(),['held','held','held','live','live'])
  assert.deepEqual([count(),f.item(4).cover],[4,undefined])
  assert.match(f.item(1).problem!,/^发布前画封面 4 次没有完成：codex 退出 1/)
  assert.deepEqual([f.store.paused(),f.runner.memory.fails],[undefined,{make:0}])
  const {attention} = await queue(f.library,['status'],new AbortController().signal,() => {}) as {attention:{next:string}[]}
  assert.deepEqual(attention.map(a => a.next),['0001','0002','0003'].map(id => 'npm run -s v4 -- queue retry '+id))
  f.act.cover = cover
  f.store.request({op:'retry',item:'0001'})
  await f.ticks(4)
  assert.deepEqual([f.item(1).state,f.item(1).cover],['live',undefined])
})

test('a usage limit on covers only puts covers off for half an hour',async t => {
  const f = setup(t), cover = f.act.cover
  f.add(4)
  await f.ticks(3)
  // 第 1 款已有人工固定的封面。
  cover(['cover',f.item(1).gameId!])
  f.act.cover = () => ({code:1,problem:'usage limit reached'})
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  f.end(2,signed)
  await f.ticks(2)
  f.end(1,signed)
  f.end(3,signed)
  await f.ticks(4)
  assert.deepEqual(f.states(),['live','signed','signed','making'],'照常制作，有封面的照常发布')
  assert.deepEqual([f.store.paused(),f.runner.memory.waits,f.did('cover').length,f.item(2).cover],[undefined,undefined,1,undefined])
  assert.deepEqual((({kind,failed}) => [kind,failed])((await f.status_()).coverPaused),['limit',0])
  f.act.cover = cover
  f.restart()
  await f.tick(20*minute)
  assert.equal(f.did('cover').length,1,'队列重启也不提前')
  await f.ticks(3,10*minute)
  assert.deepEqual(f.states(),['live','live','live','making'])
})

test('a queue restarted while a cover is being drawn waits for it instead of drawing another',async t => {
  const f = setup(t), cover = f.act.cover
  f.add(1)
  await f.tick()
  const id = f.item(1).gameId!
  f.end(1,signed)
  await f.tick()
  // 绘制进程仍在运行，队列先退出。
  f.act.cover = args => { f.busy(args[1]); return {code:0,stopped:true} }
  await f.tick()
  f.restart()
  await f.ticks(3)
  assert.deepEqual([f.item(1).state,f.did('cover').length],['covering',1])
  cover(['cover',id])
  rmSync(join(f.dir(id),'.writer'))
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  await f.ticks(2)
  assert.deepEqual([f.item(1).state,f.did('cover').length,f.did('publish').length],['live',1,1])
})

test('an unproven game stays local, a pending review is only checked again, an uncertain release is left to a person',async t => {
  const f = setup(t,{daily:0})
  f.add(4)
  for (let n=1; n<=4; n++) {
    await f.ticks(2)
    f.end(n,n===1 ? {...signed,acceptance:{evidence:{core:'unverified'}}} : signed)
  }
  await f.tick()
  f.store.configure({daily:30})
  const [,review,unknown,local] = [1,2,3,4].map(n => f.item(n).gameId!)
  f.act.publish = args => {
    const next = {[review]:released('in_review',null),[unknown]:released('unknown',null,'publish 阶段未确认'),
      [local]:released(null,null,'本机构建失败')}[args[1]]!
    f.status.set(args[1],next)
    return {code:1,problem:(next as {problem?:string}).problem}
  }
  await f.ticks(3)
  assert.deepEqual([f.item(1).state,f.item(2).state,f.item(3).state,f.item(4).state],['held','signed','held','signed'])
  assert.match(f.item(1).problem!,/首个核心操作未证实/)
  assert.match(f.item(3).problem!,/不会重发.*publish 阶段未确认/)
  // 没写过平台的不占当天名额，审核中的一直占着自己那一个。
  assert.equal(f.item(4).publish!.day,undefined)
  assert.equal(f.item(2).publish!.day,day(f.now))
  const count = (id:string) => f.did('publish').filter(c => c[1]===id).length
  assert.deepEqual([count(review),count(unknown),count(local)],[1,1,1])
  await f.ticks(3,11*minute)
  assert.equal(count(unknown),1)
  assert.equal(count(local),3)
  assert.deepEqual([f.item(4).state,f.item(4).problem],['held','本机构建失败'])
  assert.ok(count(review)>=3)
  await f.ticks(2,25*60*minute)
  assert.match(f.item(2).problem!,/审核超过 24 小时/)
  // 人工发布成功后自动认出来。
  const dir = f.dir(f.item(1).gameId!), g = readGame(dir), digest = 'a'.repeat(64)
  writeJSON(join(dir,'game.json'),{...g,current:{runId:'r',methodId:'m',digest}})
  mkdirSync(join(dir,'releases'))
  const receipt = (target:string, status:string) => writeJSON(join(dir,'releases',target+'.json'),{target,releaseId:target,profile:target,digest,status})
  receipt('prod','in_review')
  await f.tick()
  assert.equal(f.item(1).state,'held')
  // 默认只有正式号回执。有测试号回执的，两端都要是同一成品。
  receipt('prod','live')
  receipt('staging','unknown')
  await f.tick()
  assert.equal(f.item(1).state,'held')
  rmSync(join(dir,'releases/staging.json'))
  await f.tick()
  assert.equal(f.item(1).state,'live')
})

test('a cut first release waits its turn and is checked again, then handed over when it cannot be confirmed',async t => {
  const f = setup(t,{daily:0})
  f.add(3)
  for (let n=1; n<=3; n++) { await f.ticks(2); f.end(n,signed) }
  await f.tick()
  f.store.configure({daily:30})
  const [cut,stuck,mixed] = [1,2,3].map(n => f.item(n).gameId!)
  const waiting = (staging:object, prod:object|null) => ({...released('live','live','没有重传也没有取消'),releases:{staging,prod}})
  let settled = false
  f.act.publish = args => {
    f.status.set(args[1],args[1]===cut && settled ? live
      : args[1]===mixed ? waiting({status:'unknown',next:'upload'},{status:'unknown'})
      : waiting({status:'live'},{status:'unknown',next:args[1]===cut ? 'review' : 'upload'}))
    return {code:1,problem:'没有重传也没有取消'}
  }
  await f.ticks(3)
  assert.deepEqual(f.states(),['signed','signed','held'])
  assert.equal(f.env.at(-1)?.CONTENT_RSI_V4_RETRY_WAIT_MS,'0')
  const count = (id:string) => f.did('publish').filter(c => c[1]===id).length
  assert.deepEqual([count(cut),count(stuck),count(mixed)],[1,1,1],'十分钟内不再核对')
  settled = true
  await f.ticks(2,11*minute)
  assert.equal(f.item(1).state,'live')
  assert.equal(f.item(2).publish!.tries,0)
  for (let n=0; n<20; n++) await f.tick(11*minute)
  assert.equal(f.item(2).state,'held')
  assert.match(f.item(2).problem!,/超过 3 小时仍不能确认安全/)
  const last = count(stuck)
  await f.ticks(3,11*minute)
  assert.equal(count(stuck),last)
  assert.equal(count(mixed),1)
})

test('drop forgets an entry without stopping its game, and retry picks a failed one up where it was',async t => {
  const f = setup(t)
  f.add(3)
  await f.ticks(3)
  f.store.request({op:'drop',item:'0001'})
  f.end(2,{status:'failed',problem:'返修后仍未通过'})
  await f.ticks(2)
  assert.deepEqual(f.states(),['dropped','failed','making'])
  assert.equal(writer(f.dir(f.item(1).gameId!)),process.pid)
  f.end(1,signed)
  await f.ticks(2)
  assert.equal(f.item(1).state,'dropped')
  assert.equal(f.did('publish').length,0)
  // 修好环境后重试：原作品已能通过，就直接进入发布，不重做。
  f.status.set(f.item(2).gameId!,signed)
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  f.store.request({op:'retry',item:'0002'})
  await f.ticks(3)
  assert.equal(f.item(2).state,'live')
  assert.equal(f.did('make').length,3)
})

// 真实命令把 --staging-only 写进作品档案，替身照做。
function limit(dir:string, args:string[]) {
  if (!args.includes('--staging-only')) return
  const g = readGame(dir)
  g.stagingOnly = true
  logState(dir,g,'staging-only')
}
const receipts = (dir:string, ...targets:string[]) => {
  const digest = 'a'.repeat(64), g = readGame(dir)
  writeJSON(join(dir,'game.json'),{...g,current:{runId:'r',methodId:'m',digest}})
  mkdirSync(join(dir,'releases'),{recursive:true})
  for (const target of targets) writeJSON(join(dir,'releases',target+'.json'),{target,releaseId:target,profile:target,digest,status:'live'})
}

test('仅测试号的条目只发到测试号就结束，用户转正式号后才算公开',async t => {
  const f = setup(t)
  f.add(1,{stagingOnly:true})
  f.add(1)
  await f.ticks(2)
  assert.ok(f.did('make')[0].includes('--staging-only'))
  assert.ok(!f.did('make')[1].includes('--staging-only'))
  const [id,both] = [1,2].map(n => f.item(n).gameId!)
  assert.deepEqual([readGame(f.dir(id)).stagingOnly,readGame(f.dir(both)).stagingOnly],[true,undefined])
  f.act.publish = args => { f.status.set(args[1],args[1]===id ? staged : live); return {code:0} }
  f.end(1,signed)
  f.end(2,signed)
  await f.ticks(4)
  assert.deepEqual(f.states(),['staged','live'])
  assert.deepEqual(f.did('publish').find(c => c[1]===id),['publish',id],'档案已写好，不必再带')
  assert.match(f.log.join('\n'),/条目 0001 .* 测试号已公开，按档案不发正式号/)
  const report = async () => await queue(f.library,['status'],new AbortController().signal,() => {}) as {staged?:object[],attention:object[],counts:Record<string,number>}
  const seen = await report()
  assert.deepEqual([seen.staged,seen.attention,seen.counts],[[{item:'0001',gameId:id}],[],{staged:1,live:1}],'不给会发正式号的 next')
  // 之后每轮都不再发布，直到人工转了正式号。
  receipts(f.dir(id),'staging')
  await f.ticks(3,11*minute)
  assert.equal(f.did('publish').length,2)
  assert.equal(f.item(1).state,'staged')
  receipts(f.dir(id),'staging','prod')
  await f.tick()
  assert.equal(f.item(1).state,'live')
  assert.equal((await report()).staged,undefined)
})

test('原来要发正式号的条目可以重试并改为仅测试号，写进档案之前都随命令带上',async t => {
  const f = setup(t), signal = new AbortController().signal
  const retry = (...args:string[]) => queue(f.library,['retry',...args],signal,() => {})
  f.add(3)
  await f.ticks(3)
  const [signedId,failedId,localId] = [1,2,3].map(n => f.item(n).gameId!)
  for (const n of [1,2,3]) f.store.request({op:'drop',item:'000'+n})
  await f.tick()
  assert.deepEqual(new Set(f.states()),new Set(['dropped']))
  // 一款移出后才签收，一款返修后仍未通过。
  f.end(1,signed)
  const g = readGame(f.dir(failedId)), runs = join(f.dir(failedId),'runs',g.run.runId)
  Object.assign(g.run,{phase:'integrate',repairs:1})
  g.status = 'failed'
  logState(f.dir(failedId),g,'failed')
  mkdirSync(runs,{recursive:true})
  writeFileSync(join(runs,'repair.md'),'ok')
  f.end(2,{...stopped('返修后仍未通过'),status:'failed',repairs:1})
  const resume = f.act.resume
  f.act.resume = args => { limit(f.dir(args[1]),args); return resume(args) }
  // 第一次发布没能写进档案，第二次仍带着选项。
  let tries = 0
  f.act.publish = args => {
    if (args[1]===signedId && !tries++) { f.status.set(signedId,released(null,null,'此游戏有操作在进行')); return {code:1,problem:'此游戏有操作在进行'} }
    limit(f.dir(args[1]),args)
    f.status.set(args[1],readGame(f.dir(args[1])).stagingOnly ? staged : live)
    return {code:0}
  }
  // 队列在运行时，请求由它取走处理。
  writeJSON(join(f.store.dir,'.writer'),{pid:process.pid,token:'fake'})
  await retry('0001','0002','--staging-only')
  await f.ticks(4)
  assert.deepEqual(f.did('resume'),[['resume',failedId,'--staging-only','--detach']])
  f.end(2,signed)
  await f.ticks(4,11*minute)
  assert.deepEqual(f.states(),['staged','staged','dropped'])
  assert.deepEqual(f.did('publish').filter(c => c[1]===signedId),[['publish',signedId,'--staging-only'],['publish',signedId,'--staging-only']])
  assert.deepEqual(f.did('publish').filter(c => c[1]===failedId),[['publish',failedId]])

  // 已有正式号回执、已由用户转正式号的，不能从队列改回。
  receipts(f.dir(localId),'staging','prod')
  await assert.rejects(retry('0003','--staging-only'),/正式号已有发布记录/)
  rmSync(join(f.dir(localId),'releases'),{recursive:true})
  writeJSON(join(f.dir(localId),'game.json'),{...readGame(f.dir(localId)),stagingOnly:false})
  await assert.rejects(retry('0003','--staging-only'),/已用 publish --prod 转正式号/)
  await assert.rejects(queue(f.library,['drop','0003','--staging-only'],signal,() => {}),/--staging-only/)
  assert.equal(f.item(3).state,'dropped')
})

// 判断在 make 里、建档之前进行，所以没做成时只有条目，没有作品。
test('判断视频类型时用量到顶或断网，按模型的问题等恢复，不建档也不算失败',async t => {
  const f = setup(t), make = f.act.make
  f.add(2)
  f.act.make = () => ({code:1,problem:"Claude 回合未完成 You've hit your usage limit"})
  await f.tick()
  assert.deepEqual([f.item(1).state,f.item(1).retries,Object.keys(f.runner.memory.waits!)],['waiting',0,['limit']])
  assert.ok(!existsSync(f.dir(f.item(1).gameId!)))
  await f.ticks(3)
  assert.equal(f.did('make').length,1,'停着时不再派')
  f.act.make = make
  while (!f.trial()) await f.tick(minute)
  assert.equal(f.item(f.trial()).state,'making')
  assert.equal(f.runner.memory.fails.make,0)
})

test('拿不准的作品单独列出，指定类型时旧队列先拦下',async t => {
  const f = setup(t), signal = new AbortController().signal
  const add = (...args:string[]) => queue(f.library,['add',...args],signal,() => {})
  f.add(3)
  await f.ticks(3)
  assert.equal((await f.status_()).unsure,undefined)
  for (const [n,unsure] of [[1,true],[2,undefined]] as const) {
    const dir = f.dir(f.item(n).gameId!)
    writeJSON(join(dir,'game.json'),{...readGame(dir),videoKind:{kind:'non-game',by:'agent',reason:'画面太暗',unsure}})
  }
  assert.deepEqual((await f.status_()).unsure,[{item:'0001',gameId:f.item(1).gameId,reason:'画面太暗'}])
  await assert.rejects(add(link(9),'--kind','games'),/--kind 只能是 game 或 non-game/)
  const lock = join(f.store.dir,'.writer'), {kind:_,...old} = f.store.memory()!
  writeJSON(lock,{pid:process.pid,token:'old'})
  f.store.remember(old)
  await assert.rejects(add(link(9),'--kind','game'),/还是旧版本，不认识指定的视频类型.*kill -TERM/)
  assert.equal(f.store.list().length,3)
  rmSync(lock)
  await add(link(9),'--kind','game')
  await add(link(8))
  assert.deepEqual([f.item(4).options,f.item(5).options],[{iap:true,kind:'game'},{iap:true}])
})

test('还没重启的旧队列不认识仅测试号，加入和重试都先拦下',async t => {
  const f = setup(t), signal = new AbortController().signal
  const add = (...args:string[]) => queue(f.library,['add',...args],signal,() => {})
  f.add(1)
  await f.tick()
  f.store.request({op:'drop',item:'0001'})
  await f.tick()
  // 旧进程持有队列写锁，留下的记录里没有这一项。
  const lock = join(f.store.dir,'.writer'), {stagingOnly:_,...old} = f.store.memory()!
  writeJSON(lock,{pid:process.pid,token:'old'})
  f.store.remember(old)
  await assert.rejects(add(link(9),'--staging-only'),/还是旧版本.*会照旧发到正式号.*kill -TERM/)
  await assert.rejects(queue(f.library,['retry','0001','--staging-only'],signal,() => {}),/还是旧版本/)
  assert.deepEqual([f.store.list().length,f.item(1).state,f.store.take()],[1,'dropped',[]])
  f.store.remember({...old,stagingOnly:true})
  await add(link(9),'--staging-only')
  assert.deepEqual(f.item(2).options,{stagingOnly:true,iap:true})
  rmSync(lock)
  await assert.rejects(add(link(8),'--staging-only','--local-only'),/只能选一个/)
  // 相同的输入已在排队，而且当初要发正式号。
  await add(link(7))
  await assert.rejects(add(link(6),link(7),'--staging-only'),/条目 0003 是相同的输入/)
  assert.equal(f.store.list().length,3)
  assert.deepEqual((await add(link(9),'--staging-only') as {skipped:string[]}).skipped,[link(9)])
})

const usage = 'Claude 回合未完成 You\'ve reached your team\'s shared daily usage limit. It resets on '
const resets = (at:number) => {
  const d = new Date(at), pad = (n:number) => String(n).padStart(2,'0')
  return usage+d.toLocaleString('en-US',{month:'long',day:'numeric',timeZone:'UTC'})+' at '+pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())+' UTC. To continue, ask your admin for more usage credits.'
}
test('a usage limit without a time is tried every fifteen minutes in turn, a pause made by a person comes first, and only real progress opens up again',async t => {
  const f = setup(t), limit = stopped('Claude 回合未完成 usage limit reached')
  f.add(8)
  await f.ticks(3)
  f.runner.memory.ramp.level = 6
  await f.ticks(3)
  for (const n of [1,2]) f.end(n,limit)
  await f.tick()
  const calls = () => f.calls.length, before = calls(), waits = () => Object.keys(f.runner.memory.waits ?? {})
  assert.deepEqual(waits(),['limit'])
  await f.ticks(4,3*minute)
  assert.equal(calls(),before,'15 分钟内不试')
  // 队列重启不影响试跑的时间。
  f.restart()
  await f.ticks(2,2*minute)
  assert.equal(calls(),before+1,'只放一款，续办优先')
  assert.deepEqual([f.calls.at(-1),f.trial()],[['resume',f.item(1).gameId,'--detach'],1])
  // 又到顶，再等 15 分钟，换一款试。
  f.end(1,limit)
  await f.tick()
  assert.deepEqual([waits(),f.trial(),f.item(1).retries,f.runner.memory.waits?.limit?.failed],[['limit'],0,0,1])
  await f.ticks(4,3*minute)
  assert.equal(calls(),before+1)
  await f.tick(4*minute)
  assert.deepEqual([calls(),f.calls.at(-1)],[before+2,['resume',f.item(2).gameId,'--detach']])
  // 因别的原因没跑成，说明不了额度，马上换一款。
  f.end(2,stopped('网络断开'))
  await f.ticks(2)
  assert.deepEqual([f.calls.at(-1),f.item(2).retries],[['resume',f.item(1).gameId,'--detach'],1])
  // 人工暂停盖在上面。期间试跑有了进展也不派新作，原因还记着。
  await queue(f.library,['pause'],new AbortController().signal,() => {})
  f.session(1)
  await f.ticks(5,31*minute)
  assert.deepEqual([f.store.paused()?.kind,waits(),calls()],['user',['limit'],before+3])
  f.store.unpause()
  await f.tick()
  assert.deepEqual([waits(),f.runner.memory.ramp.level],[[],6],'原本上限 6 款，恢复时保住 6 款不暴砍')
})

test('a limit that names its reset time is tried then, while covers, publishing and running games go on',async t => {
  const f = setup(t), waits = () => f.runner.memory.waits
  f.add(8)
  await f.ticks(6)
  const reset = Math.ceil((f.now+90*minute)/minute)*minute
  // 同一批在途作品陆续到顶，只算一次，通知也只弹一条。
  for (const n of [1,2]) f.end(n,stopped(resets(reset)))
  f.end(3,signed)
  await f.tick()
  assert.equal(waits()?.limit?.nextAt,reset+minute)
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  await f.ticks(3)
  assert.equal(f.item(3).state,'live','已签收的照常画封面和发布')
  // 稍后停下的报出更晚的时间，以晚的为准。更早的不提前。
  f.end(4,stopped(resets(reset+30*minute)))
  await f.tick()
  f.end(5,stopped(resets(reset)))
  await f.tick()
  assert.deepEqual([waits()?.limit?.nextAt,f.states()],[reset+31*minute,['retry','retry','live','retry','retry','making','making','waiting']])
  assert.equal(f.told.length,1)
  assert.match(f.told[0],/^模型用量到顶或限流，制作已暂停，封面和发布照常，.*放一款试跑/)
  const sent = () => f.did('make').length+f.did('resume').length, before = sent()
  f.restart()
  while (f.now+5*minute<reset+31*minute) await f.tick(5*minute)
  assert.equal(sent(),before,'没到时间不试，重启也一样')
  const report = await f.status_()
  assert.deepEqual([report.paused,report.makingPaused.reasons.map((r:any) => [r.kind,r.failed,r.nextAt])],[undefined,[['limit',0,new Date(reset+31*minute).toISOString()]]])
  await f.tick(reset+31*minute-f.now)
  assert.equal(sent(),before+1)
  // 又到顶并给出新的时间。
  const second = reset+120*minute
  f.end(f.trial(),stopped(resets(second)))
  await f.tick()
  assert.equal(waits()?.limit?.nextAt,second+minute)
  // 人工要求马上试，也只放一款。
  writeJSON(join(f.store.dir,'.writer'),{pid:process.pid,token:'queue'})
  await queue(f.library,['run'],new AbortController().signal,() => {})
  await f.ticks(3)
  assert.deepEqual([sent(),f.trial()],[before+2,2],'换了一款')
  // 交付一个回合就是进展。
  appendFileSync(join(f.dir(f.item(2).gameId!),'runs.jsonl'),JSON.stringify({action:'integrate',at:new Date(f.now).toISOString()})+'\n')
  await f.tick()
  assert.deepEqual([waits(),f.runner.memory.ramp.level],[undefined,10])
  assert.ok(f.store.list().every(i => i.retries===0 && i.state!=='failed'))
})

const wrap = 'Claude 回合未完成 Slot reached quota wrap threshold; wrap-up prompt sent'
const noSlot = 'Claude 回合未完成 Auto-pick failed: No eligible slot available'

test('旧队列停在收尾保护时，按原绑定拆开等待，重启立即派新作',async t => {
  const f = setup(t)
  const home = f.library, sessions = join(home,'.loopit-ops/control-hub-sessions')
  mkdirSync(sessions,{recursive:true})
  const id = 'aa000000-0000-0000-0000-000000000001'
  writeJSON(join(sessions,id+'.json'),{slotId:'9'})
  const script = join(home,'.codex/skills/claude-control-hub/scripts/hub.mjs')
  mkdirSync(join(script,'..'),{recursive:true})
  writeFileSync(script,`if (process.argv[2]!=='slots') process.exit(1)
    console.log(JSON.stringify({ok:true,wrapThreshold:81,slots:[{id:'9',fiveHourPct:81},{id:'7',fiveHourPct:79}]}))`)
  // Hub 替身和绑定都放在临时 HOME，测试不访问本机槽位。
  const result = spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',`
    import {sessionSlot,fullSlots} from './system/queue/upstream.ts'
    console.log(JSON.stringify([sessionSlot('${id}'),sessionSlot('../other'),[...fullSlots()]]))`],
    {cwd:repo,env:{HOME:home,USERPROFILE:home},encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  const [slot,bad,full] = JSON.parse(result.stdout)
  assert.deepEqual([slot,bad,full],['9',null,['9']])
  f.deps.slot = () => slot
  f.deps.fullSlots = () => new Set(full)
  f.add(4)
  await f.ticks(2)
  for (const n of [1,2]) {
    const i = f.item(n), dir = f.dir(i.gameId!)
    logState(dir,{...readGame(dir),threadId:id},'session')
    f.end(n,stopped(wrap))
    f.store.save({...i,state:'retry',problem:wrap})
  }
  f.store.remember({...f.runner.memory,waits:{limit:{at:f.now,reason:wrap,failed:7,nextAt:f.now+minute}},trial:{tried:{'0001':f.now}}})
  f.store.request({op:'probe'})
  f.restart()
  await f.tick()
  assert.deepEqual([f.states(),f.trial(),f.runner.memory.waits],[['retry','retry','making','waiting'],0,undefined])
  await f.tick(minute)
  assert.deepEqual(f.states(),['retry','retry','making','making'])
  assert.equal(f.did('resume').length,0)
})

test('同槽位收尾只等原会话，新作和其他槽位照常，恢复后仍按原编号续办',async t => {
  const f = setup(t,{max:4})
  f.add(6)
  await f.ticks(4)
  const ids = [1,2,3,4].map(n => f.item(n).gameId!)
  const full = new Set(['9'])
  f.deps.slot = id => id===ids[2] ? '7' : '9'
  f.deps.fullSlots = () => full
  for (const [i,id] of ids.entries()) {
    const d = f.dir(id)
    logState(d,{...readGame(d),threadId:id},'session')
    f.end(i+1,stopped(i===3 ? '普通中断' : wrap))
  }
  await f.ticks(3)
  assert.deepEqual(f.states(),['retry','retry','retry','retry','making','making'])
  assert.equal(f.runner.memory.waits,undefined)
  f.restart()
  await f.tick(15*minute)
  assert.deepEqual(f.did('resume'),[['resume',ids[2],'--detach']],'9 号还满着，先试 7 号')
  await f.tick()
  writeJSON(join(f.store.dir,'.writer'),{pid:process.pid,token:'queue'})
  const report = await f.status_()
  assert.match(report.hold,/槽位/)
  assert.equal(report.makingPaused,undefined)
  assert.deepEqual(report.slotWaits,[{slot:'7',probe:'0003'},{slot:'9',nextAt:new Date(f.now+45000).toISOString()}])
  f.end(3,signed)
  full.clear()
  await f.tick(minute)
  f.restart()
  await f.ticks(2)
  assert.deepEqual(f.did('resume').map(c => c[1]),[ids[2],ids[0]],'试跑中途重启，同一槽位也只试一款')
  f.end(1,stopped(wrap))
  await f.tick()
  f.restart()
  await f.tick(14*minute)
  assert.equal(f.did('resume').length,2,'试跑没成，不连着试同槽的其他款')
  await f.tick(minute)
  const trial = ids.indexOf(f.did('resume').at(-1)![1])+1
  f.session(trial)
  await f.tick(3*minute)
  assert.equal(f.did('resume').length,4)
  assert.ok([1,2,3].every(n => f.item(n).retries===0 && f.item(n).gameId===ids[n-1]))
})

test('更新前留下的槽位暂停不挡新作，保留人工暂停和其他原因',async t => {
  const f = setup(t,{max:2})
  f.add(4)
  await f.ticks(2)
  for (const n of [1,2]) f.end(n,stopped(wrap))
  await f.tick()
  const w = {at:f.now,reason:wrap,failed:7,nextAt:f.now+15*minute}
  f.store.remember({...f.runner.memory,slots:undefined,waits:{limit:w,network:{...w,reason:offline,nextAt:f.now+minute}},trial:{tried:{'0001':f.now}}})
  f.store.pause({kind:'user',reason:'人工暂停',at:new Date().toISOString()})
  f.restart()
  await f.tick()
  assert.deepEqual(Object.keys(f.runner.memory.waits!),['network'])
  assert.equal(f.did('make').length,2)
  f.store.unpause()
  await f.tick(minute)
  assert.equal(f.trial(),3,'续办有两款也允许试新作')
  f.session(3)
  await f.tick(3*minute)
  assert.deepEqual(f.states(),['retry','retry','making','making'])
  assert.equal(f.runner.memory.waits,undefined)
  assert.equal(f.did('resume').length,0)
})

test('自动选槽暂时无位不扣重试次数，不拦已有原会话，也不一轮轮重派',async t => {
  const f = setup(t,{max:2}), make = f.act.make
  f.add(4)
  await f.tick()
  const dir = f.dir(f.item(1).gameId!)
  logState(dir,{...readGame(dir),threadId:'old'},'session')
  f.deps.slot = () => '7'
  f.end(1,stopped('普通中断'))
  f.act.make = () => ({code:1,problem:noSlot})
  await f.ticks(2)
  const reserved = f.item(2).gameId
  f.restart()
  await f.tick(6*minute)
  assert.deepEqual([f.did('make').length,f.did('resume').length,f.item(2).retries],[2,1,0])
  f.act.make = make
  await f.tick(10*minute)
  assert.deepEqual([f.item(2).state,f.item(2).gameId],['making',reserved])
  assert.equal(f.store.paused(),undefined)
})

test('5h 短期收尾睡到准确重置点不空转，7d 长期限额（>5h）自动换新会话续办',async t => {
  const f = setup(t,{max:4})
  const home = f.library
  const script = join(home,'.codex/skills/claude-control-hub/scripts/hub.mjs')
  mkdirSync(join(script,'..'),{recursive:true})
  const shortReset = f.now+2*60*minute, longReset = f.now+72*60*minute
  writeFileSync(script,`if (process.argv[2]!=='slots') process.exit(1)
    console.log(JSON.stringify({ok:true,wrapThreshold:78,weeklyWrapThreshold:95,slots:[
      {id:'3',fiveHourPct:0,sevenDayPct:96,shouldWrap:true,blockMetric:'7d',resetsAtMs:${shortReset}},
      {id:'10',fiveHourPct:0,sevenDayPct:95,shouldWrap:true,blockMetric:'7d',resetsAtMs:${longReset}},
      {id:'6',fiveHourPct:12,sevenDayPct:18,shouldWrap:false,blockMetric:null,resetsAtMs:null}
    ]}))`)
  const parsed = spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',`
    import {slotQuotas} from './system/queue/upstream.ts'
    console.log(JSON.stringify(Object.fromEntries(slotQuotas())))`],
    {cwd:repo,env:{HOME:home,USERPROFILE:home},encoding:'utf8'})
  assert.equal(parsed.status,0,parsed.stderr)
  assert.deepEqual(JSON.parse(parsed.stdout),{
    '3':{blocked:true,metric:'7d',resetsAt:shortReset},
    '10':{blocked:true,metric:'7d',resetsAt:longReset},
    '6':{blocked:false},
  })

  // 2 款在 3 号（距重置 2h <= 5h），2 款在 10 号（距重置 72h > 5h）。
  f.add(4)
  await f.ticks(4)
  const ids = [1,2,3,4].map(n => f.item(n).gameId!)
  const quotas = new Map<string,{blocked:boolean,metric?:string,resetsAt?:number}>([
    ['3',{blocked:true,metric:'7d',resetsAt:shortReset}],
    ['10',{blocked:true,metric:'7d',resetsAt:longReset}],
  ])
  f.deps.slot = id => id===ids[0] || id===ids[1] ? '3' : '10'
  f.deps.slotQuotas = () => quotas
  for (const [i,id] of ids.entries()) {
    const d = f.dir(id)
    logState(d,{...readGame(d),threadId:id},'session')
    f.end(i+1,stopped(wrap))
  }
  await f.ticks(3)
  // 10 号两款立即带 --fresh-session 换健康槽位续办；3 号两款原地等到重置点，不每 15 分钟盲撞。
  assert.deepEqual(f.did('resume'),[['resume',ids[2],'--fresh-session','--detach'],['resume',ids[3],'--fresh-session','--detach']])
  assert.equal(f.runner.memory.slots?.['3']?.nextAt,shortReset+minute)
  assert.equal(f.runner.memory.slots?.['10'],undefined,'无留在 10 号等待的作品')
  // 1 小时 59 分钟内绝不试跑 3 号。
  for (let n=0; n<6; n++) await f.tick(19*minute)
  assert.equal(f.did('resume').length,2,'5h 内重置前零空转')
  // 到重置点若 Hub 仍报 blocked，继续顺延而不拉起 PTY。
  await f.tick(10*minute)
  assert.equal(f.did('resume').length,2)
  // Hub 解封后才放一款原会话试跑（不带 --fresh-session）。
  quotas.set('3',{blocked:false})
  await f.tick(minute)
  assert.deepEqual(f.did('resume').at(-1),['resume',ids[0],'--detach'])
})

test('已停留在某槽位等待的条目，发现该槽位进入长期限额（>5h）时一并切为换新会话',async t => {
  const f = setup(t,{max:2})
  f.add(2)
  await f.ticks(2)
  const ids = [1,2].map(n => f.item(n).gameId!)
  f.deps.slot = () => '10'
  let long = false
  f.deps.slotQuotas = () => new Map([['10',long ? {blocked:true,metric:'7d',resetsAt:f.now+48*60*minute} : {blocked:true,metric:'5h',resetsAt:f.now+60*minute}]])
  for (const [i,id] of ids.entries()) {
    const d = f.dir(id)
    logState(d,{...readGame(d),threadId:id},'session')
    f.end(i+1,stopped(wrap))
  }
  await f.tick()
  assert.deepEqual([f.states(),f.did('resume').length],[['retry','retry'],0])
  long = true
  await f.ticks(2)
  assert.deepEqual(f.did('resume'),[['resume',ids[0],'--fresh-session','--detach'],['resume',ids[1],'--fresh-session','--detach']])
  assert.equal(f.runner.memory.slots,undefined)
})

test('人工 retry 移出的收尾作品时，不再复用旧的收尾报错把当前槽位误封 15 分钟',async t => {
  const f = setup(t,{max:2})
  f.add(1)
  await f.tick()
  const id = f.item(1).gameId!
  const d = f.dir(id)
  logState(d,{...readGame(d),threadId:id},'session')
  f.deps.slot = () => '7'
  f.end(1,stopped(wrap))
  await f.tick()
  f.store.request({op:'drop',item:'0001'})
  await f.tick()
  f.runner.memory.slots = undefined
  f.store.request({op:'retry',item:'0001'})
  await f.ticks(2)
  assert.equal(f.runner.memory.slots?.['7'],undefined,'不能把旧报错算到当前槽位头上')
  assert.deepEqual(f.did('resume'),[['resume',id,'--detach']])
})

test('单槽或单组织硬限额不触发全队列暂停：超 5h 自动换新会话，5h 内仅冷却该槽位',async t => {
  const f = setup(t,{max:4})
  f.add(5)
  await f.ticks(3)
  const ids = [1,2,3].map(n => f.item(n).gameId!)
  f.deps.slot = id => id===ids[0] ? '12' : id===ids[1] ? '13' : '14'
  const shortAt = f.now+2*60*minute, longAt = f.now+16*60*minute
  for (const [i,id] of ids.entries()) {
    const d = f.dir(id)
    logState(d,{...readGame(d),threadId:id},'session')
    const fmt = (ms:number) => {
      const dt = new Date(ms)
      const mon = ['January','February','March','April','May','June','July','August','September','October','November','December'][dt.getUTCMonth()]
      return mon+' '+dt.getUTCDate()+' at '+String(dt.getUTCHours()).padStart(2,'0')+':'+String(dt.getUTCMinutes()).padStart(2,'0')+' UTC'
    }
    const problem = i<2
      ? "Claude 回合未完成 You've reached your team's shared weekly usage limit. It resets on "+fmt(longAt)+'. To continue, ask your admin for more usage credits.'
      : 'Claude 回合未完成 Slot 14 limited ('+fmt(shortAt)+')'
    f.end(i+1,stopped(problem))
  }
  await f.ticks(4)
  assert.equal(f.runner.memory.waits,undefined,'单槽/单组织硬限额不得触发全局暂停')
  assert.deepEqual(f.did('resume'),[['resume',ids[0],'--fresh-session','--detach'],['resume',ids[1],'--fresh-session','--detach']])
  assert.equal(f.item(3).state,'retry','5h 内硬限额仅留在原槽位等待')
  assert.equal(Math.abs((f.runner.memory.slots?.['14']?.nextAt ?? 0)-(shortAt+minute))<=minute,true)
  assert.equal(f.item(4).state,'making','其他健康槽位照常派发新作')
})

test('升级重启后，旧全局限额里绑定到具体槽位的长期限额自动拆出并换新会话，保留并存断网等待',async t => {
  const f = setup(t,{max:3})
  f.add(3)
  await f.ticks(2)
  const ids = [1,2].map(n => f.item(n).gameId!)
  f.deps.slot = id => id===ids[0] ? '12' : '13'
  const longAt = f.now+18*60*minute
  const dt = new Date(longAt)
  const mon = ['January','February','March','April','May','June','July','August','September','October','November','December'][dt.getUTCMonth()]
  const teamMsg = "Claude 回合未完成 You've reached your team's shared weekly usage limit. It resets on "+mon+' '+dt.getUTCDate()+' at '+String(dt.getUTCHours()).padStart(2,'0')+':'+String(dt.getUTCMinutes()).padStart(2,'0')+' UTC.'
  for (const [i,id] of ids.entries()) {
    const d = f.dir(id)
    logState(d,{...readGame(d),threadId:id},'session')
    f.store.save({...f.item(i+1),state:'retry',problem:teamMsg})
  }
  const w = {at:f.now,reason:teamMsg,failed:0,nextAt:longAt}
  f.store.remember({...f.runner.memory,waits:{limit:w,network:{at:f.now,reason:offline,failed:0,nextAt:f.now+minute}},trial:{item:'0001',tried:{'0001':f.now}}})
  f.restart()
  await f.tick()
  assert.deepEqual(Object.keys(f.runner.memory.waits!),['network'],'拆掉单槽全局限额，保留并存断网等待')
  assert.equal(f.item(1).fresh,true)
  assert.equal(f.item(2).fresh,true)
  f.runner.memory.waits = undefined
  f.runner.memory.trial = undefined
  await f.ticks(3)
  assert.deepEqual(f.did('resume'),[['resume',ids[0],'--fresh-session','--detach'],['resume',ids[1],'--fresh-session','--detach']])
  assert.equal(f.item(3).state,'making')
})

test('a rate limit or a passing server error holds only that game, and stops making once a second game meets it',async t => {
  const f = setup(t), rate = 'Claude 回合未完成 API Error: 429 rate_limit_error'
  const busy = 'Claude 回合未完成 API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
  for (const [kind,problem,first] of [['limit',rate,15],['overload',busy,2]] as const) {
    f.add(4)
    f.runner.memory.ramp.level = 15
    const making = () => f.store.list().filter(i => i.state==='making').map(i => Number(i.id))
    for (let n=0; making().length<3; n++) { assert.ok(n<40); await f.tick() }
    const [a,b] = making()
    f.end(a,stopped(problem))
    await f.tick()
    assert.deepEqual([f.runner.memory.waits,f.item(a).state,f.item(a).retries],[undefined,'retry',0],'只有这一款等')
    const count = f.did('make').length
    f.add(1)
    await f.ticks(2)
    assert.ok(f.did('make').length>count || !f.states().includes('waiting'),'别的照常开工')
    f.end(b,stopped(problem))
    await f.tick()
    const at = f.now
    assert.deepEqual([Object.keys(f.runner.memory.waits!),Math.round((f.runner.memory.waits![kind]!.nextAt!-at)/minute)],[[kind],first])
    // 一直没好，临时出错的间隔逐次拉长。
    const gaps:number[] = []
    for (let n=0; n<6; n++) {
      while (!f.trial()) await f.tick(30000)
      f.end(f.trial(),stopped(problem))
      await f.tick()
      gaps.push(Math.round((f.runner.memory.waits![kind]!.nextAt!-f.now)/minute))
    }
    assert.deepEqual(gaps,kind==='limit' ? [15,15,15,15,15,15] : [5,10,20,30,30,30])
    while (!f.trial()) await f.tick(minute)
    f.session(f.trial())
    await f.tick(3*minute)
    assert.equal(f.runner.memory.waits,undefined)
    assert.ok(f.store.list().every(i => i.retries===0 && !['failed','held'].includes(i.state)))
  }
  assert.deepEqual([f.store.paused(),f.runner.memory.fails.make],[undefined,0])
})

test('a lost login leaves one game to a person, and a second one stops making until a person runs the queue again',async t => {
  const f = setup(t)
  f.add(6)
  await f.ticks(4)
  f.end(1,stopped('Claude 回合未完成 Slot 9 requires /login'))
  await f.tick()
  assert.deepEqual([f.item(1).state,f.runner.memory.waits,f.told.length],['held',undefined,1])
  assert.match(f.told[0],/制作要人工处理：登录后用 queue retry 续办.*Slot 9 requires \/login/)
  assert.equal(f.item(5).state,'making','别的照常')
  // 登录后重试这一款，直接按原编号续办，不会照上次的报错又交给人。
  f.store.request({op:'retry',item:'0001'})
  await f.tick()
  assert.deepEqual([f.item(1).state,f.did('resume').map(c => c[1])],['making',[f.item(1).gameId]])
  f.end(1,stopped('Claude 回合未完成 Slot 9 requires /login'))
  await f.tick()
  assert.equal(f.item(1).state,'held')
  f.end(2,stopped('Claude 回合未完成 API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'))
  await f.tick()
  assert.deepEqual([Object.keys(f.runner.memory.waits!),f.item(1).state,f.item(2).state],[['auth'],'retry','retry'],'先前那款也一并等着')
  const calls = () => f.did('make').length+f.did('resume').length, before = calls()
  f.end(3,signed)
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  await f.ticks(20,60*minute)
  assert.deepEqual([calls(),f.item(3).state],[before,'live'],'不自己试，封面和发布照常')
  assert.equal((await f.status_()).makingPaused.reasons[0].next,'npm run -s v4 -- queue run --detach')
  assert.match(f.told[1],/登录或授权失效，制作已暂停.*请重新登录后运行 queue run/)
  assert.equal(f.told.length,2)
  // 登录后由人恢复。重启不丢。
  f.restart()
  writeJSON(join(f.store.dir,'.writer'),{pid:process.pid,token:'queue'})
  await queue(f.library,['run'],new AbortController().signal,() => {})
  await f.ticks(2)
  assert.deepEqual([calls(),f.trial()],[before+1,1])
  f.session(1)
  await f.tick(3*minute)
  assert.equal(f.runner.memory.waits,undefined)
  assert.ok(f.store.list().every(i => i.retries===0))
})

test('reasons are kept apart: a limit that shows the network is back leaves only the limit, and a broken network does not clear a limit',async t => {
  const f = setup(t), kinds = () => Object.keys(f.runner.memory.waits ?? {})
  f.add(5)
  await f.ticks(5)
  const until = Math.ceil((f.now+60*minute)/minute)*minute
  f.end(1,stopped(resets(until)))
  f.end(2,stopped(offline))
  f.end(3,stopped(reset))
  await f.tick()
  assert.deepEqual(kinds().sort(),['limit','network'])
  const calls = f.calls.length
  await f.ticks(5,10*minute)
  assert.equal(f.calls.length,calls,'用量没到时间，不拿制作去试网络')
  // 素材能试网络。连上了就只剩用量这一条。
  f.links(link(50))
  await f.tick()
  assert.deepEqual([f.did('material').length,kinds()],[1,['limit']])
  while (!f.trial()) await f.tick(5*minute)
  // 试跑断线，用量的记录还在。
  f.end(f.trial(),stopped(offline))
  await f.tick()
  assert.deepEqual(kinds().sort(),['limit','network'])
  await f.tick(5*minute)
  f.end(f.trial(),stopped(resets(f.now+60*minute)))
  await f.tick()
  assert.deepEqual(kinds(),['limit'],'能报出用量，说明网络通了')
})

test('a trial that shows nothing for twenty minutes is left running and another game is tried',async t => {
  const f = setup(t)
  f.add(6)
  await f.ticks(4)
  for (const n of [1,2,3,4]) f.end(n,stopped('Claude 回合未完成 usage limit reached'))
  await f.tick()
  await f.tick(15*minute)
  assert.equal(f.trial(),1)
  await f.ticks(3,6*minute)
  assert.equal(f.trial(),1)
  await f.ticks(20,6*minute)
  assert.deepEqual(f.states(),['making','making','making','retry','making','waiting'],'最多三款同时试，不打断也不重开')
  assert.deepEqual(f.did('resume').map(c => c[1]),[1,2,3].map(n => f.item(n).gameId))
  f.session(2)
  await f.tick(3*minute)
  assert.equal(f.runner.memory.waits,undefined)
})

test('covers stopped by their own account try one at a time and leave making alone, and a cut one does not use up its tries',async t => {
  const f = setup(t), cover = f.act.cover
  f.add(8)
  await f.ticks(8)
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  let problem = 'stream disconnected before completion: error sending request for url'
  f.act.cover = () => ({code:1,problem})
  f.end(1,signed)
  await f.ticks(2)
  assert.deepEqual([f.item(1).cover,f.runner.memory.cover],[{tries:0,cuts:1},undefined])
  for (const n of [2,3,4]) f.end(n,signed)
  await f.ticks(2)
  assert.equal(f.runner.memory.cover?.kind,'network')
  assert.equal(f.runner.memory.waits,undefined,'制作不受影响')
  const count = () => f.did('cover').length
  for (let n=0; n<12; n++) { const before = count(); await f.tick(5*minute); assert.equal(count(),before+1,'一次一张') }
  assert.ok(new Set(f.did('cover').slice(-4).map(c => c[1])).size===4,'换着试')
  // 登录失效的等人。
  problem = 'unexpected status 401 Unauthorized'
  await f.tick(5*minute)
  const before = count()
  await f.ticks(5,60*minute)
  assert.deepEqual([count(),f.runner.memory.cover?.kind,f.store.list().filter(i => i.state==='signed').length],[before,'auth',4])
  assert.match(f.told.at(-1)!,/封面.*登录或授权失效，请重新登录后运行 queue run/)
  f.act.cover = cover
  f.store.request({op:'probe'})
  await f.ticks(4)
  assert.deepEqual([f.runner.memory.cover,f.states().slice(0,4)],[undefined,['live','live','live','live']])
})

test('notices that come close together are shown as one',async t => {
  const f = setup(t)
  f.add(6)
  await f.ticks(6)
  for (const n of [1,2,3]) f.end(n,stopped('Claude 回合未完成 Slot '+n+' requires /login'))
  await f.tick()
  assert.equal(f.told.length,1)
  // 弹过之后五分钟内的攒着，队列重启也不丢。
  f.restart()
  await f.tick(2*minute)
  assert.equal(f.told.length,1)
  await f.tick(4*minute)
  assert.equal(f.told.length,2)
  assert.match(f.told[1],/登录或授权失效，制作已暂停/)
  await f.ticks(3,10*minute)
  assert.equal(f.told.length,2)
})

test('reset times and causes are read from the messages the session tool really gives',() => {
  const at = Date.parse('2026-12-28T01:17:54Z'), read = (text:string) => { const r = resetAt(text,at); return r && new Date(r).toISOString().slice(0,16) }
  assert.deepEqual([
    usage+'December 28 at 03:39 UTC. To continue, ask your admin','You\'ve hit your limit · resets 3pm (Asia/Shanghai)','weekly limit · resets Jan 2 at 9:30am (America/New_York)',
    'Claude AI usage limit reached|1798430000','try again in 2 hours 15 minutes.','retry after 120 seconds','resets at 2026-12-28T07:00:00Z','resets 9am (Asia/Shanghai)','resets 7am (Asia/Shanghai)',
    'Slot 12 limited (December 28 at 03:39 UTC)','Slot 12 limited (resets December 28 at 03:39 UTC)',
    'Slot reached quota wrap threshold','resets Jan 3','resets 5pm (Mars/Base)','usage limit reached'].map(read),
  ['2026-12-28T03:39','2026-12-28T07:00','2027-01-02T14:30','2026-12-28T03:53','2026-12-28T03:32','2026-12-28T01:19','2026-12-28T07:00','2026-12-28T01:00','2026-12-28T23:00',
    '2026-12-28T03:39','2026-12-28T03:39',
    undefined,undefined,undefined,undefined])
  const cause = (text:string) => troubleOf('Claude 回合未完成 '+text)
  assert.deepEqual(['Slot 9 requires /login','OAuth token [已隐藏] expired. Please run /login','API Error: 403 forbidden','API Error: Repeated 529 Overloaded errors','API Error: 500 Internal server error','API Error: 429 rate_limit_error','Slot 12 limited (December 28 at 03:39 UTC)',
    'Terminal did not reach ready state','Timed out after 9000s','Terminal closed unexpectedly'].map(cause),['auth','auth','auth','overload','overload','limit','limit','network',undefined,undefined])
  // 验收报错里的本机服务问题仍是作品自己的。
  for (const text of ['内购自测未通过，HTTP 500','首个核心操作回放未通过 401 Unauthorized','官方房间检查 connect ECONNREFUSED']) assert.equal(troubleOf(text),undefined,text)
})

test('stopped making is forgotten once no game is left to try',async t => {
  const f = setup(t)
  f.add(2)
  await f.ticks(2)
  f.end(1,signed)
  f.end(2,stopped('Claude 回合未完成 usage limit reached'))
  f.act.publish = args => { f.status.set(args[1],live); return {code:0} }
  await f.ticks(4)
  assert.deepEqual([!!f.runner.memory.waits,f.item(1).state],[true,'live'],'发布不等它')
  f.store.request({op:'drop',item:'0002'})
  await f.ticks(4,16*minute)
  assert.deepEqual([f.runner.memory.waits,f.runner.memory.ramp.level],[undefined,10])
})

test('a batch opens with ten games, paces fresh starts to 2m below ten when idle and 4m otherwise without delaying resumes, and a timeout only lowers while busy',async t => {
  const f = setup(t,{max:20},{pacing:true})
  // 旧版队列减到 3 款后留下的记录，还在二十分钟不加款的时间里。更新后重新从 10 款起步，历史保留。
  const history = [{at:'2026-12-26T03:03:57.675Z',from:5,to:3,why:'负载 27.6，超过 18'}]
  const old = {level:3,since:f.now-minute,full:f.now,first:[100],recent:[],loweredAt:f.now-minute,holdUntil:f.now+19*minute,history}
  writeJSON(join(f.store.dir,'state.json'),{ramp:old,fails:{make:1,publish:0}})
  f.restart()
  const {ramp,fails} = f.runner.memory
  assert.deepEqual([ramp.level,ramp.holdUntil,fails.make],[10,undefined,1])
  assert.deepEqual(ramp.history.map(h => h.why),[history[0].why,'起步款数改为 10'])
  f.add(26)
  const making = () => f.states().filter(s => s==='making').length
  // 首款立即开工；电脑空闲且不到 10 款时，每 2 分钟最多新开 1 款。
  await f.tick()
  assert.equal(making(),1)
  await f.ticks(4)
  assert.equal(making(),1,'2 分钟内不再新开第 2 款')
  assert.match(f.runner.memory.hold!,/^错峰发车，.* 后再开新款$/)
  await f.tick(minute)
  assert.equal(making(),2,'满 2 分钟放行第 2 款')
  // 电脑较忙（负载达到加款线）时，不到 10 款也按 4 分钟错峰。
  f.machine.lately = 12
  await f.tick(2*minute)
  assert.equal(making(),2,'忙时 2 分钟不放行')
  await f.tick(2*minute)
  assert.equal(making(),3,'忙时满 4 分钟放行第 3 款')
  f.machine.lately = 1
  for (let n=3; n<10; n++) await f.tick(2*minute)
  assert.equal(making(),10,'空闲时每 2 分钟开一款，顺利补满 10 款')
  await f.ticks(12)
  assert.equal(making(),10)
  assert.match(f.runner.memory.hold!,/^同时 10 款，\d\d:\d\d 后再看能不能加$/)
  // 跑满 3 分钟后上限升到 13，但距第 10 款刚过 3 分多钟，仍按 4 分钟错峰等待。
  await f.tick()
  assert.deepEqual([f.runner.memory.ramp.level,making()],[13,10])
  assert.match(f.runner.memory.hold!,/^错峰发车，.* 后再开新款$/)
  // 再等 45 秒满 4 分钟，放行第 11 款；4 分钟内不再新开第 12 款。
  await f.ticks(3)
  assert.equal(making(),11,'过 4 分钟后放行第 11 款')
  await f.ticks(2)
  assert.equal(making(),11,'4 分钟内不再新开')
  // 中断一款后，在 4 分钟错峰期内：第 12 款到 4 分钟点发出，紧接着 1 分钟后老作品续办不受 4 分钟限制立即发出。
  f.end(1,{status:'integrating',resume:'resume',problem:'中断'})
  await f.tick()
  assert.equal(f.item(1).state,'retry')
  // 队列重启后仍保留错峰间隔，不会立刻连发。
  f.restart()
  await f.tick(30000)
  assert.equal(making(),10)
  await f.tick(3*minute)
  assert.equal(making(),11,'满 4 分钟新开第 12 款')
  await f.tick(2*minute)
  assert.deepEqual([f.item(1).state,making()],['making',12],'续办不受 4 分钟新开间隔限制，立即发出')
  await f.tick(2*minute)
  assert.equal(making(),13,'再满 4 分钟新开第 13 款')
  // 刚忙起来，5 分钟平均还没显出来，也停在这里。
  f.machine.lately = 13
  await f.ticks(3,10*minute)
  assert.equal(making(),13)
  assert.match(f.runner.memory.hold!,/负载 13\.0，低于 12 才加款/)
  f.machine.lately = 5
  await f.ticks(3,4*minute)
  assert.equal(making(),16)
  // 第 3 款验收超时重试，制作还在继续。负载低于加款线时只记录。
  const late = () => appendFileSync(join(f.dir(f.item(3).gameId!),'runs.jsonl'),JSON.stringify({action:'check-retry',at:new Date(f.now).toISOString()})+'\n')
  late()
  await f.tick(31000)
  assert.deepEqual([f.item(3).late,f.runner.memory.ramp.level,f.runner.memory.ramp.holdUntil],[1,16,undefined])
  assert.match(f.log.at(-1)!,/条目 0003 .* 出现超时，负载 5\.0，低于 12，不减同时款数/)
  // 忙的时候再超时才减。
  f.machine.lately = 12
  late()
  await f.tick(31000)
  assert.deepEqual([f.item(3).late,f.runner.memory.ramp.level,making()],[2,14,16])
  assert.match(f.log.at(-1)!,/16 → 14：条目 0003 .* 出现超时/)
  await f.ticks(3,31000)
  assert.equal(f.runner.memory.ramp.level,14,'同一次超时只算一回')
  f.machine.lately = 5
  // 队列重启沿用已经跑出来的款数，全部做完后下一批重新从 10 款起步。
  f.restart()
  assert.equal(f.runner.memory.ramp.level,14)
  for (let left=26; left>0;) {
    f.states().forEach((state,i) => { if (state==='making') { f.end(i+1,{...signed,localOnly:true}); left-- } })
    await f.ticks(12,4*minute)
  }
  assert.deepEqual([new Set(f.states()),f.runner.memory.ramp.level,f.runner.memory.ramp.holdUntil,f.runner.memory.lastFreshAt],[new Set(['done']),10,undefined,undefined])
  assert.match(f.log.at(-1)!,/14 → 10：新一批重新起步/)
})

test('turn lengths, timeouts and the peak use of each game are kept, and memory is reserved by what running games use now',async t => {
  const f = setup(t)
  f.add(8)
  let peak = 1000
  f.deps.usage = running => new Map(running.map(r => [r.id,{memoryMB:peak,cores:2}]))
  await f.ticks(4)
  peak = 2500
  await f.tick(31000)
  peak = 900
  await f.tick(31000)
  assert.deepEqual(f.item(1).usage,{memoryMB:2500,cores:2})
  const row = (action:string, at:number, extra={}) => JSON.stringify({action,at:new Date(at*minute).toISOString(),...extra})
  for (const n of [1,2,3]) {
    writeFileSync(join(f.dir(f.item(n).gameId!),'runs.jsonl'),[row('started',0),row('session',1),row('create',41),row('session',42),
      row('integrate',102),row('checking',102),row('accepted',103)].join('\n')+'\n')
    f.end(n,{...signed,localOnly:true})
  }
  await f.ticks(2)
  assert.deepEqual([f.item(1).turns,f.item(1).late],[{create:40,integrate:60},0])
  assert.deepEqual(f.runner.memory.ramp.first,[100,100,100])
  // 在途的平均每款 5.2 GB，按它留。之后降下来就按 3 GB 留，不受出现过的峰值影响。
  f.add(2)
  f.machine.freeGB = 37
  peak = 5000
  await f.tick(31000)
  assert.match(f.runner.memory.hold!,/按 5\.2 GB/)
  assert.equal(f.item(9).state,'waiting')
  peak = 2900
  await f.tick(31000)
  assert.equal(f.item(9).state,'making')
  assert.equal(f.item(8).usage?.memoryMB,5000)
  const slow = join(f.library,'slow')
  mkdirSync(slow)
  writeFileSync(join(slow,'runs.jsonl'),[row('session',1),row('create',9),row('session',10),row('blocked',20,{problem:'Claude 回合未完成 执行超时，进度已保留'}),
    row('resumed',21),row('session',21),row('integrate',30),row('check-retry',31)].join('\n')+'\n{"half')
  assert.deepEqual(timings(slow),{turns:{create:8,integrate:9},late:2,pace:undefined})
})

test('单槽启动超时或断连只隔离该槽位不拖垮全队，超 30 分钟自动换新会话；跨多槽断连才全局停产',async t => {
  const f = setup(t,{max:6})
  f.add(6)
  await f.ticks(4)
  const ids = [1,2,3,4].map(n => f.item(n).gameId!)
  f.deps.slot = id => id===ids[0] || id===ids[1] ? '16' : id===ids[2] ? '8' : '3'
  for (const id of ids) {
    const d = f.dir(id)
    logState(d,{...readGame(d),threadId:id},'session')
  }
  // 同一槽位（16 号）两款连续报 Terminal did not reach ready state：只隔离 16 号，不触发全局断网停产，其余槽位照常开新作。
  f.end(1,stopped(offline))
  await f.tick()
  f.end(2,stopped(offline))
  await f.tick()
  assert.equal(f.runner.memory.waits,undefined,'单槽异常绝不触发全局断网')
  assert.equal(f.runner.memory.slots?.['16']?.kind,'network')
  assert.equal(f.item(5).state,'making','其他健康槽位照常派发新作')
  // 30 分钟内仅每 5 分钟在 16 号试跑一款，不换新会话。
  await f.tick(5*minute)
  assert.deepEqual(f.did('resume'),[['resume',ids[0],'--detach']])
  f.end(1,stopped(offline))
  await f.tick()
  assert.equal(f.runner.memory.waits,undefined)
  // 累计满 30 分钟仍未恢复，16 号全部在途续办自动切为 --fresh-session 换健康槽位续办。
  await f.tick(25*minute)
  await f.ticks(2)
  assert.deepEqual(f.did('resume').slice(-2),[['resume',ids[0],'--fresh-session','--detach'],['resume',ids[1],'--fresh-session','--detach']])
  assert.equal(f.runner.memory.slots,undefined)

  // 若跨 ≥2 个不同槽位（8 号和 3 号）在 10 分钟内先后断连，则正常触发全局断网保护。
  f.end(3,stopped(reset))
  await f.tick()
  assert.equal(f.runner.memory.waits,undefined,'仅一个槽位时不全局停产')
  f.end(4,stopped(reset))
  await f.tick()
  assert.deepEqual(Object.keys(f.runner.memory.waits!),['network'],'跨两槽断连才触发全局断网')
})

test('单槽 6 会话上限与等待通道中断不扣重跑次数也不标失败，2 分钟后自动重排',async t => {
  const f = setup(t,{max:4})
  f.add(4)
  await f.ticks(3)
  const ids = [1,2,3].map(n => f.item(n).gameId!)
  f.deps.slot = id => id===ids[0] ? '11' : id===ids[1] ? '8' : '7'
  for (const id of ids) {
    const d = f.dir(id)
    logState(d,{...readGame(d),threadId:id},'session')
  }
  f.end(1,stopped('Claude 回合未完成 账号 11 已有 6 个会话正在启动或运行，请先关闭一个会话。'))
  f.end(2,stopped('Claude 回合未完成 Slot 8 already has 6 active sessions (per-slot hard cap is 6).'))
  f.end(3,stopped('Claude 回合未完成 Waiter interrupted; Claude session is still alive on hub (use result/status/stop)'))
  await f.tick()
  assert.deepEqual([f.item(1).state,f.item(2).state,f.item(3).state],['retry','retry','retry'])
  assert.deepEqual([f.item(1).retries,f.item(2).retries,f.item(3).retries],[0,0,0])
  assert.equal(f.runner.memory.waits,undefined)
  assert.equal(f.runner.memory.fails.make,0)
  // 2 分钟内不重派，满 2 分钟自动续办。
  await f.tick(minute)
  assert.equal(f.did('resume').length,0)
  await f.ticks(3,minute)
  assert.equal(f.did('resume').length,3)
  assert.deepEqual([f.item(1).state,f.item(2).state,f.item(3).state],['making','making','making'])
})

test('已测到的低占用在途作品不再叠加 3 GB 虚拟预留，空闲内存充足时可继续加款到 35+',async t => {
  const f = setup(t,{max:40,memory:12})
  f.add(38)
  f.runner.memory.ramp.level = 36
  f.machine.freeGB = 57
  // 模拟 34 款已测到实占 600 MB 的在途作品：旧算法会凭空锁死 34*(3-0.6)=81.6 GB，新算法只为未采样项预留，应顺利继续派发。
  f.deps.usage = jobs => new Map(jobs.map(j => [j.id,{memoryMB:600,cores:0.5}]))
  await f.ticks(36,4*minute)
  assert.equal(f.states().filter(s => s==='making').length,36)
  assert.ok(!f.runner.memory.hold?.includes('可用内存'))
})

const posix = {skip:process.platform==='win32' && '替身会话需要 POSIX'}
test('the real commands: a queue stopped midway leaves its games running and picks them up again',posix,async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'v4-queue-cli-')))
  const games = join(home,'games'), materials = join(home,'materials'), room = join(home,'check-room.mjs')
  mkdirSync(games)
  writeFileSync(room,"console.log('TWO-PLAYER CHECK PASSED')")
  for (const n of [1,2]) putMaterial(materials,link(n))
  // 首轮停在闸门前。接入交回空白底座，缺少交付文件，返修一次后以失败结束。
  fakeHub(home,`
fs.appendFileSync(home+'/calls',args[0]+' '+cwd+'\\n')
const id=session??crypto.randomUUID()
started(id)
look(3)
;(function hold() {
  if (!fs.existsSync(home+'/go')) return setTimeout(hold,40)
  if (!fs.existsSync('loopit')) fs.writeFileSync('index.html','<p>game</p>')
  finished(id,'done')
})()
`)
  const env = {HOME:home,PATH:home,TMPDIR:home,CONTENT_RSI_V4_GAMES_DIR:games,CONTENT_RSI_V4_ROOM_CHECK:room,
    CONTENT_RSI_V4_MATERIALS_DIR:materials,CONTENT_RSI_V4_QUEUE_TICK_MS:'150',CONTENT_RSI_V4_FAST_FRESH_GAP_MS:'0'}
  const node = (args:string[]) => ['--experimental-strip-types',join(repo,'system/cli.ts'),...args]
  const cli = (exit:number, ...args:string[]) => {
    const r = spawnSync(process.execPath,node(args),{cwd:home,env,encoding:'utf8',timeout:40000})
    assert.equal(r.status,exit,r.stderr+r.stdout)
    return exit ? r.stderr : JSON.parse(r.stdout)
  }
  const pids = new Set<number>()
  const making = () => readdirSync(games).filter(id => id.startsWith('game_')).flatMap(id => writer(join(games,id)) || [])
  t.after(() => {
    writeFileSync(join(home,'go'),'')
    for (const pid of [...pids,...making()]) if (pid>1) try { process.kill(pid,'SIGKILL') } catch { /* 已退出 */ }
    rmSync(home,{recursive:true,force:true})
  })
  const until = async (what:string, done:() => boolean) => {
    for (let i=0; i<400; i++) { if (done()) return; await sleep(50) }
    assert.fail(what+' '+readFileSync(join(games,'.queue/queue.log'),'utf8'))
  }
  assert.match(cli(1,'queue','add','http://127.0.0.1/x','没有链接'),/没有可用的输入。http:\/\/127\.0\.0\.1\/x：.*没有链接：没有找到链接/)
  assert.ok(!existsSync(join(games,'.queue')))
  // 清单里用不了的单独列出，其余照常加入。
  writeFileSync(join(home,'list.txt'),'# 今天的\n看看这个 '+link(1)+' 复制打开\n\nhttp://127.0.0.1/x\n'+link(2)+'\n')
  // 素材编号等同于它的链接。
  const added = cli(0,'queue','add',idOf(link(2)),'--file','list.txt','--local-only')
  assert.deepEqual([added.added,added.skipped,added.running],[2,[link(2)],false])
  assert.deepEqual(added.rejected.map((r:{input:string}) => r.input),['http://127.0.0.1/x'])
  assert.equal(added.next,'npm run -s v4 -- queue run --detach')
  // 默认开启内购，选择随条目保存。
  const options = (id:string) => readJSON<{options:object}>(join(games,'.queue/items',id+'.json')).options
  assert.deepEqual(options('0001'),{localOnly:true,iap:true})
  assert.equal(cli(0,'queue','status').config.max,40)
  for (const bad of [['--max','41'],['--max','0'],['--now'],['--daily','-1'],['--publish','0'],['--publish','21'],['--load','x'],['extra']]) cli(1,'queue','run',...bad)

  const started = cli(0,'queue','run','--detach','--memory','4','--load','1000','--max','2')
  pids.add(started.pid)
  await until('两款应开始制作',() => cli(0,'queue','status').counts.making===2 && making().length===2)
  const busy = making()
  busy.forEach(pid => pids.add(pid))
  // 再执行一次只更新设置，不会起第二个队列。
  assert.deepEqual([started.config.publish,started.config.draw,started.config.daily],[5,6,null])
  assert.equal(cli(0,'queue','status').publishing.level,5)
  const again = cli(0,'queue','run','--daily','5','--publish','20')
  assert.deepEqual([again.pid,again.config.daily,again.config.publish,again.config.max],[started.pid,5,20,2])
  const updated = cli(0,'queue','run','--daily','none','--max','40','--now')
  assert.deepEqual([updated.pid,updated.config.daily,updated.config.max],[started.pid,null,40])
  await until('运行中的队列应直接升到 40',() => cli(0,'queue','status').level===40)
  assert.equal(cli(0,'queue','status').publishing.level,20,'已保存的发布并发优先于默认值')
  process.kill(started.pid,'SIGTERM')
  await until('队列应退出',() => !cli(0,'queue','status').running)
  for (const pid of busy) process.kill(pid,0)
  assert.equal(cli(0,'queue','status').next,'npm run -s v4 -- queue run --detach')
  assert.deepEqual(cli(0,'queue','status').making.map((m:{pid:number}) => m.pid).sort(),busy.toSorted())

  // 前台运行，用 Ctrl+C 停止。
  const front = spawn(process.execPath,node(['queue','run']),{cwd:home,env,stdio:'ignore'})
  pids.add(front.pid!)
  await until('队列应重新运行',() => cli(0,'queue','status').pid===front.pid)
  writeFileSync(join(home,'go'),'')
  await until('两款都应结束',() => cli(0,'queue','status').counts.failed===2)
  const status = cli(0,'queue','status')
  assert.equal(status.config.max,40)
  assert.equal(status.fill,undefined,'做空后下一批照常起步')
  assert.equal(status.attention.length,2)
  assert.match(status.attention[0].next,/queue retry 0001$/)
  assert.deepEqual(status.attention.map((a:{input:string}) => a.input).sort(),[link(1),link(2)])
  const ended = once(front,'exit')
  front.kill('SIGINT')
  await ended
  const ids = readdirSync(games).filter(id => id.startsWith('game_'))
  assert.equal(ids.length,2,'没有重做')
  assert.deepEqual(ids.map(id => readGame(join(games,id)).material?.url).sort(),[link(1),link(2)],'做的是备好的素材')
  assert.deepEqual(ids.map(id => readGame(join(games,id)).queue).sort(),['0001','0002'])
  assert.equal(readFileSync(join(home,'calls'),'utf8').split('\n').filter(line => line.startsWith('run ')).length,2)
  assert.ok(ids.every(id => readGame(join(games,id)).localOnly && readGame(join(games,id)).iap))
  assert.deepEqual(readdirSync(join(home,'.v4-drafts')),[])
  // 队列没在运行时，移出和暂停当场生效。
  assert.deepEqual(cli(0,'queue','add',link(3),'--no-iap').items,['0003'])
  assert.deepEqual(options('0003'),{})
  cli(0,'queue','drop','0001','0003')
  assert.match(cli(1,'queue','drop','0009'),/没有条目 0009/)
  const last = cli(0,'queue','pause')
  assert.deepEqual([last.counts,last.paused.kind,last.running],[{dropped:2,failed:1},'user',false])
  assert.equal(readJSON<{state:string}>(join(games,'.queue/items/0001.json')).state,'dropped')
})
