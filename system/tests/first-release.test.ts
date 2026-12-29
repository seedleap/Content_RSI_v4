// 首发中断后的核对、重传和送审。平台由替身模拟：一个项目同时只有一笔交付，未结束的交付占用项目，
// 平台自己释放后才空闲。全程只用临时目录，不访问真实平台。
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { configureAccounts, recommendationAccounts, stagingAccount } from '../release/accounts.ts'
import { CommandFailure, type Diagnostic } from '../release/diagnostics.ts'
import { latest, publishTarget, type Pace, type Product, type Receipt } from '../release/index.ts'
import { commands, dockPath, type Target } from '../release/loopit.ts'
import { nextStep } from '../release/recovery.ts'
import { digestSource, readJSON, sha, writeJSON } from '../workshop/files.ts'

const posix = {skip:process.platform==='win32' && 'POSIX executable fixtures'}
const running = 'A newer version of this game is still being built or delivered.'
const pending = 'The build of this version is still being prepared.'
const typecheck = 'loopit: Dock backend type-check failed:\n'
const stalled = typecheck+'Command failed: deno check --quiet --no-remote /tmp/x/handler.ts'
const wrongType = typecheck+'\u001b[0m\u001b[1mTS2322 \u001b[0m[ERROR]: Type "string" is not assignable to type "number".'
const buildFailed = 'Tool call /tools/bootstrap failed: build_failed - The project build failed:\nETIMEDOUT\nFix the project, then call the tool again.'
const lost = 'loopit: fetch failed'
// 直传文件时断线，发布命令还没有发出。
const cut = 'Tool call /tools/request failed: tool_unavailable - fetch failed\n'+lost

// 每一步依次取用的行为。before 是请求没到平台，after 是平台已处理但回复丢了。
// ms 是这一步用了多久。swap 让 Creator 换了一笔交付，edit 在失败的同时改掉成品。
type Act = {before?:string, after?:string, ms?:number, swap?:true, edit?:true}
type Step = 'deploy-colyseus'|'deploy-dock'|'publish'

