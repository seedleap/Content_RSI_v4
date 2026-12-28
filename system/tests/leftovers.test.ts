// 回收会话留下的服务、重活限流、草稿位置和依赖清理。只用临时目录和测试自己启动的进程。
import './drafts.ts'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { availableGB, usage } from '../queue/gauge.ts'
import { recoverLock, repo, withLock, writeJSON } from '../workshop/files.ts'
import { bind, create, instructions, savePrototype } from '../workshop/game.ts'
import { heavy, roomy } from '../workshop/heavy.ts'
import { logState } from '../workshop/ledger.ts'
import { hub } from '../workshop/opus.ts'
import { reclaim, services, type Carried } from '../workshop/processes.ts'
import { writer } from '../workshop/progress.ts'
import { revisionRoots, settled, tidy, tidyQuietly } from '../workshop/tidy.ts'
import { openDraft, workPath } from '../workshop/workspace.ts'

const signal = new AbortController().signal
const mac = {skip:process.platform!=='darwin' && '按目录查进程的用例在 macOS 上核对'}
const alive = (pid:number) => { try { process.kill(pid,0); return true } catch { return false } }
function folder(t:TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'v4-left-')))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  return dir
}
const server = (extra='') => "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>require('node:fs').writeFileSync('ready',String(process.pid)));"+extra
// 文件可能刚创建还没写入。读到空值会变成 0，对 0 发信号会结束测试自己所在的整个进程组。
async function ready(dir:string) {
  const file = join(dir,'ready')
  for (let i=0; i<200; i++) {
    const pid = existsSync(file) ? Number(readFileSync(file,'utf8')) : 0
    if (pid>1) return pid
    await sleep(25)
  }
  return assert.fail('服务没有启动：'+dir)
}
const kill = (pid?:number) => { if (pid && pid>1) try { process.kill(pid,'SIGKILL') } catch { /* 已退出 */ } }
// 启动它的进程随即退出，和会话结束后留下的服务一样挂到 1 号进程下。
function orphan(dir:string, code:string) {
  spawnSync(process.execPath,['-e',`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(code)}],{cwd:${JSON.stringify(dir)},detached:true,stdio:'ignore'}).unref()`])
}

test('a service a session left in the game folder is closed, everything else keeps running',mac,async t => {
  const root = folder(t), work = join(root,'work'), sub = join(work,'server'), other = join(root,'other')
  const stubborn = join(work,'stubborn'), quiet = join(work,'quiet')
  for (const dir of [work,sub,other,stubborn,quiet]) mkdirSync(dir,{recursive:true})
  orphan(sub,server("require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})"))
  orphan(stubborn,server("process.on('SIGTERM',()=>{})"))
  orphan(other,server())
  orphan(quiet,"require('node:fs').writeFileSync('ready',String(process.pid));setInterval(()=>{},1000)")
  // 仍有上级进程管着的服务，比如用户在终端里开的。
  const kept = spawn(process.execPath,['-e',server()],{cwd:work,stdio:'ignore'})
  const [a,b,c,d] = [await ready(sub),await ready(stubborn),await ready(other),await ready(quiet)]
  await ready(work)
  t.after(() => [a,b,c,d,kept.pid].forEach(kill))
  const seen = services(work)
  assert.deepEqual(seen.held,[kept.pid])
  assert.equal(seen.left.length,2)
  assert.equal(seen.left.find(tree => tree.includes(a))!.length,2,'服务的子进程一起回收')
  const log:string[] = []
  assert.equal(await reclaim(work,s => log.push(s),{patience:0,grace:600}),2)
  await sleep(200)
  assert.deepEqual([a,b].map(alive),[false,false])
  assert.deepEqual([c,d,kept.pid!].map(alive),[true,true,true])
  assert.match(log.join('\n'),/已关闭会话留在本作目录里的服务 2 个\n.*1 个服务由会话或终端管着/)
  // 用量按目录归到各款，别的目录不算进来。
  const used = usage([{id:'0001',work,pid:undefined},{id:'0002',work:join(root,'missing')}])
  assert.ok(used.get('0001')!.memoryMB>10)
  assert.equal(used.get('0002'),undefined)
})

