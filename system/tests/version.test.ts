// 作品固定用建档时那一版工坊。用临时 Git 仓库当主目录，提交新内容就相当于合入 PR 后 pull。
// 固定样例换成立即给结论的替身，真实样例见 test:samples。
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { repo, sha } from '../workshop/files.ts'

const skip = process.platform==='win32' && 'The fixture requires POSIX'
const verdict = (row:object, code=0) => `import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
appendFileSync(join(process.argv[2],'../samples.log'),'run\\n')
console.log(${JSON.stringify(JSON.stringify(row))})
process.exitCode = ${code}
`
const good = verdict({passed:true,seconds:1,problems:[]})
const poor = verdict({passed:false,seconds:1,problems:['好样例的内购没通过：缺币购买的结果没有返回']},1)

function workshop(t:TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'v4-version-'))), main = join(root,'main'), games = join(main,'games')
  t.after(() => rmSync(root,{recursive:true,force:true}))
  mkdirSync(main)
  for (const name of ['system','method','package.json','package-lock.json','.gitignore']) cpSync(join(repo,name),join(main,name),{recursive:true})
  cpSync(realpathSync(join(repo,'node_modules')),join(main,'node_modules'),{recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE})
  mkdirSync(games)
  const git = (...args:string[]) => execFileSync('git',['-C',main,'-c','user.name=t','-c','user.email=t@example.org',...args],{encoding:'utf8'}).trim()
  const commit = (files:Record<string,string|((text:string) => string)>) => {
    for (const [name,change] of Object.entries(files)) {
      const path = join(main,name)
      writeFileSync(path,typeof change==='string' ? change : change(readFileSync(path,'utf8')))
    }
    git('add','-A')
    git('commit','-qm','x','--allow-empty')
    return git('rev-parse','HEAD')
  }
  git('init','-q')
  const first = commit({'system/samples/run.ts':good})
  const room = join(root,'room.mjs'), video = join(root,'demo.mp4')
  writeFileSync(room,"console.log('TWO-PLAYER CHECK PASSED')")
  writeFileSync(video,'video')
  // 没有可用的制作会话，建档后马上受阻，正好留下一款可以续办的作品。视频类型直接指定，不用先派会话判断。
  const env = {HOME:root,PATH:process.env.PATH!,TMPDIR:root,CONTENT_RSI_V4_ROOM_CHECK:room,CONTENT_RSI_V4_QUEUE_TICK_MS:'100'} as Record<string,string>
  const argv = ['--experimental-strip-types','--no-warnings',join(main,'system/v4.ts')]
  const v4 = (...args:string[]) => {
    const r = spawnSync(process.execPath,[...argv,...args],{cwd:main,encoding:'utf8',env,timeout:60000})
    assert.ifError(r.error)
    return {code:r.status,err:r.stderr,out:r.stdout,get row() { return JSON.parse(r.stdout.trim().split('\n').at(-1)!) }}
  }
  const game = (id:string) => JSON.parse(readFileSync(join(games,id,'game.json'),'utf8'))
  return {root,main,games,first,commit,v4,game,video,argv,env,
    make:(id:string) => v4('make',video,'--local-only','--kind','game','--id',id),
    ran:() => existsSync(join(main,'samples.log')) ? readFileSync(join(main,'samples.log'),'utf8').trim().split('\n').length : 0,
    versions:join(main,'.Content_RSI_v4/versions')}
}
const [one,two,three,four] = [1,2,3,4].map(n => 'game_1226_000'+n)
// 看得出是哪一版：续作的提示和首轮提示词都不同。
const second = {'system/cli.ts':(s:string) => s.replace("log('续作 '","log('新版续作 '"),'method/prompts/create.md':(s:string) => s+'\n新版提示词\n'}