function setup(t:TestContext, target:Target='staging', update=false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'v4-first-release-')))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const gameId = 'first-release', dir = join(root,'games',gameId), current = join(dir,'current')
  mkdirSync(join(current,'backend/src'),{recursive:true})
  mkdirSync(join(dir,'releases'),{recursive:true})
  writeFileSync(join(current,'backend/src/handler.ts'),'export {}')
  writeFileSync(join(current,'README.md'),'Tap to jump.')
  const cover = Buffer.from('cover'), listing = {title:'Jump',description:'Tap to jump.'}
  const run = {runId:'run-1',methodId:'m'.repeat(64),digest:digestSource(current)}
  const pinned = {coverDigest:sha(cover),listingDigest:sha(JSON.stringify(listing))}
  const product:Product = {dir,gameId,...run,cover,listing,...pinned}
  const live = {gameId,...run,...pinned,status:'live',step:'release-status',dock:'bound',releaseId:'old'}
  if (target==='prod') writeJSON(join(dir,'releases/staging.json'),{...live,target:'staging',profile:'staging',projectId:'staging-project',taskId:'staging-task'})
  const projectId = target+'-project'
  // 平台的状态。hold 是还要查询几次，未结束的交付才被平台释放。
  const cloud = {head:null as string|null,active:null as string|null,public:null as string|null,remix:true,made:0,hold:0,refuse:[] as string[],
    odd:undefined as 'different'|'uncommitted'|undefined,linkError:''}
  if (update) {
    cloud.head = cloud.public = 'task-0'
    const old = {...live,target,profile:target,projectId,taskId:'task-0',digest:'0'.repeat(64)}
    writeJSON(join(dir,'releases',target+'.json'),old)
    writeFileSync(join(dir,'releases.jsonl'),JSON.stringify(old)+'\n')
  }
  const plan:Record<Step,Act[]> = {'deploy-colyseus':[],'deploy-dock':[],publish:[]}
  const calls:string[] = [], uploads:string[] = [], log:string[] = []
  const fail = (op:string, stderr:string, ms=5) => { throw new CommandFailure('loopit',op,ms,{code:1,stderr}) }
  const tools = ((_home,_temp,_signal,_binary,_tags) => ({
    async build(cwd:string) { mkdirSync(join(cwd,'dist')); writeFileSync(join(cwd,'dist/index.html'),'ok') },
    async call(cwd:string, op:string, ...args:string[]) {
      calls.push(op)
      const local = join(cwd,'.loopit/local'), binding = join(local,'project.json'), delivery = join(local,'delivery.json')
      const bind = (base_task_id:string|null) => { mkdirSync(local,{recursive:true}); writeJSON(binding,{project_id:projectId,base_task_id}) }
      const read = () => JSON.parse(readFileSync(binding,'utf8'))
      const row = (extra:object) => JSON.stringify({results:[{projectId,...extra}]})
      const seen = () => cloud.public ? row({status:'live',publication:{state:'live',visibility:'public',allow_remix:cloud.public!=='task-0' && cloud.remix,task_id:cloud.public}})
        : row({status:'draft',publication:{state:'draft'}})
      switch (op) {
        case 'link':
          if (cloud.linkError) fail(op,cloud.linkError)
          if (args[0]==='--new') { assert.equal(cloud.made,0,'已有项目，不能新建'); cloud.made++ }
          bind(null)
          return ''
        case 'release-status': return seen()
        case 'pull': {
          if (cloud.active && cloud.hold--<=0) cloud.active = null
          const head = cloud.odd==='different' ? 'someone-else' : cloud.head
          bind(head)
          return [cloud.active && 'A task or a delivery is running for this project. This is the source of the last commit before it.',
            cloud.odd==='uncommitted' && 'The project also has uncommitted work from a failed or cancelled cloud task. It is not part of this source.',
            !head && 'The project has no committed source yet: it starts from the Loopit scaffold (v1).',
            'Pulled 2 files. The next delivery is based on task '+(head ?? '(none)')+'.'].filter(Boolean).join('\n')
        }
        case 'deploy-colyseus': case 'deploy-dock': case 'publish': {
          assert.deepEqual(read(),{project_id:projectId,base_task_id:cloud.head},'只能基于平台当前的提交')
          const act = plan[op].shift() ?? {}
          if (!existsSync(delivery)) {
            assert.equal(op,'deploy-colyseus')
            if (cloud.active) fail(op,'loopit: A task or a delivery is running for this project (PROJECT_BUSY)')
            if (act.before==='no-reply') { writeJSON(delivery,{task_id:'',idempotency_key:'k'}); fail(op,lost) }
            cloud.active = 'task-'+(uploads.length+1)
            uploads.push(readFileSync(join(cwd,'README.md'),'utf8'))
            writeJSON(delivery,{task_id:cloud.active})
          }
          const {task_id} = readJSON<{task_id:string}>(delivery)
          assert.equal(task_id,cloud.active,'始终在同一笔交付里')
          // Creator 在请求发布之前就写好 Dock 绑定。
          if (op==='publish') writeJSON(join(cwd,'dist/dock-binding.json'),{schemaVersion:1,projectId,formal:{functionUrl:'https://example.org/dock'}})
          if (act.swap) writeJSON(delivery,{task_id:'task-other'})
          if (act.edit) writeFileSync(join(current,'README.md'),'Another game.')
          if (act.before) fail(op,act.before,act.ms)
          const deployment = {deployed:true,projectId,taskId:task_id,healthFingerprint:'ok',functionUrl:'https://example.org/dock'}
          if (op!=='publish') {
            if (act.after) fail(op,act.after,act.ms)
            return JSON.stringify(op==='deploy-dock' ? {kind:'game.dock',status:'ready',projectId,deployment} : {kind:'game.colyseus',status:'registered',projectId,deployment})
          }
          cloud.head = task_id
          cloud.active = null
          if (act.after) fail(op,act.after)
          rmSync(delivery)
          bind(task_id)
          return JSON.stringify({kind:'game.publication',status:'published',projectId,task_id})
        }
        case 'release': {
          assert.deepEqual(read(),{project_id:projectId,base_task_id:cloud.head})
          assert.equal(args[args.indexOf('--allow-remix')+1],'true')
          const no = cloud.refuse.shift()
          if (no===lost) fail(op,lost)
          if (no) throw new CommandFailure('loopit',op,5,{code:1,stdout:JSON.stringify({summary:{total:1,live:0,in_review:0,private:0,failed:1,unknown:0},
            results:[{projectId,status:'failed',error:{code:'NOT_PUBLISHABLE',message:no}}]})},'command',projectId)
          cloud.public = cloud.head
          return seen()
        }
        default: throw new Error('不允许的调用 '+op)
      }
    },
  })) as typeof commands
  const quick:Pace = {ready:[1,1,1,1],idle:[1],idleMs:2000,upload:[1,1]}
  const account:Parameters<typeof publishTarget>[2]={home:root,profile:target}
  const send = (pace:Partial<Pace>={}, signal=new AbortController().signal, patch:Partial<Product>={}) =>
    publishTarget({...product,...patch},target,account,undefined,signal,s => log.push(s),0,true,tools,{pace:{...quick,...pace}})
  return {root,dir,cloud,plan,calls,uploads,log,send,projectId,file:join(dir,'releases',target+'.json'),
    account,receipt:() => latest(dir,target)!,
    count:(op:string) => calls.filter(c => c===op).length,
    rows:() => readFileSync(join(dir,'releases.jsonl'),'utf8').trim().split('\n').map(s => JSON.parse(s) as Receipt)}
}

