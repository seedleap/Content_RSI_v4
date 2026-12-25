// Real build, phone browsers and local room. The two external CLIs are fixtures.
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { checkNicknames, checkSharedScene } from './presence.ts'
import { checkQa } from './qa.ts'
import { repo, digestSource } from '../workshop/files.ts'
import { cleanEnv } from '../workshop/runtime.ts'
import { fakeReview } from './fake-review.ts'
import { blindReport } from './probe.ts'

const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-workflow-')))
const games=join(root,'games'), review='https://example.org/review'
const testHome=join(root,'stage-account'), officialHome=join(root,'prod-account')
const calls=join(root,'calls.log'), turns=join(root,'turns.log'), rooms=join(root,'room-checks.log')
const env={
  PATH:root+':/usr/bin:/bin', HOME:join(root,'home'), TMPDIR:join(root,'tmp'), CODEX_HOME:join(root,'home'),
  LANG:process.env.LANG, CONTENT_RSI_V4_BROWSER:process.env.CONTENT_RSI_V4_BROWSER,
  CONTENT_RSI_V4_GAMES_DIR:games, CONTENT_RSI_V4_LOOPIT_BIN:join(root,'loopit'),
  CONTENT_RSI_V4_STAGING_HOME:testHome, CONTENT_RSI_V4_PROD_HOME:officialHome, CONTENT_RSI_V4_REVIEW_WAIT_MS:'0',
  CONTENT_RSI_V4_ROOM_CHECK:join(root,'check-room.cjs'),
  // The mock sessions stand in for the viewer and only check its binding. A stand-in broker answers make's probe.
  CONTENT_RSI_V4_REVIEW_PROFILE:join(root,'review-profile'),
}
function installMocks(){
  for(const dir of [testHome,officialHome,env.HOME,env.TMPDIR])mkdirSync(dir)
  // Keep the actual developer's CLI directories and login profiles out of PATH
  // and HOME. Only pnpm's package cache is shared by the isolated builds.
  const pnpm=process.env.PATH!.split(delimiter).map(p=>join(p,'pnpm')).find(existsSync)
  assert.ok(pnpm,'需要 pnpm')
  const store=execFileSync(pnpm,['store','path'],{encoding:'utf8',env:{...cleanEnv(),npm_config_userconfig:'/dev/null'}}).trim()
  symlinkSync(dirname(store),join(root,'store'))
  symlinkSync(realpathSync(pnpm),join(root,'real-pnpm'))
  symlinkSync(process.execPath,join(root,'node'))
  writeFileSync(join(root,'pnpm'),`#!/bin/sh
export npm_config_store_dir="$(dirname "$0")/store"
exec "$(dirname "$0")/real-pnpm" "$@"
`,{mode:0o700})
  const scripts=join(env.HOME,'.codex/skills/claude-control-hub/scripts')
  mkdirSync(scripts,{recursive:true})
  writeFileSync(join(scripts,'hub.mjs'),`
import {mockOpus} from ${JSON.stringify(new URL('./probe.ts',import.meta.url).href)}
await mockOpus(${JSON.stringify(review)},${JSON.stringify(root)})
`)
  writeFileSync(join(root,'codex'),`#!${process.execPath} --experimental-strip-types
import(${JSON.stringify(new URL('./probe.ts',import.meta.url).href)}).then(({mockCodex})=>mockCodex())
`,{mode:0o700})
  // Stands in for the Creator toolkit script. It only runs on the installed acceptance copy.
  writeFileSync(env.CONTENT_RSI_V4_ROOM_CHECK,`const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const args=process.argv.slice(2)
assert.equal(args[0],'--workspace')
assert.equal(fs.realpathSync(process.cwd()),fs.realpathSync(args[1]))
for(const part of ['server/node_modules','dist/index.html','server/game.ts'])assert.ok(fs.existsSync(path.join(args[1],part)),part)
fs.appendFileSync(__dirname+'/room-checks.log',args[1]+'\\n')
console.log('TWO-PLAYER CHECK PASSED')
`)
  writeFileSync(env.CONTENT_RSI_V4_LOOPIT_BIN,`#!${process.execPath}
const fs=require('node:fs'),assert=require('node:assert/strict')
const [cmd,...args]=process.argv.slice(2)
const account=process.env.LOOPIT_HOME
assert.ok([__dirname+'/stage-account',__dirname+'/prod-account'].includes(account))
const projectId=account.split('/').pop(), task=projectId+'-task'
fs.appendFileSync(__dirname+'/calls.log',projectId+' '+cmd+'\\n')
const project='.loopit/local/project.json', delivery='.loopit/local/delivery.json', dock='.loopit/deploy-dock.json'
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data))
const link=base_task_id=>write(project,{project_id:projectId,base_task_id})
assert.equal(args[args.indexOf('--workspace')+1],process.cwd())
if(cmd!=='link' && cmd!=='release-status'){
  assert.equal(fs.readFileSync(account+'/workspace','utf8'),process.cwd())
  assert.equal(read(project).project_id,projectId)
}
if(cmd==='deploy-dock'||cmd==='publish')assert.equal(read(delivery).task_id,task)
if(cmd==='link'){
  assert.equal(args[args.indexOf('--new')+1],'Tap Together')
  assert.ok(fs.existsSync('dist/index.html'))
  assert.ok(fs.existsSync('backend/src/handler.ts'))
  fs.writeFileSync(account+'/workspace',process.cwd(),{flag:'wx'})
  fs.mkdirSync('.loopit/local',{recursive:true})
  link(null)
}else if(cmd==='deploy-colyseus'){
  write(delivery,{task_id:task})
  console.log(JSON.stringify({schemaVersion:1,kind:'game.colyseus',status:'registered',projectId,deployment:{deployed:true,projectId,taskId:task}}))
}else if(cmd==='deploy-dock'){
  const deployment={deployed:true,projectId,taskId:task,provider:'supabase',
    functionUrl:'https://example.org/functions/v1/'+projectId,healthFingerprint:'fixture-'+task}
  write(dock,{result:deployment})
  console.log(JSON.stringify({schemaVersion:1,kind:'game.dock',status:'ready',projectId,deployment}))
}else if(cmd==='publish'){
  const edge=read(dock).result
  assert.equal(edge.projectId,projectId)
  assert.equal(edge.taskId,task)
  write('dist/dock-binding.json',{schemaVersion:1,projectId,formal:{functionUrl:edge.functionUrl}})
  link(task)
  fs.unlinkSync(delivery)
  console.log(JSON.stringify({kind:'game.publication',status:'published',projectId,task_id:task}))
}else if(cmd==='release'||cmd==='release-status'){
  if(cmd==='release'){
    assert.equal(read(project).base_task_id,task)
    assert.equal(args[args.indexOf('--description')+1],'Tap to score with friends.')
    // Both accounts upload the one pinned AI cover.
    const png=fs.readFileSync(args[args.indexOf('--cover')+1])
    assert.equal(png.readUInt32BE(16),1024)
    assert.equal(png.readUInt32BE(20),1536)
    const home=${JSON.stringify(games)}+'/'+fs.readdirSync(${JSON.stringify(games)}).find(n=>n.startsWith('game_'))
    const pin=JSON.parse(fs.readFileSync(home+'/releases/cover.json','utf8'))
    assert.equal(require('node:crypto').createHash('sha256').update(png).digest('hex'),pin.digest)
    fs.writeFileSync(account+'/submitted',task,{flag:'wx'})
    // The platform accepted staging, but the network dropped its reply.
    if(projectId==='stage-account')process.exit(7)
  }else{
    assert.equal(args[args.indexOf('--project')+1],projectId)
    assert.equal(fs.readFileSync(account+'/submitted','utf8'),task)
  }
  console.log(JSON.stringify([{projectId,status:'live',publication:{state:'live',task_id:task,visibility:'public',build_id:'build-1'}}]))
}else process.exit(9)
`,{mode:0o700})
}
function start(...args:string[]){
  const result=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),...args],{
    env,stdio:['ignore','pipe','inherit'],encoding:'utf8'
  })
  if(result.error)throw result.error
  return result
}
function cli(expectedExit:number,...args:string[]){
  const result=start(...args)
  assert.equal(result.status,expectedExit,args.join(' ')+'\n'+result.stdout)
  return JSON.parse(result.stdout)
}
const ledger=(id:string)=>JSON.parse(readFileSync(join(games,id,'game.json'),'utf8'))
let viewer:{stop:()=>void}|undefined
try{
  installMocks()
  viewer=fakeReview(env.CONTENT_RSI_V4_REVIEW_PROFILE,join(root,'probe.json'))
  // The machine dies in round one, the connection drops during integration and Ctrl+C
  // stops the repair. Each time `resume` continues the same game in the same
  // session and workspace, until the repair passes the real checks.
  writeFileSync(join(root,'interrupts'),'create kill\nintegrate drop\nrepair sigint\n')
  // The recorded --blind carries through every resume below.
  const crashed=start('make',review,'--local-only','--blind')
  assert.equal(crashed.signal,'SIGKILL')
  const [gameId,...others]=readdirSync(games)
  assert.deepEqual(others,[])
  const home=join(games,gameId)
  const session=ledger(gameId).threadId
  assert.ok(session && existsSync(join(home,'.writer')))
  const draftStatus=cli(0,'status',gameId)
  assert.equal(draftStatus.status,'creating')
  assert.equal(draftStatus.resume,'npm run -s v4 -- resume '+gameId)
  const dropped=cli(1,'resume',gameId)
  assert.equal(dropped.status,'blocked')
  assert.equal(dropped.repairs,0)
  assert.equal(dropped.resume,'npm run -s v4 -- resume '+gameId)
  assert.ok(!existsSync(join(home,'.writer')))
  const original=digestSource(join(home,'prototype'))
  assert.equal(ledger(gameId).prototype.digest,original)
  const stopped=cli(130,'resume',gameId)
  assert.equal(stopped.status,'interrupted')
  assert.equal(stopped.repairs,1)
  assert.equal(stopped.resume,'npm run -s v4 -- resume '+gameId)
  const game=cli(0,'resume',gameId)
  assert.equal(game.gameId,gameId)
  assert.equal(game.status,'ready')
  assert.equal(game.repairs,1)
  // The copy the repair started from is still there, before the action was fixed.
  assert.deepEqual(game.snapshots,['repair-1'])
  assert.notEqual(digestSource(join(home,'snapshots','repair-1','loopit')),game.current.digest)
  assert.equal(game.threadId,session)
  assert.equal(game.publication,'local-only')
  assert.equal(game.localOnly,true)
  assert.equal(game.current.digest,digestSource(join(home,'current')))
  assert.deepEqual(readdirSync(games),[gameId])
  const history=readFileSync(turns,'utf8')
  // After integration a new session was given the running game copy, and the original
  // session read its report before the first check. Neither is repeated by resume.
  assert.deepEqual(history.trim().split('\n'),['create kill','create','integrate drop','integrate','blind','reply','repair sigint','repair'])
  assert.equal(readFileSync(join(root,'interrupts'),'utf8'),'')
  // A delivered local game has nothing left to resume: no new turn, no release.
  assert.equal(cli(0,'resume',gameId).publication,'local-only')
  assert.equal(readFileSync(turns,'utf8'),history)
  assert.ok(!existsSync(calls))
  assert.ok(!existsSync(join(home,'releases','cover.json')))
  assert.equal(ledger(gameId).current.digest,game.current.digest)
  // Both full checks pass the room check and seat two clients in one room. Only the repaired
  // build records the first core action after a real touch on the marked button.
  assert.equal(readFileSync(rooms,'utf8').trim().split('\n').length,2)
  assert.deepEqual(game.acceptance.evidence,{core:'verified',action:'tap',steps:1})
  assert.ok(game.acceptance.tool.includes('首个核心操作'))
  assert.ok(game.acceptance.tool.includes('双端独立进入同一房间'))
  const events=readFileSync(join(home,'runs',ledger(gameId).run.runId,'events.jsonl'),'utf8')
  // Frames seen before the crash count toward round one's viewing record.
  assert.match(events,/首轮看到测评画面 2 张，连续播放 0:00 \/ 全长 0:12/)
  assert.match(events,/盲玩报告已保存，交给原会话处理/)
  assert.match(events,/原会话按盲玩反馈改动了作品，接着验收/)
  assert.equal(game.blind.status,'played')
  assert.equal(game.blind.thread,'33333333-3333-3333-3333-333333333333')
  assert.equal(game.blind.changed,true)
  assert.equal(readFileSync(game.blind.report,'utf8'),blindReport)
  assert.match(readFileSync(join(home,'current','README.md'),'utf8'),/Blind play: the counter now explains itself\./)
  assert.match(events,/两个独立客户端同在房间/)
  assert.match(events,/首个核心操作回放通过/)
  assert.equal(readFileSync(join(home,'current','src/events.ts'),'utf8'),readFileSync(join(repo,'method/foundation/1214/src/events.ts'),'utf8'))
  console.log('首轮崩溃、接入断线和返修中断后，按编号续作仍在同一会话完成原型、接入和一次返修。接入后新会话试玩临时副本上运行的真实游戏，报告交原会话处理后再验收。首次验收恢复底座文件、双端同房，首个核心操作未证实后返修，复验回放通过。再次续作不重做也不发布')

  const project=join(home,'work','loopit')
  for(const cwd of [project,join(project,'server')]){
    execFileSync('pnpm',['install','--offline','--frozen-lockfile','--ignore-scripts'],{cwd,env:{...env,CI:'true'}})
  }
  await Promise.all([checkSharedScene(project,env.HOME), checkNicknames(project,env.HOME)])

  const interrupted=cli(1,'publish',game.gameId)
  assert.equal(interrupted.publication,'incomplete')
  assert.equal(interrupted.status,'ready')
  assert.equal(interrupted.releases.staging?.status,'unknown',interrupted.problem)
  assert.equal(interrupted.releases.prod,null)
  const pending=cli(0,'status',game.gameId)
  assert.equal(pending.current.digest,game.current.digest)
  assert.equal(pending.localOnly,true)
  assert.equal(pending.cover.source,'ai')
  assert.equal(readFileSync(turns,'utf8'),history+'cover\n')
  assert.deepEqual(readFileSync(calls,'utf8').trim().split('\n'),[
    'stage-account link','stage-account deploy-colyseus','stage-account deploy-dock','stage-account publish','stage-account release'
  ])
  const completed=cli(0,'publish',game.gameId)
  assert.equal(completed.publication,'live')
  assert.equal(completed.localOnly,false)
  assert.equal(cli(0,'status',gameId).localOnly,false)
  const {staging,prod}=completed.releases
  assert.equal(staging.coverDigest,prod.coverDigest)
  assert.equal(staging.coverDigest,pending.cover.digest)
  for(const receipt of [staging,prod]){
    assert.equal(receipt.digest,game.current.digest)
    assert.equal(receipt.taskId,receipt.projectId+'-task')
    assert.equal(receipt.status,'live')
    assert.equal(receipt.dock,'bound')
    assert.equal(receipt.step,'release-status')
  }
  const published=readFileSync(calls,'utf8')
  assert.deepEqual(published.trim().split('\n'),['stage-account','prod-account'].flatMap(account=>
    ['link','deploy-colyseus','deploy-dock','publish','release','release-status'].map(op=>account+' '+op)))
  assert.equal(cli(0,'publish',game.gameId).publication,'live')
  assert.equal(readFileSync(calls,'utf8'),published)
  assert.equal(readFileSync(turns,'utf8'),history+'cover\n')
  assert.equal(digestSource(join(home,'current')),game.current.digest)
  assert.equal(digestSource(join(home,'prototype')),original)
  console.log('实机截图、模拟绘制封面和模拟双号发布通过，封面只画一次，断网后查原任务再发正式号，重复执行未重发、未重做')
  // 放在最后：封面截图要在新副本启动后立刻进行，前面不插入耗时步骤。
  checkQa(project,env)
}finally{
  viewer?.stop()
  rmSync(root,{recursive:true,force:true})
}