test('a session or terminal host in the game folder is never closed, even as an orphan with an open port',mac,async t => {
  const root = folder(t), work = join(root,'work')
  mkdirSync(work)
  // 进程名取自可执行文件名。
  const claude = join(root,'claude')
  assert.equal(spawnSync('/bin/cp',['-c',process.execPath,claude]).status,0)
  spawnSync(process.execPath,['-e',`require('node:child_process').spawn(${JSON.stringify(claude)},['-e',${JSON.stringify(server())}],{cwd:${JSON.stringify(work)},detached:true,stdio:'ignore'}).unref()`])
  const pid = await ready(work)
  t.after(() => kill(pid))
  assert.equal(await reclaim(work,() => {},{patience:0}),0)
  assert.ok(alive(pid))
  // 会话启动工具的常驻进程只是一个 node，按它所在的目录认。
  const env = process.env, next = join(root,'next')
  t.after(() => { process.env = env })
  process.env = {...env,HOME:root}
  mkdirSync(next)
  mkdirSync(dirname(hub()),{recursive:true})
  const daemon = join(dirname(hub()),'daemon.cjs')
  writeFileSync(daemon,server())
  spawnSync(process.execPath,['-e',`require('node:child_process').spawn(process.execPath,[${JSON.stringify(daemon)}],{cwd:${JSON.stringify(next)},detached:true,stdio:'ignore'}).unref()`])
  const host = await ready(next)
  t.after(() => kill(host))
  assert.equal(await reclaim(next,() => {},{patience:0}),0)
  assert.ok(alive(host))
})

test('a service still under its session is remembered and closed once the session is gone, even after the draft was deleted',mac,async t => {
  const root = folder(t), draft = join(root,'draft'), work = join(root,'work')
  mkdirSync(draft)
  mkdirSync(work)
  const parent = spawn(process.execPath,['-e',`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(server())}],{cwd:${JSON.stringify(draft)},detached:true,stdio:'ignore'});setInterval(()=>{},1000)`],{cwd:root,stdio:'ignore'})
  const pid = await ready(draft)
  t.after(() => [parent.pid,pid].forEach(kill))
  const carried:Carried = new Map()
  assert.equal(await reclaim(draft,() => {},{patience:0,carried}),0)
  assert.deepEqual([...carried.keys()],[pid])
  rmSync(draft,{recursive:true})
  assert.equal(await reclaim(work,() => {},{patience:0,carried:new Map([[pid,'另一个启动时刻']])}),0)
  assert.ok(alive(pid),'进程号相同但不是同一个进程')
  parent.kill('SIGKILL')
  await sleep(100)
  assert.equal(await reclaim(work,() => {},{patience:0,carried}),1)
  assert.ok(!alive(pid))
})

test('at most two heavy jobs run at once, in order, and tickets of dead or rebooted holders do not count',async t => {
  const library = folder(t), tickets = join(library,'.queue/heavy')
  mkdirSync(tickets,{recursive:true})
  const dead = spawnSync(process.execPath,['-e','']).pid
  const name = (at:number,pid:number) => String(at).padStart(15,'0')+'-'+pid+'-x'
  for (const ticket of [name(Date.now()-1000,dead),name(1000,process.pid),name(Date.now()-3*60*60*1000,process.pid)]) writeFileSync(join(tickets,ticket),'')
  let running = 0, most = 0
  const order:number[] = [], log:string[] = []
  const job = async (n:number) => {
    await sleep(n*10)
    return heavy(library,signal,s => log.push(s),async () => {
      order.push(n)
      most = Math.max(most,++running)
      await sleep(80)
      running--
      if (n===1) throw new Error('job failed')
      return n
    },20,() => false)
  }
  const results = await Promise.allSettled([0,1,2,3,4].map(job))
  assert.equal(most,2)
  // 两个名额可能同时空出，同一批里谁先都行，后到的不会越过前一批。
  assert.deepEqual([order.slice(0,2).sort(),order.slice(2,4).sort(),order.slice(4)],[[0,1],[2,3],[4]])
  assert.deepEqual(results.map(r => r.status),['fulfilled','rejected','fulfilled','fulfilled','fulfilled'])
  assert.equal(log.length,3)
  assert.deepEqual(readdirSync(tickets),[])
  // 取消排队的不留号牌。
  const halt = new AbortController()
  const holders = [job(0),job(0)]
  while (running<2) await sleep(5)
  const waiting = heavy(library,halt.signal,() => halt.abort(),async () => assert.fail('不应执行'),20,() => false)
  await assert.rejects(waiting,/abort/i)
  await Promise.all(holders)
  assert.deepEqual(readdirSync(tickets),[])
})