test('正式号 Key 明确被拒，直接删出号池，保留原绑定且不重传', {
  skip:process.platform==='win32'||spawnSync('python3',['--version']).status!==0
},async t=>{
  const f=setup(t,'prod'), home=f.root
  const old={...process.env}
  for(const key of Object.keys(old))if(key.startsWith('CONTENT_RSI_V4_'))delete process.env[key]
  process.env.HOME=home
  t.after(()=>{Object.assign(process.env,old)})
  assert.equal(homedir(),home)
  const profiles=join(home,'.loopit-profiles'), priv=join(home,'.loopit-publisher-private')
  const bin=join(home,'.loopit-ops/toolkits/current/runtime/bin')
  for(const dir of [priv,bin])mkdirSync(dir,{recursive:true,mode:0o700})
  writeFileSync(join(bin,'launch-loopit'),'#!/bin/sh\nexit 73\n',{mode:0o700})
  for(const id of ['a','b','staging']){
    mkdirSync(join(profiles,id),{recursive:true})
    writeJSON(join(profiles,id,'credentials.json'),{mock:true})
  }
  const file=join(priv,'official-accounts.json')
  const a={id:'a',uid:'1',keyId:'11',env:'prod',enabled:true,loopitHome:'a'}
  const b={...a,id:'b',uid:'2',keyId:'12',loopitHome:'b'}
  const pool={allocationMode:'random',splitAccounts:['a'],tieBreakOrder:['a'],accounts:{a},defaultLegacyAccount:'a'}
  writeJSON(file,pool)
  const {prod}=configureAccounts(f.dir)
  Object.assign(f.account,prod)
  const binding=join(f.dir,'releases/official.json'), saved=readFileSync(binding,'utf8')
  // 旧进程的失败不能删除已换 Key 的账号。同期新加入的号也要保留。
  writeJSON(file,{...pool,accounts:{a:{...a,keyId:'13'}}})
  assert.equal(prod.removeRefused!(),false)
  assert.equal(readJSON<typeof pool>(file).accounts.a.keyId,'13')
  writeJSON(file,{...pool,accounts:{a,b},splitAccounts:['a','b'],tieBreakOrder:['b','a']})
  f.plan['deploy-colyseus']=[{before:'loopit: The API Key was refused. It may be revoked or expired. (UNAUTHORIZED)'}]
  await assert.rejects(f.send(),/已从号池删除/)
  assert.deepEqual(f.calls,['link','deploy-colyseus'])
  assert.equal(nextStep(f.receipt()),undefined)
  assert.deepEqual(readJSON(file),{allocationMode:'random',accounts:{b},splitAccounts:['b'],tieBreakOrder:['b']})
  assert.equal(prod.removeRefused!(),true,'另一款也遇到同一拒绝')
  assert.throws(()=>configureAccounts(f.dir),/移除/)
  assert.equal(readFileSync(binding,'utf8'),saved)
  assert.deepEqual(readJSON(join(prod.home,'credentials.json')),{mock:true})
  const next=configureAccounts(join(home,'another')).prod
  assert.equal(next.accountId,'b')
  assert.equal(next.removeRefused!(),true)
  assert.deepEqual(recommendationAccounts().homes,[])
  assert.equal(stagingAccount().staging.home,join(profiles,'staging'))
  assert.throws(()=>configureAccounts(join(home,'last')),/池为空/)
})