test('单作后台建档核对并保留指定的正式号和游玩时长',{skip},t=>{
  const {v4,root,games,video}=workshop(t)
  const priv=join(root,'.loopit-publisher-private'), profile=join(root,'.loopit-profiles','sample')
  mkdirSync(priv)
  mkdirSync(profile,{recursive:true})
  const account={id:'sample',env:'prod',enabled:true,uid:'9007199254740993'}
  writeFileSync(join(profile,'credentials.json'),'{}')
  writeFileSync(join(priv,'official-accounts.json'),JSON.stringify({allocationMode:'random',splitAccounts:['sample'],accounts:{sample:account}}))
  const launch=(uid:string)=>v4('make',video,'--local-only','--kind','game','--id',one,'--detach','--play-hours','3','--prod-uid',uid)
  assert.match(launch('9007199254740992').err,/唯一启用/)
  assert.ok(!existsSync(join(games,one)))
  const start=launch(account.uid).row
  assert.deepEqual([start.prodUid,start.playHours],[account.uid,3])
  const result=v4('wait',one,'--after',String(start.seq)).row.result
  assert.deepEqual([result.prodUid,result.playHours],[account.uid,3])
})

test('a game keeps the version it started with while the main directory moves on',{skip,timeout:120000},t => {
  const {first,commit,make,v4,game,ran,main,games} = workshop(t)
  make(one)
  assert.equal(game(one).version.commit,first)
  assert.equal(game(one).status,'blocked')
  assert.equal(ran(),1,'新的一版先跑一次固定样例')
  const next = commit(second)
  // 续作、状态都还用原来那一版，样例不重跑。
  assert.match(v4('resume',one).err,/^续作 game_1226_0001$/m)
  assert.equal(v4('status',one).row.version,first.slice(0,7))
  assert.equal(ran(),1)
  make(two)
  assert.equal(game(two).version.commit,next)
  assert.match(v4('resume',two).err,/^新版续作 game_1226_0002$/m)
  assert.equal(ran(),2)
  const prompt = (id:string) => JSON.parse(readFileSync(join(games,id,'method.json'),'utf8')).create as string
  assert.deepEqual([one,two].map(id => prompt(id).includes('新版提示词')),[false,true])
  // 只改文档或测试不算新的一版。
  commit({'README.md':'x','system/tests/none.test.ts':'x'})
  make(three)
  assert.equal(game(three).version.id,game(two).version.id)
  assert.equal(ran(),2)
  // 主目录的代码正改到一半、跑不起来时，在制作品照常。没提交的内容不会用到新作上。
  writeFileSync(join(main,'system/cli.ts'),'<<<<<<< broken')
  assert.equal(v4('status',one).row.gameId,one)
  const four_ = make(four)
  assert.match(four_.err,/没提交或不在 GitHub main 上的改动，新作按/)
  assert.equal(game(four).version.id,game(two).version.id)
})

test('a version that fails the samples is not used for new games',{skip,timeout:120000},t => {
  const {first,commit,make,v4,game,ran,games} = workshop(t)
  commit({'system/samples/run.ts':poor})
  const refused = make(one)
  assert.equal(refused.code,1)
  assert.match(refused.err,/没有通过固定样例，也没有可以沿用的上一版，先不开新作。.*缺币购买的结果没有返回/)
  assert.deepEqual(readdirSync(games),[])
  // 有通过的上一版时照常开工，说明用的是哪一版。
  const fine = commit({'system/samples/run.ts':good,...second})
  make(one)
  const bad = commit({'system/samples/run.ts':poor})
  assert.match(make(two).err,new RegExp('工坊 '+bad.slice(0,7)+' 没有通过固定样例，新作沿用上一个通过的 '+fine.slice(0,7)))
  assert.equal(game(two).version.commit,fine)
  const before = ran()
  make(three)
  assert.equal(ran(),before,'同一版没通过时不反复重跑')
  assert.equal(v4('version','--check').code,1)
  assert.equal(ran(),before+1)
  // 太慢说明不了好坏，下次重跑。
  commit({'system/samples/run.ts':verdict({passed:false,slow:true,seconds:1,problems:['超时']},1)})
  make(four)
  assert.equal(game(four).version.commit,fine)
  const slow = ran()
  assert.equal(v4('version').row.versions.find((v:{commit:string}) => v.commit===fine.slice(0,7)).games.length,4)
  make('game_1226_0005')
  assert.equal(ran(),slow+1)
  assert.notEqual(first,fine)
})