test('heavy jobs use the one-minute load relative to core count and require 16 GB free',() => {
  assert.equal(roomy(23.99,18,() => 16),true)
  assert.equal(roomy(24,18,() => 64),false)
  assert.equal(roomy(12,18,() => 15.99),false)
  assert.equal(roomy(0,18,() => 64),false,'无负载读数时不扩容')
  assert.equal(roomy(15.99,12,() => 16),true)
  assert.equal(roomy(16,12,() => 64),false)
})

test('spare capacity opens two more heavy places, never a fifth, and they close again when it is gone',async t => {
  const library = folder(t), signal = new AbortController().signal
  let freeGB = 16, running = 0, most = 0
  const doors:(() => void)[] = []
  const job = () => heavy(library,signal,() => {},async () => {
    most = Math.max(most,++running)
    await new Promise<void>(done => doors.push(done))
    running--
  },20,() => roomy(20,18,() => freeGB))
  const jobs = Array.from({length:7},job)
  while (running<4) await sleep(5)
  await sleep(120)
  assert.equal(running,4)
  // 余量没了，已经在跑的不打断，空出来的只补到两个。
  freeGB = 15
  doors.splice(0,2).forEach(open => open())
  await sleep(120)
  assert.equal(running,2)
  while (running) { doors.splice(0).forEach(open => open()); await sleep(60); assert.ok(running<=2) }
  await Promise.all(jobs)
  assert.equal(most,4)
})

test('a lock written before the last boot has no holder, whatever its process number is now',async t => {
  const dir = folder(t), lock = join(dir,'.writer')
  writeJSON(lock,{pid:process.pid,token:'old'})
  assert.equal(writer(dir),process.pid)
  assert.throws(() => recoverLock(dir),/原操作仍在运行/)
  utimesSync(lock,1000,1000)
  assert.equal(writer(dir),undefined)
  recoverLock(dir)
  assert.equal(await withLock(dir,async () => 'ok'),'ok')
})

test('drafts live outside the system temp folder, and one opened there before still continues',t => {
  const library = folder(t), home = folder(t), env = {...process.env}
  const actor = {model:'claude-test',effort:'high'}
  const id = 'ab000000-1234-1234-1234-123456789abc'
  try {
    delete process.env.CONTENT_RSI_V4_DRAFTS_DIR
    process.env.HOME = home
    const g = create(library,'https://example.org/review',actor,{id:'sample',queue:'0007'}), dir = join(library,'sample')
    assert.equal(g.queue,'0007')
    openDraft(dir,g)
    assert.equal(dirname(dirname(g.draft!)),join(home,'.v4-drafts'))
    assert.ok(!g.draft!.includes('sample'))
    // 更新前的在途草稿：同一目录名，在系统临时目录里。
    const old = join(realpathSync(tmpdir()),g.draft!.split('/').at(-2)!,'work')
    renameSync(dirname(g.draft!),dirname(old))
    t.after(() => rmSync(dirname(old),{recursive:true,force:true}))
    assert.throws(() => workPath(dir,g),/首轮工作区缺失/)
    g.draft = old
    logState(dir,g,'draft')
    assert.equal(instructions(dir,g).work,old)
    writeFileSync(join(old,'index.html'),'<p>game</p>')
    bind(g,id)
    savePrototype(dir,g)
    assert.ok(!existsSync(dirname(old)))
    // 其他位置一律不认，草稿目录也不能设在仓库或游戏库里。
    const next = create(library,'https://example.org/review',actor,{id:'other'})
    for (const inside of [join(repo,'.scratch/drafts'),join(library,'drafts')]) {
      process.env.CONTENT_RSI_V4_DRAFTS_DIR = inside
      assert.throws(() => openDraft(join(library,'other'),next),/必须位于仓库与游戏库之外/)
      rmSync(inside,{recursive:true,force:true})
    }
  } finally { process.env = env }
})