for (const target of ['staging','prod'] as const) {
  test(target+' 在 link 时拒绝 Key，只有正式号从池中删除，原失败回执保留',async t=>{
    const f=setup(t,target)
    let removed=0
    f.account.removeRefused=()=>{removed++;return true}
    f.cloud.linkError='loopit: The API Key was refused. It may be revoked or expired. (UNAUTHORIZED)'
    await assert.rejects(f.send(),target==='prod' ? /已从号池删除/ : /The API Key was refused/)
    assert.equal(removed,target==='prod'?1:0)
    assert.deepEqual(f.calls,['link'])
    assert.deepEqual([f.receipt().step,f.receipt().status,f.receipt().projectId],['link','unknown',undefined])
  })

  test(target+' first release waits for the same task to become ready and only sends it for review again',async t => {
    const f = setup(t,target)
    f.cloud.refuse = [running,running,pending]
    const done = await f.send()
    assert.equal(done.status,'live')
    assert.equal(done.taskId,'task-1')
    assert.deepEqual([f.count('release'),f.count('publish'),f.uploads.length],[4,1,1])
    assert.match(f.log.join('\n'),/task_running[\s\S]*artifacts_pending/)
  })

  for (const step of ['deploy-colyseus','deploy-dock','publish'] as const)
    test(target+' first release sends the same build once more after '+step+' is lost and the platform lets go',async t => {
      const f = setup(t,target)
      f.plan[step] = [{before:lost}]
      f.cloud.hold = 3
      const done = await f.send()
      assert.equal(done.status,'live')
      assert.equal(done.projectId,f.projectId)
      assert.equal(done.taskId,'task-2')
      assert.equal(done.repeat,'used')
      const [first] = f.rows()
      assert.deepEqual([first.status,first.step,first.repeat,first.deliveryTaskId],['unknown',step,'allowed','task-1'])
      assert.equal(done.repeats,first.releaseId)
      assert.deepEqual(f.uploads,['Tap to jump.','Tap to jump.'])
      assert.equal(f.count('pull'),4,'释放前只读等待')
      assert.equal(f.cloud.made,1)
      assert.match(f.log.join('\n'),/不取消[\s\S]*自动重传/)
    })
}

test('新送审回执明确关闭 Remix 时保留原任务，后续只复核权限',async t => {
  const f = setup(t)
  f.cloud.remix = false
  await assert.rejects(f.send(),/Remix/)
  assert.equal(f.receipt().status,'unknown')
  await assert.rejects(f.send(),/Remix/)
  f.cloud.remix = true
  assert.equal((await f.send()).status,'live')
  assert.equal(f.count('release'),1)
  assert.equal(f.uploads.length,1)
})

test('旧版回执未记录 Remix 预期时照常查态，不补发',async t => {
  const f = setup(t,'prod',true)
  assert.equal((await f.send()).status,'live')
  assert.equal(f.count('release'),1)
  const legacy = f.receipt()
  delete legacy.expectedRemix
  writeJSON(f.file,legacy)
  f.cloud.remix = false
  assert.equal((await f.send()).status,'live')
  assert.equal(f.count('release'),1)
})

test('a release that stays unready is left with its task, and the next publish only sends that task for review',async t => {
  const f = setup(t)
  f.cloud.refuse = Array(5).fill(running)
  await assert.rejects(f.send(),/平台尚未就绪.*继续送审原任务，不重新上传/)
  assert.equal(f.count('release'),5)
  assert.equal(nextStep(f.receipt()),'review')
  const before = f.calls.length
  assert.equal((await f.send()).status,'live')
  assert.deepEqual(f.calls.slice(before),['release-status','release','release-status'])
  assert.equal(f.uploads.length,1)
})

test('a refused task that someone has published meanwhile is only looked up',async t => {
  const f = setup(t)
  f.cloud.refuse = Array(5).fill(running)
  await assert.rejects(f.send())
  f.cloud.public = 'task-1'
  assert.equal((await f.send()).status,'live')
  assert.equal(f.count('release'),5)
})

