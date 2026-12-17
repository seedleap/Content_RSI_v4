// Real build, phone browsers and local room. The two external CLIs are fixtures.
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { checkSharedScene } from './presence.ts'
import { repo, digestSource } from '../workshop/files.ts'
import { cleanEnv } from '../workshop/runtime.ts'

const root=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-workflow-')))
const games=join(root,'games'), links=join(root,'links.txt')
const urls=['first','broken','repaired'].map(name=>'https://example.org/'+name)
const testHome=join(root,'stage-account'), officialHome=join(root,'prod-account')
const calls=join(root,'calls.log'), turns=join(root,'turns.log')
const env={
  PATH:root+':/usr/bin:/bin', HOME:join(root,'home'), TMPDIR:join(root,'tmp'), CODEX_HOME:join(root,'home'),
  LANG:process.env.LANG, CONTENT_RSI_V4_BROWSER:process.env.CONTENT_RSI_V4_BROWSER,
  CONTENT_RSI_V4_GAMES_DIR:games, CONTENT_RSI_V4_LOOPIT_BIN:join(root,'loopit'),
  CONTENT_RSI_V4_STAGING_HOME:testHome, CONTENT_RSI_V4_PROD_HOME:officialHome, CONTENT_RSI_V4_REVIEW_WAIT_MS:'0'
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
  writeFileSync(links,urls.join('\n')+'\n')
  writeFileSync(join(root,'codex'),`#!${process.execPath} --experimental-strip-types
import(${JSON.stringify(new URL('./probe.ts',import.meta.url).href)}).then(({mockCodex})=>mockCodex(${JSON.stringify(urls)}))
`,{mode:0o700})
  writeFileSync(env.CONTENT_RSI_V4_LOOPIT_BIN,`#!${process.execPath}
const fs=require('node:fs'),assert=require('node:assert/strict')
const [cmd,...args]=process.argv.slice(2)
const account=process.env.LOOPIT_HOME
assert.ok([__dirname+'/stage-account',__dirname+'/prod-account'].includes(account))
const projectId=account.split('/').pop(), task=projectId+'-task'
fs.appendFileSync(__dirname+'/calls.log',projectId+' '+cmd+'\\n')
const link=base_task_id=>fs.writeFileSync('.loopit/local/project.json',JSON.stringify({project_id:projectId,base_task_id}))
if(cmd==='link'){
  assert.equal(args[args.indexOf('--new')+1],'Tap Together')
  assert.ok(fs.existsSync('dist/index.html'))
  fs.mkdirSync('.loopit/local',{recursive:true})
  link(null)
}else if(cmd==='publish'){
  link(task)
  console.log(JSON.stringify({task_id:task}))
}else if(cmd==='deploy-colyseus'){
  console.log(JSON.stringify({status:'ok'}))
}else if(cmd==='release'||cmd==='release-status'){
  if(cmd==='release'){
    assert.equal(args[args.indexOf('--description')+1],'Tap to score with friends.')
    const png=fs.readFileSync(args[args.indexOf('--cover')+1])
    assert.equal(png.readUInt32BE(16),1080)
    assert.equal(png.readUInt32BE(20),1920)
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
function cli(expectedExit:number,...args:string[]){
  const result=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),...args],{
    env,stdio:['ignore','pipe','inherit'],encoding:'utf8'
  })
  if(result.error)throw result.error
  assert.equal(result.status,expectedExit,args.join(' ')+'\n'+result.stdout)
  return result.stdout.trim().split('\n').map(line=>JSON.parse(line))
}
try{
  installMocks()
  const batch=cli(1,'make',links,'--local-only')
  assert.deepEqual(batch.map(g=>[g.status,g.repairs]),[['ready',0],['failed',1],['ready',1]],JSON.stringify(batch))
  const [first,broken,repaired]=batch
  assert.match(broken.problem,/firstAction/)
  assert.ok(!existsSync(join(games,broken.gameId,'current')))
  for(const g of [first,repaired]){
    assert.equal(g.publication,'local-only')
    assert.equal(g.current.digest,digestSource(join(games,g.gameId,'current')))
  }
  const history=readFileSync(turns,'utf8')
  assert.deepEqual(history.trim().split('\n'),[
    '0 create','0 integrate','1 create','1 integrate','1 repair','2 create','2 integrate','2 repair'
  ])
  assert.deepEqual(cli(0,'make',links).map(g=>g.status),['skipped','skipped','skipped'])
  assert.ok(!existsSync(calls))
  console.log('三款顺序制作通过，中间一款返修后仍失败，最后一款修复成功，重跑跳过重复链接')

  const home=join(games,first.gameId)
  const original=digestSource(join(home,'prototype'))
  const project=join(home,'work','loopit')
  for(const cwd of [project,join(project,'server')]){
    execFileSync('pnpm',['install','--offline','--frozen-lockfile','--ignore-scripts'],{cwd,env:{...env,CI:'true'}})
  }
  await checkSharedScene(project)

  const [interrupted]=cli(1,'publish',first.gameId)
  assert.equal(interrupted.publication,'incomplete')
  assert.equal(interrupted.status,'ready')
  assert.equal(interrupted.releases.staging?.status,'unknown',interrupted.problem)
  assert.equal(interrupted.releases.prod,null)
  assert.equal(cli(0,'status',first.gameId)[0].current.digest,first.current.digest)
  assert.deepEqual(readFileSync(calls,'utf8').trim().split('\n'),[
    'stage-account link','stage-account deploy-colyseus','stage-account publish','stage-account release'
  ])
  const [completed]=cli(0,'publish',first.gameId)
  assert.equal(completed.publication,'live')
  const {staging,prod}=completed.releases
  assert.equal(staging.coverDigest,prod.coverDigest)
  for(const receipt of [staging,prod]){
    assert.equal(receipt.digest,first.current.digest)
    assert.equal(receipt.status,'live')
    assert.equal(receipt.step,'release-status')
  }
  const published=readFileSync(calls,'utf8')
  assert.deepEqual(published.trim().split('\n'),['stage-account','prod-account'].flatMap(account=>
    ['link','deploy-colyseus','publish','release','release-status'].map(op=>account+' '+op)))
  assert.equal(cli(0,'publish',first.gameId)[0].publication,'live')
  assert.equal(readFileSync(calls,'utf8'),published)
  assert.equal(readFileSync(turns,'utf8'),history)
  assert.equal(digestSource(join(home,'current')),first.current.digest)
  assert.equal(digestSource(join(home,'prototype')),original)
  console.log('实机截图和模拟双号发布通过，断网后查原任务再发正式号，重复执行未重发、未重做')
}finally{
  rmSync(root,{recursive:true,force:true})
}
