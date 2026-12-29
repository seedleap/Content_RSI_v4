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
import { putMaterial } from './material-kit.ts'
import { blindReport } from './probe.ts'

const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-workflow-')))
const games=join(root,'games'), review='https://example.org/review'
const testHome=join(root,'stage-account'), officialHome=join(root,'prod-account')
const calls=join(root,'calls.log'), turns=join(root,'turns.log'), rooms=join(root,'room-checks.log'), docks=join(root,'dock-checks.log')
const env={
  PATH:root+':/usr/bin:/bin', HOME:join(root,'home'), TMPDIR:join(root,'tmp'), CODEX_HOME:join(root,'home'),
  LANG:process.env.LANG, CONTENT_RSI_V4_BROWSER:process.env.CONTENT_RSI_V4_BROWSER,
  CONTENT_RSI_V4_GAMES_DIR:games, CONTENT_RSI_V4_LOOPIT_BIN:join(root,'loopit'),
  CONTENT_RSI_V4_EXPLORE_TOOL:join(root,'missing.py'),
  CONTENT_RSI_V4_STAGING_HOME:testHome, CONTENT_RSI_V4_PROD_HOME:officialHome, CONTENT_RSI_V4_REVIEW_WAIT_MS:'0',
  CONTENT_RSI_V4_ROOM_CHECK:join(root,'check-room.cjs'), CONTENT_RSI_V4_DOCK_CHECK:join(root,'local-publisher.mjs'),
  // The link is already a material, as the first step leaves it. Nothing may start a browser after that.
  CONTENT_RSI_V4_REVIEW_CHROME:join(root,'no-chrome'),
  CONTENT_RSI_V4_MATERIALS_DIR:join(root,'materials'),
  CONTENT_RSI_V4_QUEUE_TICK_MS:'300',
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
# 发布时的构建。沿用测试结果的那次会关掉 prebuild。
[ "$1 $2" = "run build" ] && echo "prebuild=\${npm_config_enable_pre_post_scripts:-true}" >> "$(dirname "$0")/release-builds.log"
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
  // Stands in for Creator's type check of backend/. The first game's first check finds a wrong type.
  writeFileSync(join(root,'deno'),'#!/bin/sh\nexit 0\n',{mode:0o700})
  writeFileSync(env.CONTENT_RSI_V4_DOCK_CHECK,`import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {appendFileSync,existsSync,readFileSync} from 'node:fs'
export async function deployDock(dir,env,request){
  assert.ok(existsSync(dir+'/backend/src/handler.ts') && !existsSync(dir+'/node_modules'))
  execFileSync('deno',['check'])
  const log=${JSON.stringify(docks)}
  appendFileSync(log,dir+'\\n')
  if(readFileSync(log,'utf8').trim().split('\\n').length===1)
    throw new Error("Dock backend type-check failed:\\nTS2322 [ERROR]: Type 'string' is not assignable to type 'number'.\\n    at file:///tmp/stage/demo/src/extend.ts:6:1")
  await request(env.SUPABASE_DEPLOY_URL)
}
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
  require('node:child_process').execFileSync('deno',['check'])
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
    assert.equal(args[args.indexOf('--allow-remix')+1],'true')
    assert.equal(args[args.indexOf('--description')+1],'Tap to score with friends.')
    // Both accounts upload the one pinned AI cover.
    const png=fs.readFileSync(args[args.indexOf('--cover')+1])
    assert.equal(png.readUInt32BE(16),1024)
    assert.equal(png.readUInt32BE(20),1536)
    const home=${JSON.stringify(games)}+'/'+fs.readdirSync(${JSON.stringify(games)}).find(n=>n.startsWith('game_'))
    const pin=JSON.parse(fs.readFileSync(home+'/releases/cover.json','utf8'))
    assert.equal(require('node:crypto').createHash('sha256').update(png).digest('hex'),pin.digest)
    fs.writeFileSync(account+'/submitted',task,{flag:'wx'})
    // The platform accepted the first release, but the network dropped its reply.
    if(fs.readFileSync(__dirname+'/calls.log','utf8').match(/ release$/gm).length===1)process.exit(7)
  }else{
    assert.equal(args[args.indexOf('--project')+1],projectId)
    assert.equal(fs.readFileSync(account+'/submitted','utf8'),task)
  }
  console.log(JSON.stringify([{projectId,status:'live',publication:{state:'live',task_id:task,visibility:'public',allow_remix:true,build_id:'build-1'}}]))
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
// 工坊自己的记录在 .queue/ 下，不算作品。
const library=()=>readdirSync(games).filter(id=>!id.startsWith('.'))
const ledger=(id:string)=>JSON.parse(readFileSync(join(games,id,'game.json'),'utf8'))
// 单款全程，从首轮崩溃续作到先发测试号、再转正式号。
async function single(){
  // The machine dies in round one, the connection drops during integration and Ctrl+C
  // stops the repair. Each time `resume` continues the same game in the same
  // session and workspace, until the repair passes the real checks.
  writeFileSync(join(root,'interrupts'),'create kill\nintegrate drop\nrepair sigint\n')
  // The video is not a game, so round one gets the other prompt. No resume asks again.
  writeFileSync(join(root,'kind'),'non-game')
  // The recorded --blind carries through every resume below.
  const crashed=start('make',review,'--local-only','--blind','--no-iap')
  assert.equal(crashed.signal,'SIGKILL')
  const [gameId,...others]=library()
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
  // 首次验收没过的现场：两台手机的截图和当时的状态，工坊和制作会话各一份。
  const scene=join(home,'runs',readdirSync(join(home,'runs'))[0],'failed-1')
  for(const file of ['summary.md','play.log','play-fail-1.jpg','play-fail-2.jpg']){
    assert.ok(existsSync(join(scene,file)),file)
    assert.ok(existsSync(join(home,'work/loopit/.screenshots/failed-1',file)),file)
  }
  assert.match(readFileSync(join(scene,'summary.md'),'utf8'),/首个核心操作回放未通过/)
  // 后端类型错误不拦后面的检查，和回放的问题一起交给同一次返修。
  assert.match(readFileSync(join(scene,'summary.md'),'utf8'),/backend\/src\/extend\.ts:6 TS2322 /)
  assert.ok(existsSync(join(home,'work/loopit/.screenshots/failed-1/dock.log')))
  assert.match(readFileSync(join(scene,'play.log'),'utf8'),/手机 2 \{"live":true/)
  // The copy the repair started from is still there, before the action was fixed.
  assert.deepEqual(game.snapshots,['repair-1'])
  assert.notEqual(digestSource(join(home,'snapshots','repair-1','loopit')),game.current.digest)
  assert.equal(game.threadId,session)
  assert.equal(game.publication,'local-only')
  assert.equal(game.localOnly,true)
  assert.deepEqual(game.videoKind,{kind:'non-game',by:'agent',reason:'fixture'})
  assert.equal(game.current.digest,digestSource(join(home,'current')))
  assert.deepEqual(library(),[gameId])
  const history=readFileSync(turns,'utf8')
  // After integration a new session was given the running game copy, and the original
  // session read its report before the first check. Neither is repeated by resume.
  assert.deepEqual(history.trim().split('\n'),['kind','create kill','create','integrate drop','integrate','blind','reply','repair sigint','repair'])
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
  assert.deepEqual(game.acceptance.evidence,{core:'verified',action:'tap',steps:1,share:'verified',dock:'verified'})
  assert.equal(readFileSync(docks,'utf8').trim().split('\n').length,2)
  assert.ok(game.acceptance.tool.includes('首个核心操作'))
  assert.ok(game.acceptance.tool.includes('云存档类型检查'))
  assert.ok(game.acceptance.tool.includes('未登录分享页的启动、同房、互见和操作'))
  assert.ok(game.acceptance.tool.includes('双端独立进入同一房间'))
  const events=readFileSync(join(home,'runs',ledger(gameId).run.runId,'events.jsonl'),'utf8')
  // Round one worked from the prepared pictures and nothing went back to the site.
  assert.doesNotMatch(events,/看到测评画面/)
  assert.ok(!existsSync(join(home,'runs',ledger(gameId).run.runId,'review.jsonl')))
  assert.deepEqual(ledger(gameId).material.files,['reference','reference.json'])
  assert.match(events,/盲玩报告已保存，交给原会话处理/)
  assert.match(events,/原会话按盲玩反馈改动了作品，接着验收/)
  assert.equal(game.blind.status,'played')
  assert.equal(game.blind.thread,'33333333-3333-3333-3333-333333333333')
  assert.equal(game.blind.changed,true)
  assert.equal(readFileSync(game.blind.report,'utf8'),blindReport)
  assert.match(readFileSync(join(home,'current','README.md'),'utf8'),/Blind play: the counter now explains itself\./)
  assert.match(events,/两个独立客户端同在房间/)
  assert.match(events,/首个核心操作回放通过/)
  assert.match(events,/share 通过/)
  assert.equal(readFileSync(join(home,'current','src/events.ts'),'utf8'),readFileSync(join(repo,'method/foundation/1214/src/events.ts'),'utf8'))
  console.log('首轮崩溃、接入断线和返修中断后，按编号续作仍在同一会话完成原型、接入和一次返修。接入后新会话试玩临时副本上运行的真实游戏，报告交原会话处理后再验收。首次验收恢复底座文件、双端同房，首个核心操作未证实后返修，复验回放通过。再次续作不重做也不发布')

  const project=join(home,'work','loopit')
  for(const cwd of [project,join(project,'server')]){
    execFileSync('pnpm',['install','--offline','--frozen-lockfile','--ignore-scripts'],{cwd,env:{...env,CI:'true'}})
  }
  await Promise.all([checkSharedScene(project,env.HOME), checkNicknames(project,env.HOME)])

  const interrupted=cli(1,'publish',game.gameId,'--staging-only')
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
  const checked=cli(0,'publish',game.gameId)
  assert.deepEqual([checked.publication,checked.localOnly],['staging-live',false])
  const completed=cli(0,'publish',game.gameId,'--prod')
  assert.equal(completed.publication,'live')
  assert.deepEqual(readFileSync(join(root,'release-builds.log'),'utf8').trim().split('\n').slice(-2),['prebuild=true','prebuild=false'])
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
  const steps=(account:string)=>['link','deploy-colyseus','deploy-dock','publish','release','release-status'].map(op=>account+' '+op)
  // 转正式号前再核对一次测试号。
  assert.deepEqual(published.trim().split('\n'),[...steps('stage-account'),'stage-account release-status',...steps('prod-account')])
  assert.equal(cli(0,'publish',game.gameId).publication,'live')
  assert.equal(readFileSync(calls,'utf8'),published)
  assert.equal(readFileSync(turns,'utf8'),history+'cover\n')
  assert.equal(digestSource(join(home,'current')),game.current.digest)
  assert.equal(digestSource(join(home,'prototype')),original)
  console.log('实机截图、模拟绘制封面和模拟发布通过，封面只画一次，测试号断网后只查原任务，转正式号时沿用测试结果，重复执行未重发、未重做')
  // 放在最后：封面截图要在新副本启动后立刻进行，前面不插入耗时步骤。
  checkQa(project,env)
}

// 批量队列用同一套替身：真实底座的构建、验收和截图，签收后由队列直接发正式号。模拟平台收下提交，
// 但回应丢失，队列不得重发，要停下来交给人。人工核对原任务后，队列自己认出已公开。全程不碰测试号。
async function queued(){
  for(const id of library())rmSync(join(games,id),{recursive:true,force:true})
  for(const account of [testHome,officialHome])for(const file of ['submitted','workspace'])rmSync(join(account,file),{force:true})
  for(const file of [calls,turns,join(root,'interrupts'),join(root,'release-builds.log')])writeFileSync(file,'')
  writeFileSync(join(root,'kind'),'game')
  assert.equal(cli(0,'queue','add',review).added,1)
  const {pid}=cli(0,'queue','run','--detach','--memory','4','--load','1000')
  try{
    const entry=async(state:string)=>{
      for(const end=Date.now()+240000;;await new Promise(done=>setTimeout(done,500))){
        const item=JSON.parse(readFileSync(join(games,'.queue/items/0001.json'),'utf8'))
        if(item.state===state)return item
        assert.ok(!['failed','dropped'].includes(item.state) && Date.now()<end,JSON.stringify(item)+readFileSync(join(games,'.queue/queue.log'),'utf8'))
      }
    }
    const held=await entry('held')
    assert.match(held.problem,/队列不会重发/)
    assert.ok(held.turns.create>=0 && held.turns.integrate>=0 && held.late===0)
    assert.deepEqual(library(),[held.gameId])
    const queued=cli(0,'status',held.gameId)
    assert.deepEqual([queued.status,queued.localOnly,queued.publication],['ready',false,'incomplete'])
    assert.equal(queued.acceptance.evidence.core,'verified')
    // 默认开启内购：样例商店随真实底座通过构建和验收，真实扣币仍列为未验证。
    assert.equal(queued.iap,true)
    assert.equal(queued.videoKind.kind,'game')
    assert.equal(readFileSync(turns,'utf8').split('\n').filter(line=>line==='kind').length,1)
    assert.ok(queued.acceptance.unverified.includes('真实扣币和到账'))
    assert.match(readFileSync(join(games,held.gameId,'current/public/commerce.json'),'utf8'),/"enabled": true/)
    assert.ok(!existsSync(join(games,held.gameId,'work/loopit/node_modules')),'签收后清掉依赖')
    const sent=readFileSync(calls,'utf8')
    assert.equal(sent.split('\n').filter(line=>line==='prod-account release').length,1)
    await new Promise(done=>setTimeout(done,1500))
    assert.equal(readFileSync(calls,'utf8'),sent)
    assert.equal(cli(0,'publish',held.gameId).publication,'live')
    await entry('live')
    assert.equal(cli(0,'queue','status').counts.live,1)
    assert.equal(readFileSync(join(root,'release-builds.log'),'utf8').trim(),'prebuild=true')
    assert.equal(readFileSync(calls,'utf8'),sent+'prod-account release-status\n')
    assert.ok(!sent.includes('stage-account'))
  }finally{ process.kill(pid,'SIGTERM') }
  console.log('批量队列用真实底座完成制作、验收、截图和模拟发布。直接发正式号，不碰测试号。提交结果不明时没有重发，人工核对后自动认出已公开')
}

// 一步到位用同一套替身和真实底座：首轮断线后续作，验收未通过返修一次，再走真实构建、同房和触控回放。
function merged(){
  for(const id of library())rmSync(join(games,id),{recursive:true,force:true})
  for(const file of [calls,turns,rooms])writeFileSync(file,'')
  writeFileSync(join(root,'interrupts'),'create drop\n')
  const dropped=cli(1,'make',review,'--merged','--local-only')
  assert.deepEqual([dropped.status,dropped.resume],['blocked','npm run -s v4 -- resume '+dropped.gameId])
  const game=cli(0,'resume',dropped.gameId), home=join(games,game.gameId)
  assert.deepEqual([game.status,game.merged,game.iap,game.repairs,game.publication],['ready',true,true,1,'local-only'])
  assert.deepEqual(game.snapshots,['repair-1'])
  assert.deepEqual(game.acceptance.evidence,{core:'verified',action:'tap',steps:1,share:'verified',dock:'verified'})
  assert.ok(game.acceptance.tool.includes('双端独立进入同一房间'))
  assert.deepEqual(readFileSync(turns,'utf8').trim().split('\n'),['create drop','create','repair'])
  assert.equal(readFileSync(rooms,'utf8').trim().split('\n').length,2)
  assert.equal(game.current.digest,digestSource(join(home,'current')))
  assert.equal(ledger(game.gameId).prototype.digest,digestSource(join(home,'prototype')))
  assert.ok(existsSync(join(home,'prototype/loopit/INTEGRATION.md')))
  assert.equal(readFileSync(calls,'utf8'),'')
  console.log('一步到位：首轮断线后在原会话续作，没有接入回合，真实底座验收后返修一次并通过回放')
}

// 不带参数时三段依次运行，也可以只跑 single、merged 或 queue。
const only=process.argv[2]
try{
  assert.ok([undefined,'single','merged','queue'].includes(only))
  mkdirSync(games)
  installMocks()
  writeFileSync(join(root,'kind'),'game')
  putMaterial(join(root,'materials'),review)
  if(!only || only==='single')await single()
  if(!only || only==='merged')merged()
  if(!only || only==='queue')await queued()
}finally{
  rmSync(root,{recursive:true,force:true})
}