test('stopping while waiting for readiness keeps the task ready to be sent again',async t => {
  const f = setup(t), stop = new AbortController()
  f.cloud.refuse = [running]
  const sent = f.send({ready:[60_000]},stop.signal)
  while (!f.log.some(s => s.includes('task_running'))) await new Promise(done => setTimeout(done,5))
  stop.abort()
  await assert.rejects(sent)
  assert.equal(nextStep(f.receipt()),'review')
  assert.equal(f.count('release'),1)
})

test('an unclear or final refusal of the release is never sent again',async t => {
  for (const reason of [lost,'This game has no playable build to publish (no_build).']) {
    const f = setup(t)
    f.cloud.refuse = [reason]
    await assert.rejects(f.send(),/release 阶段未确认，禁止自动重发/)
    assert.equal(nextStep(f.receipt()),undefined)
    await assert.rejects(f.send())
    assert.deepEqual([f.count('release'),f.uploads.length],[1,1])
  }
})

test('a first upload that was committed goes straight to review without another upload',async t => {
  const f = setup(t)
  f.plan.publish = [{after:lost}]
  assert.equal((await f.send()).taskId,'task-1')
  assert.deepEqual([f.uploads.length,f.count('publish'),f.count('release')],[1,1,1])
})

test('a project that is still held is left alone, and a later publish checks again before the only repeat',async t => {
  const f = setup(t)
  f.plan.publish = [{before:lost},{before:lost}]
  f.cloud.hold = 2
  await assert.rejects(f.send({idleMs:0}),/publish 阶段未确认.*仍占用项目，没有重传也没有取消/)
  assert.equal(f.receipt().observed,'busy')
  assert.equal(nextStep(f.receipt()),'upload')
  await assert.rejects(f.send({idleMs:0}),/仍占用项目/)
  assert.equal(f.uploads.length,1)
  f.cloud.hold = 0
  // 重传的这次也丢了结果，不再有第三次。
  await assert.rejects(f.send({idleMs:0}))
  assert.equal(f.uploads.length,2)
  assert.equal(f.receipt().repeat,'used')
  assert.equal(nextStep(f.receipt()),undefined)
  f.cloud.active = null
  const before = f.calls.length
  await assert.rejects(f.send(),/停止续办（unchanged）/)
  assert.deepEqual(f.calls.slice(before),['release-status','link','pull','release-status'],'只读核对')
  assert.equal(f.uploads.length,2)
})

for (const target of ['staging','prod'] as const) {
  test(target+' files cut off on their way are sent again at once in the same delivery',async t => {
    const f = setup(t,target)
    f.plan.publish = [{before:cut},{before:cut}]
    const done = await f.send()
    assert.deepEqual([done.status,done.taskId,done.dock,done.repeat],['live','task-1','bound',undefined])
    assert.deepEqual(done.retried,['upload','upload'])
    assert.deepEqual([f.uploads.length,f.count('deploy-colyseus'),f.count('deploy-dock'),f.count('publish'),f.count('release'),f.count('pull')],[1,1,1,3,1,0])
  })

  test(target+' deployment that outlasts the wait inside Creator is tried once more in the same delivery',async t => {
    const f = setup(t,target)
    f.plan['deploy-colyseus'] = [{after:lost,ms:404312}]
    const done = await f.send()
    assert.deepEqual([done.status,done.taskId,done.retried],['live','task-1',['wait']])
    assert.deepEqual([f.uploads.length,f.count('deploy-colyseus'),f.count('publish')],[1,2,1])
    // 只给一次。没等满的同样报错看不出断在哪里，也不立刻再试。
    for (const acts of [[{after:lost,ms:404312},{after:lost,ms:404312}],[{after:lost}]]) {
      const g = setup(t,target)
      g.plan['deploy-colyseus'] = [...acts]
      g.cloud.hold = 99
      await assert.rejects(g.send({idleMs:0}),/仍占用项目/)
      assert.deepEqual([g.count('deploy-colyseus'),g.uploads.length,nextStep(g.receipt())],[acts.length,1,'upload'])
    }
  })

  test(target+' failures before the publish command never use up the single repeat',async t => {
    const f = setup(t,target)
    f.plan['deploy-dock'] = [{after:lost},{after:lost}]
    f.plan.publish = [{before:cut},{before:cut},{before:cut}]
    // 一条命令最多重传一次，之后等平台释放再来。
    await assert.rejects(f.send())
    assert.deepEqual([f.uploads.length,f.receipt().repeat,f.receipt().resends,f.receipt().charged],[2,'allowed',1,undefined])
    f.cloud.hold = 1
    await assert.rejects(f.send({idleMs:0}),/仍占用项目/)
    assert.equal(f.uploads.length,2,'没有释放就不重传')
    f.cloud.hold = 0
    await assert.rejects(f.send(),/publish 阶段未确认/)
    assert.deepEqual([f.uploads.length,f.receipt().resends,f.receipt().charged],[3,2,undefined])
    const done = await f.send()
    assert.deepEqual([done.status,done.taskId,done.resends,f.uploads.length,f.cloud.made],['live','task-4',3,4,1])
  })

  test(target+' publish command that may have gone out is repeated once however often other steps failed',async t => {
    const f = setup(t,target)
    f.plan['deploy-dock'] = [{after:lost}]
    f.plan.publish = [{before:lost},{before:lost}]
    await assert.rejects(f.send())
    assert.deepEqual([f.uploads.length,f.receipt().repeat,f.receipt().charged],[2,'allowed',undefined])
    await assert.rejects(f.send(),/publish 阶段未确认/)
    assert.deepEqual([f.uploads.length,f.receipt().repeat,f.receipt().charged,nextStep(f.receipt())],[3,'used',true,undefined])
    f.cloud.active = null
    await assert.rejects(f.send())
    assert.equal(f.uploads.length,3)
  })
}

