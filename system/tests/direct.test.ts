import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'
import { canCreate, local, make, sync } from '../../method/loopit-create/base.ts'
import { creator, withRoomDependencies, type Call } from '../../method/loopit-create/mcp.ts'
import { publish } from '../../method/loopit-create/publish.ts'
import { readJSON, repo, sha, writeJSON } from '../workshop/files.ts'
import { project, type Json } from '../release/loopit.ts'

function directory(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'v4-create-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return root
}
const task='2123456789123456789'
const pid='original-project'
const link={project_id:pid,base_task_id:null}
const read=(dir:string,file:string)=>readFileSync(join(dir,file),'utf8')

test('prompt only, optional video, independent of factory and tool login',t=>{
  const root=directory(t), dir=join(root,'works here'), run=join(repo,'method/loopit-create/run.ts')
  const enter=(...args:string[])=>JSON.parse(execFileSync(process.execPath,['--experimental-strip-types',run,'make',...args],
    {encoding:'utf8',env:{...process.env,PATH:''}}))
  assert.equal(enter(dir,'钓鱼 🎣').prompt,'钓鱼 🎣')
  assert.equal(canCreate(dir),true)
  assert.ok(existsSync(join(dir,'src/renderQuality.ts')))
  assert.ok(existsSync(join(dir,'qa/own/perf.mjs')))
  assert.throws(()=>make(dir,'other'),/空目录/)
  const video=join(repo,'system/tests/fixtures/review.mp4')
  const result=enter(join(root,'next'),'视频与创意','--video',video)
  assert.equal(result.reference.video,video)
  assert.equal(result.prompt,'视频与创意')
  assert.equal(existsSync(join(root,'next','review.mp4')),false)
})

test('publish stops before Creator when the share page check cannot run or fails',t=>{
  const root=directory(t), dir=join(root,'game'), run=join(repo,'method/loopit-create/run.ts')
  make(dir,'a game')
  // No Creator toolkit exists under this HOME, so reaching it would fail with another message.
  const attempt=()=>spawnSync(process.execPath,['--experimental-strip-types',run,'publish',dir],{encoding:'utf8',env:{HOME:root,PATH:''}})
  const bare=attempt()
  assert.equal(bare.status,1)
  assert.match(bare.stderr,/先在游戏目录和 server\/ 里运行 pnpm install/)
  for(const folder of ['node_modules','server/node_modules'])mkdirSync(join(dir,folder))
  const broken=attempt()
  assert.equal(broken.status,1)
  assert.match(broken.stderr,/未登录分享页自测未通过，不能公开/)
})

test('canvas view handles the first empty snapshot, filters seats and repairs the original example',async t=>{
  const dir=directory(t)
  make(dir,'drag',undefined,true)
  const path=join(dir,'src/view.ts')
  const {toView}=await import(pathToFileURL(path).href)
  assert.deepEqual(toView(undefined,'nobody'),{progress:'ready',receipt:0})
  assert.equal(toView({details:new Map([['me',{receipt:'7'}],['other',{receipt:'5'}]])},'me').receipt,7)
  const fixed=readFileSync(path,'utf8')
  const original=fixed.replace(/  \/\/ Creator also calls.*\n/,'').replace('room?.details','room.details')
  writeFileSync(path,original)
  assert.deepEqual(sync(dir).updated,['src/view.ts'])
  assert.equal(readFileSync(path,'utf8'),fixed)
  writeFileSync(path,fixed+'\n// custom')
  assert.deepEqual(sync(dir).updated,[])
})

test('sync refreshes pristine files, preserves customized gameplay and reports real overlap',t=>{
  const root=directory(t)
  make(root,'solo')
  const manifest=join(local(root),'create-base.json')
  const before=readJSON<Json>(manifest)
  const update='src/renderQuality.ts', custom='src/App.tsx'
  for(const file of [update,custom])before.files[file]=sha('old')
  writeJSON(manifest,before)
  writeFileSync(join(root,update),'old')
  writeFileSync(join(root,custom),'player assets')
  writeFileSync(join(root,'src/Game.tsx'),'gameplay')
  const saved=sync(root)
  assert.deepEqual(saved.updated,[update])
  assert.deepEqual(saved.merge,[custom])
  assert.match(read(root,update),/renderScale/)
  assert.equal(read(root,custom),'player assets')
  assert.equal(read(root,'src/Game.tsx'),'gameplay')
  assert.deepEqual(sync(root).merge,[custom])
  sync(root,false,[custom])
  assert.deepEqual(sync(root).merge,[])
  assert.equal(read(root,custom),'player assets')
  assert.throws(()=>sync(root,false,['../outside']),/相对文件名/)
  rmSync(manifest)
  assert.ok(sync(root).merge.includes('src/Game.tsx'))
  assert.equal(canCreate(root),false)
})