test('tidy removes only dependencies that a lock file can restore, from finished work only',t => {
  const library = folder(t), dir = join(library,'sample')
  const g = create(library,'https://example.org/review',{model:'claude-test',effort:'high'},{id:'sample'})
  const install = (path:string, lock?:string) => {
    mkdirSync(join(path,'node_modules/pkg'),{recursive:true})
    writeFileSync(join(path,'node_modules/pkg/index.js'),'x'.repeat(1<<20))
    writeFileSync(join(path,'package.json'),'{}')
    if (lock) writeFileSync(join(path,lock),'')
  }
  const loopit = join(dir,'work/loopit'), id = (n:number) => '00000000-0000-4000-8000-00000000000'+n
  install(loopit,'pnpm-lock.yaml')
  install(join(loopit,'server'),'pnpm-lock.yaml')
  install(join(dir,'work'))
  const revision = (n:number, end?:string) => {
    const root = join(dir,'revisions',id(n))
    install(join(root,'evidence/run'),'package-lock.json')
    writeFileSync(join(root,'evidence/shot.png'),'png')
    if (end) writeFileSync(join(root,end),'{}')
    return root
  }
  const [done,cancelled,active] = [revision(1,'completed.json'),revision(2,'cancelled.json'),revision(3)]
  // 链接出去的依赖不跟进。
  mkdirSync(join(done,'work'))
  writeFileSync(join(done,'work/package.json'),'{}')
  writeFileSync(join(done,'work/pnpm-lock.yaml'),'')
  symlinkSync(join(loopit,'node_modules'),join(done,'work/node_modules'))
  assert.ok(!settled(dir).includes(join(dir,'work')),'制作中的作品不清')
  const current = {runId:g.run.runId,methodId:g.run.methodId,digest:'a'.repeat(64)}
  writeJSON(join(dir,'game.json'),{...g,status:'ready',current,run:{...g.run,phase:'done'}})
  writeJSON(join(dir,'revision.json'),{id:id(3),phase:'checked'})

  const listed = tidy(settled(dir),false)
  assert.deepEqual(listed.found.map(d => d.path).sort(),[join(loopit,'node_modules'),join(loopit,'server/node_modules'),
    join(done,'evidence/run/node_modules'),join(cancelled,'evidence/run/node_modules')].sort())
  assert.ok(listed.found.every(d => d.mb===1))
  assert.deepEqual(listed.kept,[join(dir,'work/node_modules')])
  assert.ok(listed.found.every(d => existsSync(d.path)),'只列出时不删除')
  const cli = (...args:string[]) => {
    const r = spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),'tidy',...args],
      {encoding:'utf8',timeout:20000,env:{HOME:library,PATH:'',TMPDIR:library,CONTENT_RSI_V4_GAMES_DIR:library}})
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  assert.deepEqual([cli().applied,cli().mb],[false,4])
  assert.equal(cli('sample','--apply').mb,4)
  assert.ok(listed.found.every(d => !existsSync(d.path)))
  for (const file of [join(loopit,'pnpm-lock.yaml'),join(done,'evidence/shot.png'),join(active,'evidence/run/node_modules/pkg/index.js'),
    join(dir,'work/node_modules/pkg/index.js')]) assert.ok(existsSync(file),file)
  assert.deepEqual(cli().games.map((x:{mb:number}) => x.mb),[0])
})