test('nothing is tried again at once when the delivery, the game or the release is not the same',async t => {
  const swapped = setup(t)
  swapped.plan.publish = [{before:cut,swap:true}]
  await assert.rejects(swapped.send())
  assert.deepEqual([swapped.count('publish'),swapped.uploads.length,swapped.receipt().resumeBlocked,nextStep(swapped.receipt())],[1,1,true,undefined])
  const edited = setup(t)
  edited.plan.publish = [{before:cut,edit:true}]
  await assert.rejects(edited.send())
  assert.deepEqual([edited.count('publish'),edited.uploads.length],[1,1])
  // 改版不用这两种重试。
  for (const [step,text] of [['deploy-colyseus',lost],['publish',cut]] as const) {
    const f = setup(t,'staging',true)
    f.plan[step] = [{before:text,ms:404312}]
    await assert.rejects(f.send())
    assert.deepEqual([f.count(step),f.uploads.length,nextStep(f.receipt())],[1,1,undefined],step)
  }
})

test('stopping between two tries leaves a receipt that can still be checked and repeated',async t => {
  const f = setup(t), stop = new AbortController()
  f.plan.publish = [{before:cut}]
  const sent = f.send({upload:[60_000]},stop.signal)
  while (!f.log.some(line => /再试一次/.test(line))) await new Promise(done => setTimeout(done,5))
  stop.abort()
  await assert.rejects(sent)
  assert.deepEqual([f.receipt().status,f.receipt().repeat,nextStep(f.receipt())],['unknown','allowed','upload'])
  f.cloud.active = null
  assert.equal((await f.send()).taskId,'task-2')
})

test('an unexplained tool error before the publish command still gets a single repeat',async t => {
  const f = setup(t), odd = 'loopit: The game declares an unsupported room'
  f.plan['deploy-colyseus'] = [{after:odd},{after:odd}]
  await assert.rejects(f.send())
  assert.deepEqual([f.uploads.length,f.receipt().charged,nextStep(f.receipt())],[2,true,undefined])
})

test('a repeat left by an older version stays the only one',async t => {
  const f = setup(t)
  f.plan['deploy-dock'] = [{after:lost}]
  f.cloud.hold = 1
  await assert.rejects(f.send({idleMs:0}))
  writeJSON(f.file,{...f.receipt(),repeat:'used',repeats:'old'})
  const before = f.calls.length
  await assert.rejects(f.send(),/已自动重传过一次/)
  assert.equal(f.calls.length,before)
})

for (const odd of ['different','uncommitted'] as const)
  test('nothing is sent when the project is '+odd,async t => {
    const f = setup(t)
    f.plan['deploy-dock'] = [{before:lost}]
    f.cloud.odd = odd
    await assert.rejects(f.send(),new RegExp('停止续办（'+odd+'）'))
    assert.equal(f.uploads.length,1)
    assert.equal(nextStep(f.receipt()),undefined)
  })