test('legacy conflict leaves the coupled pinned files together',t=>{
  const root=directory(t)
  make(root,'local')
  rmSync(join(local(root),'create-base.json'))
  writeFileSync(join(root,'src/useSession.ts'),'custom')
  rmSync(join(root,'src/events.ts'))
  const result=sync(root)
  assert.ok(result.merge.includes('src/events.ts') && result.merge.includes('src/useSession.ts'))
  assert.equal(read(root,'src/useSession.ts'),'custom')
  assert.equal(existsSync(join(root,'src/events.ts')),false)
})

test('prototype is read in place and its project binding is preserved',t=>{
  const root=directory(t), input=join(root,'index.html'), dest=join(root,'adapted')
  writeFileSync(input,'original')
  writeJSON(join(local(root),'project.json'),link)
  assert.equal(make(dest,'same',input).from,input)
  assert.equal(project(dest).projectId,pid)
  assert.equal(read(root,'index.html'),'original')
  assert.notEqual(read(dest,'index.html'),'original')
})

function setup(t:TestContext) {
  const dir=directory(t)
  make(dir,'a game')
  writeJSON(join(dir,'release.en.json'),{title:'Cloud Sea',description:'Land a fish.'})
  writeFileSync(join(dir,'README.md'),'Learn to fish.')
  const calls:string[]=[]
  const reply=(status:string)=>({projectId:pid,status,publication:{state:status,visibility:'public',task_id:task}})
  const call:Call=async (name,{workspace:w,...args})=>{
    calls.push(name)
    if(name==='link_project'){
      assert.equal(args.newProjectName,'Cloud Sea')
      writeJSON(join(local(w),'project.json'),link)
      return {linked:true,projectId:pid}
    }
    if(name.startsWith('deploy_')){
      assert.notEqual(dir,w)
      assert.equal(project(w).projectId,pid)
      writeJSON(join(local(w),'delivery.json'),{task_id:task})
      const deployment={projectId:pid,taskId:task,deployed:true,functionUrl:'test',healthFingerprint:'test'}
      return name==='deploy_dock'?{kind:'game.dock',status:'ready',projectId:pid,deployment}
        :{kind:'game.colyseus',status:'registered',projectId:pid,deployment}
    }
    if(name==='publish_game'){
      mkdirSync(join(w,'dist'),{recursive:true})
      writeJSON(join(w,'dist','dock-binding.json'),{schemaVersion:1,projectId:pid,formal:{functionUrl:'test'}})
      writeJSON(join(local(w),'project.json'),{...link,base_task_id:task})
      rmSync(join(local(w),'delivery.json'))
      return {kind:'game.publication',projectId:pid,status:'published',cdnUrl:'https://example.invalid/'}
    }
    if(name==='release_games'){
      assert.equal(args.games[0].workspace,dir)
      assert.equal(args.visibility,'public')
      assert.equal(args.games[0].description,'Land a fish.')
      return {results:[reply('in_review')]}
    }
    assert.equal(name,'get_release_status')
    return {games:[reply('live')]}
  }
  return {dir,call,calls,reply}
}

test('preview from a clean copy; promoting the same preview does not re-upload',async t=>{
  const {dir,call,calls}=setup(t)
  const secrets=['AGENTS.md','src/AGENTS.override.md','CLAUDE.md','src/.claude/context','src/.codex/local',
    'public/.env','public/credentials.json','reference.mp4','.loopit/local/brief.json','.lan/progress.json']
  mkdirSync(join(dir,'.lan'))
  for(const sub of ['.codex','.claude'])mkdirSync(join(dir,'src',sub))
  for(const file of secrets)writeFileSync(join(dir,file),'private')
  const inspected:Call=async(name,args)=>{
    if(name==='publish_game'){
      for(const file of secrets)assert.equal(existsSync(join(args.workspace,file)),false,file)
      assert.equal(read(args.workspace,'README.md'),'Learn to fish.')
    }
    return call(name,args)
  }
  assert.equal((await publish(dir,'preview',inspected)).status,'preview')
  assert.deepEqual(calls,['link_project','deploy_dock','deploy_colyseus','publish_game'])
  assert.equal(project(dir).taskId,task)
  for(const file of secrets)assert.equal(read(dir,file),'private')
  assert.equal((await publish(dir,'publish',call)).status,'in_review')
  assert.equal((await publish(dir,'status',call)).status,'live')
  assert.deepEqual(calls.slice(4),['release_games','get_release_status'])
})