test('tidy thins long frame bursts in finished evidence and keeps every picture a note names',t => {
  const library = folder(t), dir = join(library,'sample'), id = (n:number) => '00000000-0000-4000-8000-00000000000'+n
  const g = create(library,'https://example.org/review',{model:'claude-test',effort:'high'},{id:'sample'})
  writeJSON(join(dir,'game.json'),{...g,status:'ready',current:{runId:g.run.runId,methodId:g.run.methodId,digest:'a'.repeat(64)},run:{...g.run,phase:'done'}})
  const shoot = (path:string, count:number, name=(n:number) => 'frame-'+String(n).padStart(5,'0')+'.jpg') => {
    mkdirSync(path,{recursive:true})
    for (let n=0; n<count; n++) writeFileSync(join(path,name(n)),'x'.repeat(4096))
    return path
  }
  const [first,second,active] = [1,2,3].map(n => join(dir,'revisions',id(n)))
  const film = shoot(join(first,'evidence/film/frames'),500)
  writeFileSync(join(film,'frames.json'),JSON.stringify(readdirSync(film)))
  writeFileSync(join(film,'../film.mp4'),'video')
  // 不补零的编号按数值排，同一文件夹里的另一组各算各的。
  const live = shoot(join(second,'evidence/live'),300,n => n+'.jpg')
  shoot(live,119,n => 'step-'+n+'.png')
  // 测试副本里的序列图可能是游戏素材，制作副本更不能动。
  const asset = shoot(join(first,'evidence/copy/public/walk'),200)
  writeFileSync(join(first,'evidence/copy/package.json'),'{}')
  const source = shoot(join(first,'work/public/walk'),200)
  const open = shoot(join(active,'evidence/frames'),200)
  // 后来的改版和实验也会引用以前的画面。可省扩展名，纯数字要写全名。
  writeFileSync(join(first,'feedback.md'),'第 77 帧 `evidence/film/frames/frame-00077.jpg`，对比 frame-00078。')
  writeFileSync(join(second,'feedback.md'),'见 evidence/live/101.jpg. 共 102 次')
  mkdirSync(join(dir,'experiments/next'),{recursive:true})
  writeFileSync(join(dir,'experiments/next/draft.json'),JSON.stringify({why:'上轮 frame-00079.jpg 显示遮挡'}))
  writeFileSync(join(first,'completed.json'),'{}')
  writeFileSync(join(second,'cancelled.json'),'{}')
  writeJSON(join(dir,'revision.json'),{id:id(3),phase:'checked'})

  const listed = tidy(settled(dir),false)
  assert.deepEqual(listed.frames.map(f => [f.path,f.total,f.keep]).sort(),[[join(film,'frame-*.jpg'),500,27],[join(live,'*.jpg'),300,25]].sort())
  assert.equal(readdirSync(film).length,501,'只列出时不删除')
  const log:string[] = []
  tidyQuietly([...revisionRoots(first),...revisionRoots(second)],s => log.push(s))
  assert.match(log[0],/依赖 0 处，连拍帧 748 张/)
  const left = readdirSync(film).filter(name => name.endsWith('.jpg'))
  assert.equal(left.length,27)
  for (const name of ['frame-00000.jpg','frame-00499.jpg','frame-00077.jpg','frame-00078.jpg','frame-00079.jpg']) assert.ok(left.includes(name),name)
  assert.ok(existsSync(join(film,'frames.json')) && existsSync(join(film,'../film.mp4')))
  const kept = readdirSync(live)
  assert.ok(['0.jpg','299.jpg','101.jpg'].every(name => kept.includes(name)) && !kept.includes('102.jpg'))
  assert.equal(kept.filter(name => name.startsWith('step-')).length,119)
  assert.deepEqual([asset,source,open].map(path => readdirSync(path).length),[200,200,200])
  assert.deepEqual(JSON.parse(readFileSync(join(live,'thinned.json'),'utf8')).series,[{name:'*.jpg',total:300,kept:25}])
  // 再执行一次没有可精简的。
  assert.deepEqual(tidy(settled(dir),true).frames,[])
})

test('available memory counts the file cache as free',mac,() => {
  const text = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                 10.\n'+
    'Pages wired down:           1000000.\nAnonymous pages:            2000000.\nPages occupied by compressor: 500000.\n'
  const used = 3500000*16384/1e9
  assert.ok(Math.abs(availableGB(text)+used-availableGB(text.replace(/\d{6,}/g,'0')))<0.01)
  assert.ok(availableGB()>0)
})