test('a clear refusal, a real type error or a failed local check is not repeated',async t => {
  for (const [step,text,problem] of [
    ['deploy-colyseus','loopit: HTTP 409 (PROJECT_BUSY)',/deploy-colyseus 阶段未确认/],
    ['deploy-colyseus','room broken\nFix the game, rebuild, then call deploy_colyseus again.',/停在本机检查，部署请求没有发出/],
    ['deploy-dock',wrongType,/停在本机检查，部署请求没有发出.*TS2322/],
    ['publish','loopit: source_changed',/publish 阶段未确认/],
  ] as const) {
    const f = setup(t)
    f.plan[step] = [{before:text}]
    await assert.rejects(f.send(),problem)
    assert.deepEqual([f.uploads.length,f.count(step),f.count('pull')],[1,1,0],text)
    assert.equal(nextStep(f.receipt()),undefined)
    await assert.rejects(f.send(),/禁止自动重发/)
    assert.equal(f.uploads.length,1)
  }
})

test('a lost reply to the creation of the delivery is settled by the idle project',async t => {
  const f = setup(t)
  f.plan['deploy-colyseus'] = [{before:'no-reply'}]
  assert.equal((await f.send()).status,'live')
  assert.equal(f.rows()[0].deliveryTaskId,undefined)
  assert.equal(f.uploads.length,1)
})

test('a killed process leaves a pending receipt that is checked before the same single repeat',async t => {
  const f = setup(t)
  f.plan['deploy-dock'] = [{before:lost}]
  f.cloud.hold = 1
  await assert.rejects(f.send({idleMs:0}))
  const {status:_,repeat:_r,resumeBlocked:_b,diagnostic:_d,observed:_o,...kept} = f.receipt()
  writeJSON(f.file,{...kept,status:'pending'})
  rmSync(join(f.dir,'releases.jsonl'))
  assert.equal(nextStep(f.receipt()),'upload')
  assert.equal((await f.send()).repeat,'used')
  assert.equal(f.uploads.length,2)
})

test('another build is never sent in place of the interrupted one',async t => {
  const f = setup(t)
  f.plan.publish = [{before:lost}]
  f.cloud.hold = 1
  await assert.rejects(f.send({idleMs:0}))
  writeFileSync(join(f.dir,'current/README.md'),'Another game.')
  await assert.rejects(f.send({},undefined,{digest:digestSource(join(f.dir,'current'))}),/成品已变/)
  assert.equal(f.uploads.length,1)
})

for (const update of [false,true])
  test('a Dock check cut short is tried once more in the same delivery'+(update ? ' of an update' : ''),async t => {
    const f = setup(t,'staging',update)
    f.plan['deploy-dock'] = [{before:stalled}]
    assert.equal((await f.send()).taskId,'task-1')
    assert.deepEqual([f.uploads.length,f.count('deploy-colyseus'),f.count('deploy-dock'),f.count('pull')],[1,1,2,0])
  })

test('a failed rebuild inside Creator is tried once more in the same delivery of a first release',async t => {
  const f = setup(t)
  f.plan['deploy-colyseus'] = [{before:buildFailed}]
  assert.equal((await f.send()).taskId,'task-1')
  assert.deepEqual([f.uploads.length,f.count('deploy-colyseus')],[1,2])
  const twice = setup(t)
  twice.plan['deploy-colyseus'] = [{before:buildFailed},{before:buildFailed}]
  await assert.rejects(twice.send(),/停在本机检查/)
  assert.deepEqual([twice.uploads.length,twice.count('deploy-colyseus'),twice.count('pull')],[1,2,0])
})

test('updates keep their rules: no repeat, no waiting and no second review request',async t => {
  for (const [step,text] of [['deploy-colyseus',lost],['deploy-colyseus',buildFailed],['deploy-dock',lost],['publish',lost]] as const) {
    const f = setup(t,'staging',true)
    f.plan[step] = [{before:text}]
    await assert.rejects(f.send())
    assert.deepEqual([f.uploads.length,f.count(step),f.count('pull')],[1,1,0],step+text)
    assert.equal(f.receipt().repeat,undefined)
    assert.equal(nextStep(f.receipt()),undefined)
    f.cloud.active = null
    await assert.rejects(f.send())
    assert.equal(f.uploads.length,1)
  }
  const f = setup(t,'staging',true)
  f.cloud.refuse = [running]
  await assert.rejects(f.send(),/release 阶段未确认/)
  assert.equal(f.count('release'),1)
  assert.equal(nextStep(f.receipt()),undefined)
})