test('a game moves to a newer version only when asked, and an old version is rebuilt on demand',{skip,timeout:120000},async t => {
  const {first,commit,make,v4,game,versions,argv,main,env} = workshop(t)
  make(one); make(two)
  const next = commit(second)
  assert.match(v4('resume',one,'--latest').err,/^新版续作/m)
  assert.equal(game(one).version.commit,next)
  assert.equal(game(two).version.commit,first)
  assert.match(v4('status',two,'--latest').err,/--latest 只用于/)
  // 一周没用过的清掉，用到时按提交重建。
  const old = join(versions,game(two).version.id), past = new Date(Date.now()-8*24*3600*1000)
  utimesSync(join(old,'version.json'),past,past)
  commit({'method/prompts/create.md':s => s+'\n第三版\n'})
  make(three)
  assert.ok(!existsSync(old))
  assert.match(v4('resume',two).err,/^续作 game_1226_0002$/m)
  assert.ok(existsSync(old))
  assert.ok(!existsSync(join(old,'system/tests')))
  // 几条命令同时发现副本不在，各自重建也不互相删掉。
  rmSync(old,{recursive:true})
  const many = await Promise.all([1,2,3,4].map(async () => {
    const child = spawn(process.execPath,[...argv,'status',two],{cwd:main,env,stdio:['ignore','pipe','inherit']})
    let out = ''
    child.stdout.on('data',b => { out += b })
    const [code] = await once(child,'close')
    return [code,JSON.parse(out).version]
  }))
  assert.deepEqual(many,Array(4).fill([0,first.slice(0,7)]))
  assert.deepEqual(readdirSync(versions).filter(name => name.startsWith('.new-')),[])
})

