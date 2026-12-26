import { strict as assert } from 'node:assert'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { repo } from '../workshop/files.ts'
import { progress, writer } from '../workshop/progress.ts'
import { fakeWriters } from './fake-hub.ts'
import { fakeReview } from './fake-review.ts'

// make/resume --detach 和 wait。会话是替身：每个回合停在闸门前，测试放行后才结束，
// 以此模拟长时间的制作。盲玩需要 pnpm，沙盒里没有，开启盲玩的作品续作会在那里按本机环境问题停下。
const id='game_1217_0001'
const url='https://example.org/review'
const cliFile=join(repo,'system/cli.ts')

function sandbox(t:TestContext) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'v4-detach-')))
  const games=join(home,'games'), game=join(games,id), room=join(home,'check-room.mjs')
  mkdirSync(games)
  writeFileSync(room,"console.log('TWO-PLAYER CHECK PASSED')")
  const profile=join(home,'review-profile')
  const review=fakeReview(profile,join(home,'probe.json'))
  const env:Record<string,string>={HOME:home,PATH:home,TMPDIR:home,CONTENT_RSI_V4_GAMES_DIR:games,CONTENT_RSI_V4_ROOM_CHECK:room,
    CONTENT_RSI_V4_REVIEW_PROFILE:profile}
  fakeWriters(home,`
fs.appendFileSync(home+'/calls',(codex?(session?'resume':'exec'):args[0])+'\\n')
const turn = fs.readFileSync(home+'/calls','utf8').trim().split('\\n').length
const id=codex?'22222222-2222-2222-2222-222222222222':'11111111-2222-3333-4444-555555555555'
started(id)
look(6)
const gate = home+'/go-'+turn
;(function hold() {
  if (!fs.existsSync(gate)) return setTimeout(hold,40)
  if (fs.readFileSync(gate,'utf8')==='drop') process.exit(3)
  if (!fs.existsSync('loopit')) fs.writeFileSync('index.html','<p>game</p>')
  finished(id,'done')
})()
`)
  const pids:number[]=[]
  t.after(()=>{
    for (const pid of pids) try { process.kill(pid,'SIGKILL') } catch { /* 已退出 */ }
    review.stop()
    rmSync(home,{recursive:true,force:true})
  })
  const node=(args:string[])=>['--experimental-strip-types',cliFile,...args]
  function cli(exit:number, ...args:string[]) {
    const result=spawnSync(process.execPath,node(args),{cwd:home,encoding:'utf8',timeout:30000,env})
    assert.ifError(result.error)
    assert.equal(result.status,exit,result.stderr+' '+result.stdout)
    return result
  }
  const json=(exit:number, ...args:string[])=>JSON.parse(cli(exit,...args).stdout)
  // 一次不设超时的等待。返回前没有任何输出。
  function waiting(after:number) {
    const child=spawn(process.execPath,node(['wait',id,'--after',String(after)]),{cwd:home,env,stdio:['ignore','pipe','pipe']})
    let out=''
    child.stdout.on('data',chunk=>{out+=chunk})
    child.stderr.on('data',chunk=>{out+=chunk})
    const done=once(child,'exit').then(([code])=>{
      assert.equal(code,0,out)
      assert.equal(out.trim().split('\n').length,1,'等待只输出一行')
      return JSON.parse(out)
    })
    return {silent:()=>out==='' && child.exitCode===null,done}
  }
  const release=(turn:number,how='done')=>writeFileSync(join(home,'go-'+turn),how)
  const gone=async (pid:number)=>{
    for (let i=0;i<200;i++) { try { process.kill(pid,0) } catch { return } await sleep(25) }
    assert.fail('后台进程没有退出')
  }
  return {home,games,game,env,cli,json,waiting,release,gone,track:(pid:number)=>{pids.push(pid);return pid}}
}