test('an existing binding is never relinked and unknown is never reported as live',async t=>{
  const {dir,call,calls,reply}=setup(t)
  writeJSON(join(local(dir),'project.json'),link)
  const unknown:Call=async(name,args)=>{
    const r=await call(name,args)
    if(name==='release_games')return {results:[{...reply('live'),status:'unknown'}]}
    return r
  }
  assert.equal((await publish(dir,'publish',unknown)).status,'unknown')
  assert.deepEqual(calls,['deploy_dock','deploy_colyseus','publish_game','release_games','release_games'])
  await assert.rejects(publish(dir,'status',async()=>({games:[{...reply('live'),publication:{state:'live',task_id:'wrong'}}]})),/提交/)
})

test('reject a different backend delivery and resume the same project after repair',async t=>{
  const {dir,call,calls}=setup(t)
  await assert.rejects(publish(dir,'publish',async(name,args)=>{
    const result=await call(name,args)
    if(name==='deploy_colyseus')result.deployment.taskId='another'
    return result
  }),/交付号/)
  assert.equal(calls.includes('publish_game'),false)
  const resumed=await publish(dir,'publish',async(name,args)=>{
    if(name==='deploy_dock')assert.ok(existsSync(join(args.workspace,'.loopit/local/delivery.json')))
    return call(name,args)
  })
  assert.equal(resumed.status,'in_review')
  assert.equal(calls.filter(n=>n==='link_project').length,1)
})

test('lost link and publish responses never cause a blind second create or upload',async t=>{
  for(const step of ['link_project','publish_game']){
    const {dir,call,calls}=setup(t)
    await assert.rejects(publish(dir,'publish',async(name,args)=>{
      if(name===step)throw new Error('disconnected')
      return call(name,args)
    }),/disconnected/)
    const count=calls.length
    await assert.rejects(publish(dir,'publish',call),/原项目|未确认/)
    assert.equal(calls.length,count)
  }
})

test('recover a committed upload only from the original matching task and local receipt',async t=>{
  const {dir,call,calls}=setup(t)
  await assert.rejects(publish(dir,'publish',async(name,args)=>{
    const result=await call(name,args)
    if(name==='publish_game'){
      writeJSON(join(args.workspace,'.loopit/publish-game.json'),{result})
      throw new Error('reply lost')
    }
    return result
  }),/reply lost/)
  assert.equal(project(dir).taskId,undefined)
  assert.equal((await publish(dir,'publish',call)).status,'in_review')
  assert.equal(project(dir).taskId,task)
  assert.deepEqual(calls,['link_project','deploy_dock','deploy_colyseus','publish_game','release_games'])
})

test('install locked server dependencies in each isolated delivery before the room check',async t=>{
  const {dir,call,calls}=setup(t)
  const copies:string[]=[]
  const publishCall=withRoomDependencies(call,async (cmd,args,cwd,_signal,_log,options)=>{
    assert.equal(cmd,'pnpm')
    assert.deepEqual(args,['install','--frozen-lockfile','--prefer-offline'])
    assert.equal(options?.env?.CI,'true')
    assert.equal(options?.env?.LOOPIT_MCP_KEY,undefined)
    assert.ok(cwd.startsWith(join(local(dir),'upload-')))
    assert.ok(existsSync(join(cwd,'pnpm-lock.yaml')))
    copies.push(cwd)
    if(copies.length===1)throw new Error('install failed')
  })
  await assert.rejects(publish(dir,'preview',publishCall),/install failed/)
  assert.deepEqual(calls,['link_project','deploy_dock'])
  assert.equal((await publish(dir,'publish',publishCall)).status,'in_review')
  assert.equal(copies.length,2)
  assert.notEqual(copies[0],copies[1])
  assert.deepEqual(calls,['link_project','deploy_dock','deploy_dock','deploy_colyseus','publish_game','release_games'])
  assert.equal(existsSync(join(dir,'server/node_modules')),false)
})

test('official stdio protocol handles structured results, large task IDs and errors',async t=>{
  const bin=join(directory(t),'fake.mjs')
  writeFileSync(bin,`import {createInterface} from 'node:readline'
    for await(const line of createInterface({input:process.stdin})){
      const {id,method,params}=JSON.parse(line)
      if(!id)continue
      const result=method==='initialize'?{}:method==='tools/list'?{tools:[{name:'one'}]}:
        params.name==='fail'?{isError:true,content:[{text:'token=hidden'}]}:{structuredContent:{task:'${task}'}}
      console.log(JSON.stringify({id,result}))
    }`)
  await creator(async(call,list)=>{
    assert.deepEqual(await list(),['one'])
    assert.equal((await call('one',{})).task,task)
    await assert.rejects(call('fail',{}),e=>!String(e).includes('hidden'))
  },bin)
})
