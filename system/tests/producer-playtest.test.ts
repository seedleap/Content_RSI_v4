import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { withPlaytest } from '../playtest.ts'
import { digestSource, repo } from '../workshop/files.ts'

const ui=`<!doctype html><meta name="viewport" content="width=device-width">
<section data-game-stage data-control-mode="live" data-state-players="2">
<button style="min-width:100px;height:72px" data-lp-core="tap">Tap</button></section>
<script>
window[Symbol.for('seedleap.loopit.game-ready.v1')] = new Map([[document,{ready:true}]])
history.replaceState({},'',location.pathname+'?roomId=demo')
document.querySelector('button').addEventListener('click',e=>{
  if(!e.isTrusted)return
  document.querySelector('button').textContent='Done'
  for(let i=0;i<(location.pathname==='/twice'?2:1);i++)
    window.postToNative?.('a_loopit_project_event',{event_type:'first_core_action',element_type:'game',element_id:'test_tap'})
})
</script>`

function isolated(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'playtest fixture '))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  return dir
}
async function local(t:TestContext) {
  const server=createServer((req,res)=>{
    res.setHeader('content-type','text/html')
    res.end(req.url==='/plain'?'<button>Plain</button>':ui)
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address()
  assert(addr && typeof addr==='object')
  return 'http://127.0.0.1:'+addr.port
}
function result(out:string) {
  const dirs=readdirSync(out)
  assert.equal(dirs.length,1)
  return JSON.parse(readFileSync(join(out,dirs[0],'result.json'),'utf8'))
}
const browser={skip:process.env.CONTENT_RSI_TEST_PLAY!=='1' && 'set CONTENT_RSI_TEST_PLAY=1 for actual Chrome'}
test('rejects a remote or credential-bearing URL and a missing preview without touching the project',async t=>{
  const out=isolated(t)
  for (const url of ['https://example.org/','http://user@127.0.0.1/','file:///no','http://localhost.example.org/'])
    await assert.rejects(withPlaytest({url,out},async ()=>{}),/回环/)
  await assert.rejects(withPlaytest({source:out,out},async ()=>{}),/--url/)
  assert.deepEqual(readdirSync(out),[])
})
test('rejects evidence inside the source before copying or starting a server',async t=>{
  const source=isolated(t)
  mkdirSync(join(source,'server'))
  writeFileSync(join(source,'server/dev.mjs'),'throw Error()')
  await assert.rejects(withPlaytest({source,out:join(source,'check')},async ()=>{}),/输出/)
  assert.deepEqual(readdirSync(source),['server'])
})
test('two contexts, live room, trusted tap and one actual core event',browser,async t=>{
  const out=isolated(t),url=await local(t)
  const {dir,report}=await withPlaytest({url,out},kit=>kit.check('room','core'))
  assert.deepEqual(report.observations.map(r=>[r.check,r.status]),[['room','passed'],['core','passed']])
  assert.match(report.observations[1].detail,/test_tap/)
  assert.equal(report.images.length,3)
  for (const img of report.images) assert.equal(readFileSync(join(dir,img)).subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  assert.equal(report.sourceDigest,null)
  assert.equal(result(out).state,'complete')
  assert.equal((await fetch(url)).status,200)
})
test('custom mobile interaction works without telemetry and without a marked core action',browser,async t=>{
  const out=isolated(t),url=await local(t)+'/plain'
  const {report}=await withPlaytest({url,out,viewport:{width:320,height:568},locale:'pt-BR'},async kit=>{
    const a=await kit.visit(await kit.phone())
    await a.getByText('Plain').tap()
    assert.equal(await a.evaluate(()=>navigator.language),'pt-BR')
    assert.equal(a.viewportSize()?.width,320)
    await a.evaluate(()=>localStorage.setItem('local','one'))
    const b=await kit.visit(await kit.phone({locale:'en-US'}))
    assert.equal(await b.evaluate(()=>localStorage.getItem('local')),null)
    await kit.shot(a)
    kit.observe('custom','passed','two independent clients')
  })
  assert.deepEqual(report.observations.map(x=>x.check),['custom'])
  assert.equal(report.images.length,1)
})
test('screenshots alone do not mark gameplay as passed',browser,async t=>{
  const out=isolated(t),url=await local(t)+'/plain'
  const {report}=await withPlaytest({url,out},kit=>kit.check('screen'))
  assert.equal(report.observations[0].status,'observed')
  assert.equal(report.observations.length,1)
})
test('a duplicate first action fails and keeps the evidence',browser,async t=>{
  const out=isolated(t),url=await local(t)+'/twice'
  await assert.rejects(withPlaytest({url,out},kit=>kit.check('core')),/记录了 2 次/)
  const r=result(out)
  assert.equal(r.state,'failed')
  assert.equal(r.observations[0].status,'unverified')
  assert(r.images.length>0)
})
test('a producer can interrupt an assertion that never settles',browser,async t=>{
  const out=isolated(t),url=await local(t)
  const ctrl=new AbortController()
  await assert.rejects(withPlaytest({url,out,signal:ctrl.signal},async kit=>{
    await kit.phone()
    ctrl.abort(new Error('fixture stopped'))
    await new Promise(()=>{})
  }),/fixture stopped/)
  assert.equal(result(out).state,'failed')
})
test('CLI runs the source in a private copy and keeps custom tests intact',browser,async t=>{
  const dir=isolated(t),source=join(dir,'work'),out=join(dir,'evidence')
  for (const p of [source,join(source,'server')]) {
    mkdirSync(p,{recursive:true})
    const pkg={name:'sample',version:'0.0.0',private:true}
    writeFileSync(join(p,'package.json'),JSON.stringify(pkg))
    writeFileSync(join(p,'package-lock.json'),JSON.stringify({...pkg,lockfileVersion:3,packages:{'':pkg}}))
  }
  writeFileSync(join(source,'server/dev.mjs'),`
    import {createServer} from 'node:http'
    const s=createServer((req,res)=>{res.setHeader('content-type','text/html');res.end(${JSON.stringify(ui)})})
    s.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({url:'http://127.0.0.1:'+s.address().port+'/'})))
  `)
  mkdirSync(out)
  writeFileSync(join(out,'probe.mjs'),'// existing probe')
  const digest=digestSource(source)
  const {stdout}=await promisify(execFile)(process.execPath,['--experimental-strip-types',
    join(repo,'system/playtest.ts'),'--source',source,'--out',out,'core','room'],{cwd:dir,timeout:90000,windowsHide:true})
  assert.equal(JSON.parse(stdout).report.sourceDigest,digest)
  assert.equal(digestSource(source),digest)
  assert.equal(readFileSync(join(out,'probe.mjs'),'utf8'),'// existing probe')
  assert.equal(readdirSync(source).includes('node_modules'),false)
})