test('make --detach hands the production to a background process that outlives its caller, and wait returns each milestone once', {skip:process.platform==='win32'}, async t=>{
  const {home,game,env,cli,json,waiting,release,gone,track}=sandbox(t)
  // The caller is its own process group, like a tool call that is cleaned up when it returns.
  const caller=spawn(process.execPath,['--experimental-strip-types',cliFile,'make',url,'--local-only','--blind','--id',id,'--detach'],
    {cwd:home,env,detached:true,stdio:['ignore','pipe','pipe']})
  let printed=''
  caller.stdout.on('data',chunk=>{printed+=chunk})
  const started=Date.now()
  const [code]=await once(caller,'exit')
  assert.equal(code,0)
  assert.ok(Date.now()-started<15000,'--detach 应立即返回')
  const first=JSON.parse(printed)
  const pid=track(first.pid)
  assert.deepEqual({...first,pid:0,seq:0},{gameId:id,detached:true,running:true,pid:0,seq:0,log:join(game,'detached.log'),
    wait:'npm run -s v4 -- wait '+id+' --after '+first.seq})
  // Ending the caller's whole group does not reach the worker: it leads a session of its own.
  assert.throws(()=>process.kill(-caller.pid!,'SIGKILL'),/ESRCH/)
  assert.equal(execFileSync('ps',['-o','pgid=','-p',String(pid)],{encoding:'utf8'}).trim(),String(pid))
  assert.equal(writer(game),pid)
  assert.equal(json(0,'status',id).status,'creating')
  assert.match(cli(1,'resume',id,'--detach').stderr,/原操作仍在运行，进程号 /)

  // A bounded wait with nothing new returns empty-handed and changes nothing.
  // The worker is parked in round one once the session is on record.
  const file=join(game,'game.json')
  for (let i=0;i<400 && !JSON.parse(readFileSync(file,'utf8')).threadId;i++) await sleep(25)
  const before=readFileSync(file)
  assert.ok(JSON.parse(before.toString()).threadId)
  const idle=json(0,'wait',id,'--after',String(first.seq),'--timeout','0.02')
  assert.deepEqual(idle,{gameId:id,seq:idle.seq,milestones:[],running:true})
  assert.deepEqual(readFileSync(file),before)
  assert.equal(writer(game),pid)

  // An unbounded wait stays silent until the next milestone, however long the turn takes.
  const sealed=waiting(idle.seq)
  await sleep(2500)
  assert.ok(sealed.silent(),'没有新节点时不应输出或退出')
  release(1)
  const one=await sealed.done
  assert.equal(one.running,true)
  assert.deepEqual(one.milestones.map((m:{action:string})=>m.action),['prototype'])
  assert.equal(one.milestones[0].text,'首轮完成，原型已封存')
  assert.equal(one.result,undefined)
  assert.ok(one.seq>=one.milestones[0].seq && one.milestones[0].seq>idle.seq)

  // The cursor skips what was already reported. The end of the operation carries the status result.
  const failed=waiting(one.seq)
  await sleep(1200)
  assert.ok(failed.silent())
  release(2,'drop')
  const two=await failed.done
  assert.equal(two.running,false)
  assert.deepEqual(two.milestones.map((m:{action:string})=>m.action),['blocked'])
  assert.match(two.milestones[0].problem,/Codex 接入回合未完成 .*退出 3/)
  assert.equal(two.result.status,'blocked')
  assert.equal(two.result.resume,'npm run -s v4 -- resume '+id)
  await gone(pid)
  assert.equal(writer(game),undefined)
  assert.match(readFileSync(first.log,'utf8'),new RegExp('后台制作 '+id+'，进程 '+pid))
  assert.equal(JSON.parse(readFileSync(first.log,'utf8').trim().split('\n').at(-1)!).status,'blocked')

  // Nothing is running: wait answers at once, from the start or from the cursor.
  assert.deepEqual(json(0,'wait',id,'--after',String(two.seq)).milestones,[])
  assert.deepEqual(json(0,'wait',id).milestones.map((m:{action:string})=>m.action),['prototype','blocked'])
  assert.match(cli(1,'wait',id,'--after','999').stderr,/序号 999 超出本作记录/)
  for (const bad of [['--after','-1'],['--after','x'],['--timeout','0'],['--timeout','x'],['--publish'],['extra']])
    cli(1,'wait',id,...bad)
  cli(1,'wait','..')

  // resume --detach continues in the background the same way and appends to the same numbering.
  // It needs no option of its own: the blind play chosen at make still comes after the integration.
  const again=json(0,'resume',id,'--detach')
  assert.equal(again.running,true)
  assert.equal(again.seq,two.seq)
  assert.notEqual(track(again.pid),pid)
  const actions:string[]=[]
  let cursor=two.seq, last
  release(3)
  do {
    last=await waiting(cursor).done
    actions.push(...last.milestones.map((m:{action:string})=>m.action))
    cursor=last.seq
  } while (last.running)
  assert.deepEqual(actions,['integrate','blocked'])
  assert.match(last.result.problem,/盲玩所需的本机环境异常/)
  assert.deepEqual(readFileSync(join(home,'calls'),'utf8').trim().split('\n'),['run','exec','resume'])
  await gone(again.pid)
  assert.equal(progress(game).seq,cursor)
})