// 主目录是 GitHub 仓库的检出，停在合入之前。push 只发生在同事那份检出里。
function published(t:TestContext) {
  const w = workshop(t), hub = join(w.root,'hub.git'), peer = join(w.root,'peer')
  const git = (cwd:string, ...args:string[]) => execFileSync('git',['-C',cwd,'-c','user.name=t','-c','user.email=t@example.org',...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
  git(w.main,'branch','-M','main')
  git(w.root,'clone','-q','--bare',w.main,hub)
  git(w.main,'remote','add','origin',hub)
  git(w.main,'fetch','-q','origin')
  git(w.root,'clone','-q',hub,peer)
  return {...w,hub,git,merge(files:Record<string,(text:string) => string>) {
    for (const [name,change] of Object.entries(files)) writeFileSync(join(peer,name),change(readFileSync(join(peer,name),'utf8')))
    git(peer,'commit','-qam','pr')
    git(peer,'push','-q','origin','HEAD:main')
    return git(peer,'rev-parse','HEAD')
  }}
}

test('new games follow GitHub main without touching the main directory, games in progress do not',{skip,timeout:120000},t => {
  const {first,main,hub,git,merge,make,v4,game,video} = published(t)
  make(one)
  const pr = merge(second), before = readFileSync(join(main,'system/cli.ts'),'utf8')
  make(two)
  assert.equal(game(two).version.commit,pr)
  assert.equal(v4('queue','add',video,'--local-only').row.version,pr.slice(0,7))
  // 主目录的分支和文件都没动，在制作品也不会自己换版。
  assert.equal(git(main,'rev-parse','HEAD'),first)
  assert.equal(readFileSync(join(main,'system/cli.ts'),'utf8'),before)
  assert.equal(git(main,'status','--porcelain','--','system','method'),'')
  assert.match(v4('resume',one).err,/^续作 game_1226_0001$/m)
  assert.equal(game(one).version.commit,first)
  const seen = v4('version').row
  assert.deepEqual([seen.commit,seen.local,seen.behind],[pr.slice(0,7),first.slice(0,7),1])
  // 合进来的一版没通过样例，沿用上一个通过的。
  merge({'system/samples/run.ts':() => poor})
  assert.match(make(three).err,new RegExp('没有通过固定样例，新作沿用上一个通过的 '+pr.slice(0,7)))
  assert.equal(game(three).version.commit,pr)
  // 断网时用上次取到的，照常开工。
  const last = merge({'system/samples/run.ts':() => good,'method/prompts/create.md':s => s+'\n第三版\n'})
  git(main,'remote','set-url','origin',join(hub,'gone'))
  const offline = make(four)
  assert.match(offline.err,/连不上 GitHub，新作用上次取到的/)
  assert.equal(game(four).version.commit,pr)
  git(main,'remote','set-url','origin',hub)
  make('game_1226_0005')
  assert.equal(game('game_1226_0005').version.commit,last)
  // 主目录里不在 GitHub 上的提交不会用到新作上。
  writeFileSync(join(main,'method/prompts/create.md'),'只在本机')
  git(main,'commit','-qam','local')
  assert.match(make('game_1226_0006').err,/不在 GitHub main 上的改动/)
  assert.equal(game('game_1226_0006').version.commit,last)
  // 在别的分支上的检出是开发目录，用自己的提交。
  git(main,'checkout','-qb','codex/dev')
  make('game_1226_0007')
  assert.equal(game('game_1226_0007').version.commit,git(main,'rev-parse','HEAD'))
})

test('a version that cannot be prepared does not stop new games',{skip,timeout:60000},t => {
  const {first,commit,make,game} = workshop(t)
  make(one)
  // 依赖变了而安装失败，好比断网。
  commit({'package-lock.json':s => s.replaceAll('1.58.2','0.0.0-none').replaceAll('https://registry.npmjs.org','http://127.0.0.1:9')})
  assert.match(make(two).err,/这一版没有准备好/)
  assert.equal(game(two).version.commit,first)
})

test('a queued batch starts on the version it was added with, however late',{skip,timeout:120000},async t => {
  const {root,first,commit,v4,game,games,video,argv,main,env} = workshop(t)
  const other = join(root,'other.mp4')
  writeFileSync(other,'video')
  const added = v4('queue','add',video,other,'--local-only','--kind','game').row
  assert.deepEqual([added.added,added.version],[2,first.slice(0,7)])
  const next = commit(second)
  const run = spawn(process.execPath,[...argv,'queue','run','--load','1024','--memory','4'],{cwd:main,env,stdio:'ignore'})
  t.after(() => run.kill('SIGKILL'))
  const made = () => readdirSync(games).filter(id => id.startsWith('game_') && existsSync(join(games,id,'game.json')))
  for (const end = Date.now()+45000; made().length<2 && Date.now()<end;) await sleep(100)
  assert.equal(made().length,2)
  assert.deepEqual(made().map(id => game(id).version.commit),[first,first])
  run.kill('SIGTERM')
  await once(run,'exit')
  // 修好工具后，可以把停下的条目连同作品一起换到新版重试。
  const file = join(games,'.queue/items/0001.json'), item = JSON.parse(readFileSync(file,'utf8'))
  writeFileSync(file,JSON.stringify({...item,state:'failed'}))
  assert.equal(v4('queue','retry','0001','--latest').code,0)
  assert.equal(game(item.gameId).version.commit,next)
  assert.equal(JSON.parse(readFileSync(file,'utf8')).version.split(':')[1],next)
})

test('commands reach the pinned version intact, with its exit code and a forwarded stop',{skip,timeout:60000},async t => {
  const {commit,make,v4,argv,main,env,game} = workshop(t)
  commit({'system/cli.ts':`const [command,...rest] = process.argv.slice(2)
if (command==='play') { process.once('SIGTERM',() => { console.log('stopped'); process.exit(130) }); setInterval(() => { if (process.ppid===1) process.exit() },200); console.log('up') }
else if (command==='wait') process.kill(process.pid,'SIGKILL')
else { console.log(JSON.stringify([command,...rest,process.env.CONTENT_RSI_V4_VERSION ?? null])); process.exitCode = 7 }
`})
  const made = make(one)
  assert.equal(made.code,7)
  assert.deepEqual(made.row.slice(2),['--local-only','--kind','game','--id',one,null])
  mkdirSync(join(main,'games',one))
  const version = JSON.parse(readFileSync(join(main,'.Content_RSI_v4/versions',readdirSync(join(main,'.Content_RSI_v4/versions')).find(n => /^[a-f0-9]{12}$/.test(n))!,'version.json'),'utf8'))
  writeFileSync(join(main,'games',one,'game.json'),JSON.stringify({gameId:one,version:{id:version.id,commit:version.commit}}))
  assert.equal(game(one).version.id,version.id)
  assert.deepEqual(v4('resume',one,'--detach').row,['resume',one,'--detach',null])
  const child = spawn(process.execPath,[...argv,'play',one],{cwd:main,env,stdio:['ignore','pipe','inherit']})
  let out = ''
  child.stdout.on('data',b => { out += b })
  for (const end = Date.now()+20000; !out.includes('up') && Date.now()<end;) await sleep(50)
  t.after(() => child.kill('SIGKILL'))
  child.kill('SIGTERM')
  const ended = await Promise.race([once(child,'exit'),sleep(8000,'入口收到停止信号后 8 秒没有结束',{ref:false})])
  assert.deepEqual(ended,[130,null])
  assert.match(out,/stopped/)
  // 那一版的进程被强行结束时，入口也以同一信号结束。
  assert.equal(spawnSync(process.execPath,[...argv,'wait',one],{cwd:main,env}).signal,'SIGKILL')
  assert.equal(basename(version.home),'main')
})

test('a pinned publish without a recommendation receipt falls back to current recommend client',{skip,timeout:60000},t => {
  const {root,commit,make,argv,main,games,env} = workshop(t)
  const prod = join(root,'prod'), ops = join(root,'ops'), pid = 'abcdef01-2345-6789-abcd-0123456789ab'
  mkdirSync(prod,{recursive:true}); mkdirSync(ops,{recursive:true})
  const snap = {runId:'run-1',methodId:'m'.repeat(64),digest:'d'.repeat(64)}
  // 模拟旧固定版本：正式号发布成功并打印结果，但因远端含历史测试号而未写推荐回执。
  commit({'system/cli.ts':`import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [cmd, id] = process.argv.slice(2)
if (cmd==='publish') {
  const dir = join(${JSON.stringify(games)}, id)
  mkdirSync(join(dir,'releases'),{recursive:true})
  writeFileSync(join(dir,'releases/prod.json'), readFileSync(${JSON.stringify(join(root,'prod-receipt.json'))},'utf8'))
  console.log(JSON.stringify({gameId:id,publication:'live'}))
}
`})
  make(one)
  const vdir = readdirSync(join(main,'.Content_RSI_v4/versions')).find(n => /^[a-f0-9]{12}$/.test(n))!
  const version = JSON.parse(readFileSync(join(main,'.Content_RSI_v4/versions',vdir,'version.json'),'utf8'))
  const dir = join(games,one)
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'game.json'),JSON.stringify({schemaVersion:1,gameId:one,status:'ready',run:{...snap,phase:'done'},current:snap,version:{id:version.id,commit:version.commit}}))
  writeFileSync(join(root,'prod-receipt.json'),JSON.stringify({...snap,gameId:one,target:'prod',releaseId:'r1',taskId:'task',projectId:pid,build:'9007199254740993',buildSource:'publication',status:'live',step:'release-status',coverDigest:'c'.repeat(64),profile:sha(prod)}))
  writeFileSync(join(ops,'mode'),'normal')
  writeFileSync(join(ops,'release.json'),JSON.stringify({results:[{projectId:pid,status:'live',publication:{state:'live',visibility:'public',audit:'approved',task_id:'task',build_id:'9007199254740993'}}]}))
  writeFileSync(join(ops,'queue.json'),JSON.stringify({version:'10',status:'synced',items:[{pid:'staging-pid',vv:500}],pid_count:1}))
  const loopit = join(root,'loopit')
  writeFileSync(loopit,`#!${process.execPath}\nprocess.stdout.write(require("node:fs").readFileSync(${JSON.stringify(join(ops,'release.json'))},"utf8"))`,{mode:0o700})
  const pubEnv = {...env,CONTENT_RSI_V4_PROD_HOME:prod,CONTENT_RSI_V4_LOOPIT_BIN:loopit,
    CONTENT_RSI_V4_EXPLORE_TOOL:join(main,'system/tests/fixtures/explore_pid_queue.py'),
    CONTENT_RSI_V4_EXPLORE_CONFIG:join(ops,'admin.json'),LOOPIT_OPS_DATA_DIR:ops}
  const r = spawnSync(process.execPath,[...argv,'publish',one],{cwd:main,encoding:'utf8',env:pubEnv,timeout:60000})
  assert.equal(r.status,0,r.stderr)
  assert.deepEqual(JSON.parse(r.stdout.trim()),{gameId:one,publication:'live'})
  assert.equal(JSON.parse(readFileSync(join(dir,'recommendations/r1.json'),'utf8')).status,'synced')
  assert.deepEqual(JSON.parse(readFileSync(join(ops,'queue.json'),'utf8')).items,[{pid,vv:500},{pid:'staging-pid',vv:500}])
})
