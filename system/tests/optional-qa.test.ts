import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runSuites} from '../optional-qa.ts'
import {digestSource,repo} from '../workshop/files.ts'

function setup(t:TestContext,server=true){
  const root=mkdtempSync(join(tmpdir(),'optional qa '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const source=join(root,'work'),out=join(root,'evidence')
  mkdirSync(source)
  if(server){
    mkdirSync(join(source,'server'))
    for(const path of [source,join(source,'server')]){
      const pkg={name:'fixture',version:'1.0.0',private:true}
      writeFileSync(join(path,'package.json'),JSON.stringify(pkg))
      writeFileSync(join(path,'package-lock.json'),JSON.stringify({...pkg,lockfileVersion:3,packages:{'':pkg}}))
    }
    writeFileSync(join(source,'server/dev.mjs'),`
import {createServer} from 'node:http'
const ui=\`<!doctype html><meta name="viewport" content="width=device-width">
<div data-game-stage data-control-mode="live"><button data-lp-core="tap" style="width:144px;height:72px">Tap</button></div>
<script>
window[Symbol.for("seedleap.loopit.game-ready.v1")]=new Map([[document,{ready:true}]])
const send=event_type=>window.postToNative("a_loopit_project_event",{event_type,element_type:'game',element_id:'play'})
send('enter_game');send('room_joined')
document.querySelector('button').onclick=e=>{if(e.isTrusted)send('first_core_action')}
</script>\`
const s=createServer((req,res)=>{res.setHeader('content-type','text/html');res.end(ui)})
s.listen(0,'127.0.0.1',()=>{
 const port=s.address().port
 console.log(JSON.stringify({url:'http://127.0.0.1:'+port+'/',endpoint:'ws://127.0.0.1:'+port}))
})
`)
  }
  return {source,out}
}

test('listing and no arguments never start a game or run the full suite',t=>{
  const {source}=setup(t,false)
  for(const args of [[],['--list'],['--source',source]]){
    const r=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/optional-qa.ts'),...args],
      {cwd:source,encoding:'utf8',timeout:12000})
    assert.equal(r.status,0,r.stderr)
    assert.match(r.stdout,/core[\s\S]+room[\s\S]+full[\s\S]+offline[\s\S]+layout/)
    assert.deepEqual(readdirSync(source),[])
  }
})
test('requires an explicit selection, never accepts arbitrary suite paths',async t=>{
  const input=setup(t)
  for(const names of [[],['../own/test'],['constructor'],['room','unknown']]){
    await assert.rejects(runSuites(input,names),/套件/)
    assert(!existsSync(input.out))
  }
  await assert.rejects(runSuites({...input,out:join(input.source,'nested')},['core']),/源码外/)
})
test('missing server or explicitly requested hooks are unsupported, not a game failure',async t=>{
  for(const input of [setup(t,false),setup(t)]){
    const state=await runSuites({...input,hooks:true},['core'])
    assert.equal(state.report.state,'unsupported')
    assert.equal(state.report.checks.length,0)
    assert.equal(state.report.signoff,false)
  }
})
test('a local opt-out stays skipped and no unrelated game QA or probe is invoked',async t=>{
  const input=setup(t)
  const qa=join(input.source,'qa')
  mkdirSync(join(qa,'own'),{recursive:true})
  writeFileSync(join(qa,'game.mjs'),'export default {skip:{full:"two seats"}}')
  writeFileSync(join(qa,'own/unrelated.mjs'),'throw new Error("unexpected suite")')
  writeFileSync(join(qa,'run.mjs'),'throw new Error("wrong runner")')
  mkdirSync(input.out);writeFileSync(join(input.out,'probe.mjs'),'original')
  const prior=digestSource(input.source)
  const {report,out}=await runSuites({...input,hooks:true},['full','full'])
  assert.equal(report.state,'skipped')
  assert.deepEqual(report.checks.map(c=>[c.name,c.state,c.details]),[['full','skipped',['two seats']]])
  assert.equal(JSON.parse(readFileSync(join(out,'result.json'),'utf8')).sourceDigest,prior)
  assert.equal(digestSource(input.source),prior)
  assert.equal(readFileSync(join(input.out,'probe.mjs'),'utf8'),'original')
})
test('a single built-in suite runs on a pre-kit work copy and preserves pictures', {
  skip:process.env.CONTENT_RSI_TEST_PLAY!=='1' && 'set CONTENT_RSI_TEST_PLAY=1 for actual Chrome'
},async t=>{
  const input=setup(t)
  mkdirSync(join(input.source,'qa'))
  writeFileSync(join(input.source,'qa/game.mjs'),'throw new Error("hooks not requested")')
  const before=digestSource(input.source)
  const {report,out}=await runSuites(input,['core'])
  assert.equal(report.state,'complete',JSON.stringify(report))
  assert.deepEqual(report.checks.map(c=>c.name),['core'])
  assert.match(report.checks[0].details.join(' '),/play/)
  assert(report.checks[0].images.length>=2)
  for(const name of report.checks[0].images) assert(readFileSync(join(out,name)).length>1000)
  assert.equal(before,digestSource(input.source))
  assert(!existsSync(join(input.source,'node_modules')))
})
test('abort before staging never writes to source or reports success',async t=>{
  const input=setup(t)
  const digest=digestSource(input.source)
  await assert.rejects(runSuites({...input,signal:AbortSignal.abort()},['room']))
  assert.equal(digestSource(input.source),digest)
  const path=join(input.out,readdirSync(input.out)[0],'result.json')
  assert.equal(JSON.parse(readFileSync(path,'utf8')).state,'failed')
})