// 默认和 --no-blind 建档的作品，后台制作和后台续作都从接入直接进入验收。替身成品缺少交付文件，返修一次后停下。
for (const choice of [[],['--no-blind']]) {
  test('a background production made with '+(choice[0] ?? 'no blind option')+' is never played blind, also after a background resume', {skip:process.platform==='win32'}, async t=>{
    const {home,game,json,waiting,release,gone,track}=sandbox(t)
    release(1)
    release(2,'drop')
    const first=json(0,'make',url,'--local-only',...choice,'--id',id,'--detach')
    track(first.pid)
    const follow=async (cursor:number)=>{
      const actions:string[]=[]
      for (;;) {
        const seen=await waiting(cursor).done
        actions.push(...seen.milestones.map((m:{action:string})=>m.action))
        cursor=seen.seq
        if (!seen.running) return {actions,seen}
      }
    }
    const dropped=await follow(first.seq)
    assert.deepEqual(dropped.actions,['prototype','blocked'])
    assert.ok(!('blind' in JSON.parse(readFileSync(join(game,'method.json'),'utf8'))))
    await gone(first.pid)
    release(3)
    release(4)
    const again=json(0,'resume',id,'--detach')
    track(again.pid)
    const {actions,seen}=await follow(again.seq)
    assert.deepEqual(actions,['integrate','repair-started','repair','failed'])
    assert.equal(seen.result.blind,undefined)
    assert.doesNotMatch(readFileSync(join(game,'runs.jsonl'),'utf8'),/"action":"blind/)
    assert.deepEqual(readFileSync(join(home,'calls'),'utf8').trim().split('\n'),['run','exec','resume','resume'])
    await gone(again.pid)
  })
}

test('a detached production stops on SIGTERM as an interruption, and a quick refusal is reported by --detach itself', {skip:process.platform==='win32'}, async t=>{
  const {home,game,env,json,waiting,gone,track}=sandbox(t)
  const started=json(0,'make',url,'--local-only','--id',id,'--detach')
  const pid=track(started.pid)
  const stopped=waiting(started.seq)
  await sleep(600)
  process.kill(pid,'SIGTERM')
  const end=await stopped.done
  assert.equal(end.running,false)
  assert.deepEqual(end.milestones.map((m:{action:string})=>m.action),['interrupted'])
  assert.equal(end.result.status,'interrupted')
  assert.equal(end.result.resume,'npm run -s v4 -- resume '+id)
  await gone(pid)
  assert.ok(!existsSync(join(game,'.writer')))
  assert.deepEqual({...end.background,pid:0,startedAt:'',endedAt:''},
    {kind:'make',pid:0,startedAt:'',endedAt:'',exitCode:130,status:'interrupted',problem:end.result.problem})
  // The room check tool is gone, so the background resume refuses before any ledger row. Whether --detach
  // still sees it leave depends on timing; wait always has the reason from the background record.
  rmSync(env.CONTENT_RSI_V4_ROOM_CHECK)
  const refused=JSON.parse(spawnSync(process.execPath,['--experimental-strip-types',cliFile,'resume',id,'--detach'],{cwd:home,encoding:'utf8',env}).stdout)
  track(refused.pid)
  if (!refused.running) assert.match(refused.problem,/check-room\.mjs/)
  const after=await waiting(refused.seq).done
  assert.equal(after.running,false)
  assert.deepEqual(after.milestones,[])
  assert.equal(after.result.status,'interrupted')
  assert.equal(after.background.kind,'resume')
  assert.equal(after.background.exitCode,1)
  assert.match(after.background.problem,/check-room\.mjs/)
  assert.equal(writer(game),undefined)
  // A worker that is killed outright leaves no result. wait says so instead of staying silent.
  writeFileSync(join(game,'detached.json'),JSON.stringify({kind:'resume',pid:2147483646,startedAt:new Date().toISOString()}))
  assert.match(json(0,'wait',id,'--after',String(after.seq)).background.problem,/后台进程异常退出/)
})

test('milestones are numbered by ledger line, skip routine rows and fold a failed check into its repair',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'v4-progress-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  assert.deepEqual(progress(dir),{seq:0,milestones:[]})
  const row=(action:string,extra={})=>JSON.stringify({at:'2026-12-19T00:00:00.000Z',action,elapsedMs:120000,...extra})
  const rows=['started','draft','session','create','prototype','multiplayer-started','session','multiplayer','integrating','session','integrate','blind-started','blind','blind-reply',
    'checking'].map(a=>row(a))
  rows.push(row('failed',{problem:'首个核心操作回放未通过'}),row('repair-started',{problem:'首个核心操作回放未通过'}),row('repair'),row('checking'),
    row('evidence'),row('accepted'))
  // The last line has no newline yet: it is still being written.
  writeFileSync(join(dir,'runs.jsonl'),rows.join('\n')+'\n'+'{"action":"blocked","at"')
  const all=progress(dir)
  assert.equal(all.seq,rows.length)
  assert.deepEqual(all.milestones.map(m=>[m.seq,m.action]),[[5,'prototype'],[8,'multiplayer'],[11,'integrate'],[13,'blind'],[14,'blind-reply'],
    [17,'repair-started'],[18,'repair'],[21,'accepted']])
  assert.deepEqual(all.milestones[5],{seq:17,action:'repair-started',text:'验收未通过，交原会话返修',at:'2026-12-19T00:00:00.000Z',minutes:2,
    problem:'首个核心操作回放未通过'})
  assert.deepEqual(progress(dir,14).milestones.map(m=>m.action),['repair-started','repair','accepted'])
  // Later repairs say which one they are.
  writeFileSync(join(dir,'runs.jsonl'),[...rows.slice(0,16),row('repair-started',{repairs:2,problem:'x'}),row('repair',{repairs:2})].join('\n')+'\n')
  assert.deepEqual(progress(dir,14).milestones.map(m=>m.text),['验收未通过，交原会话返修（第 2 次返修）','返修完成，开始复验（第 2 次返修）'])
  writeFileSync(join(dir,'runs.jsonl'),rows.join('\n')+'\n')
  // Seen alone, the failed check is reported as it stands.
  assert.deepEqual(progress(dir,15).milestones.map(m=>m.action),['repair-started','repair','accepted'])
  writeFileSync(join(dir,'runs.jsonl'),rows.slice(0,16).join('\n')+'\n')
  assert.deepEqual(progress(dir,14).milestones.map(m=>[m.action,m.text]),[['failed','验收未通过，制作停止']])
  assert.deepEqual(progress(dir,16),{seq:16,milestones:[]})
  assert.throws(()=>progress(dir,17),/序号 17 超出本作记录（共 16 条）/)
  assert.throws(()=>progress(dir,-1),/非负整数/)
  assert.equal(writer(dir),undefined)
  writeFileSync(join(dir,'.writer'),JSON.stringify({pid:process.pid,token:'x'}))
  assert.equal(writer(dir),process.pid)
  writeFileSync(join(dir,'.writer'),JSON.stringify({pid:2147483646,token:'x'}))
  assert.equal(writer(dir),undefined)
})
