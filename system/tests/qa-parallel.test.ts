import test,{type TestContext} from 'node:test'
import {strict as assert} from 'node:assert'
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {planSuites,runSuites} from '../optional-qa.ts'
import {dependencySession} from '../workshop/qa-deps.ts'
import {digestSource} from '../workshop/files.ts'

function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'optional-local-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  function project(name:string){
    const src=join(root,name)
    mkdirSync(join(src,'server'),{recursive:true})
    for(const dir of [src,join(src,'server')]){
      const pkg={name:dir===src?'client':'server',version:'1.0.0',private:true}
      writeFileSync(join(dir,'package.json'),JSON.stringify(pkg))
      writeFileSync(join(dir,'package-lock.json'),JSON.stringify({...pkg,lockfileVersion:3,packages:{'':pkg}}))
    }
    writeFileSync(join(src,'server/dev.mjs'),'// unused in skipped tests')
    return src
  }
  const cacheDir=join(root,'cache'),source=project('input')
  const calls:string[]=[]
  const install=async (dir:string)=>{
    const modules=join(dir,'node_modules')
    mkdirSync(modules)
    calls.push(dir)
    writeFileSync(join(modules,'asset'),dir.endsWith('server')?'server':'client')
  }
  const session=(cache=true,tool='10')=>dependencySession(source,new AbortController().signal,
     {cacheDir,cache,version:()=>tool,install})
  return {root,project,cacheDir,calls,session,source}
}
test('separates layout and the other four suites, and respects one lane',()=>{
  assert.deepEqual(planSuites(['room','layout','core','room','full','offline'],2),[['room','core','full','offline'],['layout']])
  assert.deepEqual(planSuites(['core','room','offline'],2),[['core','offline'],['room']])
  assert.deepEqual(planSuites(['core','core'],2),[['core']])
  assert.deepEqual(planSuites(['layout','core'],1),[['layout','core']])
  assert.throws(()=>planSuites(['room'],3 as 2),/并行/)
})
test('warm copies across games are independent; source changes do not reuse results',async t=>{
  const f=fixture(t),a=f.project('a'),b=f.project('b')
  const original=digestSource(f.source)
  const cold=await f.session()(a)
  assert.equal(cold.root?.step,'built')
  writeFileSync(join(a,'node_modules/asset'),'different')
  writeFileSync(join(b,'code.js'),'// new game code')
  const warm=await f.session()(b)
  assert.equal(warm.root?.step,'hit');assert.equal(warm.server?.step,'hit')
  assert.equal(readFileSync(join(b,'node_modules/asset'),'utf8'),'client')
  assert.equal(digestSource(f.source),original)
  assert.equal(f.calls.length,2)
})
test('manager version, package, lock, vendor and patches invalidate only the relevant tree',async t=>{
  const f=fixture(t)
  await f.session()(f.project('a'))
  for(const [i,file] of ['package.json','package-lock.json','vendor/a.tgz','patches/a.patch','pnpm-workspace.yaml'].entries()){
    const project=f.project('p'+i)
    if(file.includes('/'))mkdirSync(join(project,file.split('/')[0]))
    writeFileSync(join(project,file),file==='package.json'?'{"name":"b"}':'changed')
    const r=await f.session()(project)
    assert.equal(r.root?.step,'built',file);assert.equal(r.server?.step,'hit')
  }
  const changed=await f.session(true,'11')(f.project('newtool'))
  assert.equal(changed.root?.step,'built');assert.equal(changed.server?.step,'built')
})
test('cache corruption falls back to installation and never contaminates a project',async t=>{
  const f=fixture(t)
  const r=await f.session()(f.project('a')),dir=join(f.cacheDir,'qa-dependencies-v1')
  const key=readdirSync(dir).find(k=>k.startsWith(r.root!.key!))!
  writeFileSync(join(dir,key,'modules','asset'),'invalid')
  const b=f.project('b'),q=await f.session()(b)
  assert.equal(q.root?.step,'built');assert.equal(q.server?.step,'hit')
  assert.equal(readFileSync(join(b,'node_modules/asset'),'utf8'),'client')
})
test('a linked local dependency or no lock disables caching, no-cache never writes to cache',async t=>{
  const f=fixture(t)
  const a=f.project('a')
  const v=await f.session(false)(a)
  assert.equal(v.root?.step,'uncached');assert(!existsSync(f.cacheDir))
  const b=f.project('b')
  writeFileSync(join(b,'package.json'),'{"dependencies":{"dep":"file:../dep"}}')
  rmSync(join(b,'server/package-lock.json'))
  const r=await f.session()(b)
  assert.equal(r.root?.step,'uncached');assert.equal(r.server?.step,'uncached')
})
test('rejects copying a dependency link outside the cache and never follows it', {skip:process.platform==='win32'},async t=>{
  const f=fixture(t)
  const r=await f.session()(f.project('a')),base=join(f.cacheDir,'qa-dependencies-v1')
  const entry=readdirSync(base).find(k=>k.startsWith(r.root!.key!))!
  symlinkSync(f.source,join(base,entry,'modules','bad'))
  const b=f.project('b')
  await f.session()(b)
  assert(!existsSync(join(b,'node_modules/bad')))
  assert(lstatSync(f.source).isDirectory())
})
test('the two runners report in requested order and preserve opt-outs',async t=>{
  const f=fixture(t)
  mkdirSync(join(f.source,'qa'))
  writeFileSync(join(f.source,'qa/game.mjs'),'export default {skip:{layout:"own canvas",room:"solo",offline:"not applicable"}}')
  const names=['layout','room','offline']
  const opts={source:f.source,out:join(f.root,'evidence'),cacheDir:f.cacheDir,hooks:true}
  const r=await runSuites({...opts,jobs:2,cache:true},names)
  assert.equal(r.report.jobs,2)
  assert.equal(r.report.state,'skipped')
  assert.deepEqual(r.report.checks.map(v=>v.name),names)
  assert.equal(r.report.dependencies.length,2)
  const s=await runSuites(opts,['room','layout'])
  assert.equal(s.report.jobs,1)
  assert.equal(s.report.dependencies[0].root?.step,'uncached')
  assert.equal(s.report.state,'skipped')
  assert(!existsSync(join(f.source,'node_modules')))
})