test('failures say whether the request had left this machine',() => {
  const read = (command:string,stderr:string) => new CommandFailure('loopit',command,9,{code:1,stderr}).diagnostic
  const pick = ({unsent,rejected,detail}:Diagnostic) => ({unsent,rejected,detail})
  assert.deepEqual(pick(read('deploy-dock',stalled)),{unsent:'typecheck',rejected:undefined,detail:'Dock 类型检查没有跑完'})
  const offline = typecheck+'\u001b[0m\u001b[1m\u001b[31merror\u001b[0m: Failed loading https://registry.npmjs.org/x for package "x"\n    0: error sending request for url (https://registry.npmjs.org/x)'
  assert.deepEqual(pick(read('deploy-dock',offline)),{unsent:'typecheck',rejected:undefined,detail:'Dock 类型检查没有跑完'})
  assert.deepEqual(pick(read('deploy-dock',wrongType)),{unsent:'typecheck',rejected:true,detail:'TS2322 [ERROR]: Type … is not assignable to type ….'})
  assert.equal(read('deploy-dock',typecheck+'error: Expected a semicolon').rejected,true)
  assert.deepEqual([read('deploy-colyseus',buildFailed).unsent,read('deploy-colyseus',buildFailed).rejected],['build',true])
  // 发出请求之后的失败和其他步骤都不带这个标记。
  for (const [command,text] of [['deploy-dock',lost],['deploy-dock','loopit: Dock health check failed (HTTP 503)'],['publish',buildFailed]])
    assert.equal('unsent' in read(command,text),false)
})

test('the Dock check reuses one cache across releases without changing deno or its arguments',posix,async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"v4 deno'cache-")))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const bin = join(root,'bin'), home = join(root,'home'), tool = join(bin,'loopit')
  for (const d of [bin,home]) mkdirSync(d)
  writeFileSync(join(bin,'deno'),`#!${process.execPath}\nconsole.log(JSON.stringify({dir:process.env.DENO_DIR,home:process.env.HOME,args:process.argv.slice(2)}))`,{mode:0o700})
  const run = async (temp:string) => {
    mkdirSync(temp)
    const {path,used} = dockPath(temp,[bin,process.env.PATH].join(delimiter),home)
    assert.equal(used(),false)
    const {stdout} = await promisify(execFile)('deno',['check','a b'],{env:{PATH:path,HOME:temp}})
    assert.equal(used(),true)
    return JSON.parse(stdout)
  }
  const one = await run(join(root,'one')), two = await run(join(root,'two'))
  assert.ok(one.dir.startsWith(home) && existsSync(one.dir))
  assert.equal(two.dir,one.dir)
  assert.deepEqual([one.home,one.args],[join(root,'one'),['check','a b']])
  // 找不到 deno，或缓存目录能被别人写入时，维持原来的环境。
  const plain = (path:string) => dockPath(join(root,'one'),path,home).path
  assert.equal(plain(home),home)
  chmodSync(one.dir,0o777)
  assert.equal(plain(bin),bin)
  chmodSync(one.dir,0o700)

  // 只有 deploy-dock 换用它，其余步骤的 PATH 不变。
  writeFileSync(tool,`#!${process.execPath}\nconsole.log(JSON.stringify({path:process.env.PATH}))`,{mode:0o700})
  const kept = {PATH:process.env.PATH,HOME:process.env.HOME}
  t.after(() => Object.assign(process.env,kept))
  Object.assign(process.env,{PATH:bin,HOME:home})
  const notes:string[] = []
  const {call} = commands(home,join(root,'two'),undefined,tool,undefined,{report:s => notes.push(s)})
  const path = async (step:string) => JSON.parse(await call(root,step)).path
  assert.equal(await path('deploy-colyseus'),bin)
  assert.equal(notes.length,0)
  rmSync(join(root,'two/deno-bin'),{recursive:true})
  assert.equal(await path('deploy-dock'),join(root,'two/deno-bin')+delimiter+bin)
  assert.match(notes.join(),/没有用上固定缓存/)
})
