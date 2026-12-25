import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createPlay, retryDelay } from '../../method/foundation/1214/src/continuity.ts'
import { createPrejoinPractice } from '../../method/foundation/1214/src/prejoinPractice.ts'
import { digestSource, repo } from '../workshop/files.ts'
import { foundationDigest, installBase } from '../workshop/foundation.ts'

function fresh(t: TestContext) {
  const work = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-基础 test-'))
  t.after(() => rmSync(work, { recursive:true, force:true }))
  return work
}

test('1214 template digest matches the installed tree in distinct workspaces', t => {
  const digest = foundationDigest()
  assert.match(digest, /^[a-f0-9]{64}$/)
  for (let i = 0; i < 2; i++) {
    const work = fresh(t)
    installBase(work)
    assert.deepEqual(readdirSync(work), ['loopit'])
    const base = join(work, 'loopit')
    assert.match(readFileSync(join(base, 'src/App.tsx'), 'utf8'), /data-lp-version="1214"/)
    assert.match(readFileSync(join(base, 'server/dev.mjs'), 'utf8'), /CONTENT_RSI_V3_PROBE/)
    assert.equal(digestSource(base), digest)
    writeFileSync(join(base, 'src/Game.tsx'), '// edit')
    assert.notEqual(digestSource(base), digest)
    assert.equal(foundationDigest(), digest)
  }
})

test('base installation refuses to overwrite an existing integration or prototype', t => {
  const work = fresh(t)
  writeFileSync(join(work, 'index.html'), '<main>prototype</main>')
  installBase(work)
  const before = digestSource(work)
  assert.throws(() => installBase(work), /已有 loopit/)
  assert.equal(digestSource(work), before)
  assert.equal(readFileSync(join(work, 'index.html'), 'utf8'), '<main>prototype</main>')
})

test('the type check in games/ ignores type packages of the enclosing repository',t=>{
  // Same layout as games/<id>/work/loopit under a repository with its own node_modules.
  const outer=fresh(t), work=join(outer,'games/sample/work')
  mkdirSync(work,{recursive:true})
  installBase(work)
  const base=join(work,'loopit')
  // @types/node ships this .at() polyfill, which the isolated acceptance copy never sees.
  const types=join(outer,'node_modules/@types/node')
  mkdirSync(types,{recursive:true})
  writeFileSync(join(types,'package.json'),'{"name":"@types/node","version":"22.0.0","types":"index.d.ts"}')
  writeFileSync(join(types,'index.d.ts'),'interface Array<T>{at(index:number):T|undefined}')
  symlinkSync(join(repo,'node_modules/typescript'),join(outer,'node_modules/typescript'),'junction')
  // Keep only the probe. The template's own packages are not installed here.
  for(const name of ['src','types'])rmSync(join(base,name),{recursive:true})
  mkdirSync(join(base,'src'))
  writeFileSync(join(base,'src/probe.ts'),'export const last=(list:number[])=>list.at(-1)')
  const typecheck=()=>spawnSync(process.execPath,['scripts/tsc_diagnostics.mjs','--project','tsconfig.app.json'],{cwd:base,encoding:'utf8'})
  const result=typecheck()
  assert.equal(result.status,1,result.stderr)
  assert.match(result.stdout,/TS2550/)
  // Without the pin the outer package leaks in and hides the error.
  const config=join(base,'tsconfig.app.json')
  writeFileSync(config,readFileSync(config,'utf8').replace(/^.*"typeRoots".*\n/m,''))
  assert.equal(typecheck().status,0)
})

test('a practice attempt cannot become scored until the next start',()=>{
  const p=createPlay()
  p.begin()
  p.connect(true)
  p.begin()
  assert.ok(p.practice)
  assert.equal(p.submit(),false)
  p.finish()
  p.begin()
  assert.equal(p.submit(),true)
  assert.equal(p.submit(),false)
  p.confirm()
  p.finish()
  p.begin()
  p.connect(false)
  p.connect(true)
  assert.ok(p.practice)
  assert.equal(p.submit(),false)
})
test('an unresolved submission stays pending without replay, including through another practice',()=>{
  const p=createPlay()
  p.connect(true)
  p.begin()
  assert.ok(p.submit())
  p.connect(false)
  assert.ok(p.pending)
  p.finish()
  p.connect(true)
  p.begin()
  assert.ok(p.pending && p.practice)
  p.confirm()
  assert.ok(!p.pending && p.practice)
  assert.equal(p.submit(),false)
  p.finish()
  p.begin()
  assert.ok(p.submit())
  p.reject()
  assert.ok(p.submit())
  p.confirm()
  p.connect(false)
  assert.ok(!p.pending)
})
test('preview cannot submit and only a fresh live scene can score',t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document')
  Object.defineProperty(globalThis,'document',{value:{hidden:false},configurable:true})
  t.after(()=>{
    if(prior)Object.defineProperty(globalThis,'document',prior)
    else Reflect.deleteProperty(globalThis,'document')
  })
  const sent:string[]=[]
  let feedback=0
  const send=(v:string)=>{sent.push(v)}
  const preview=createPrejoinPractice(send,()=>()=>{})
  preview.setMode('practice')
  preview.submit('upgrade',()=>feedback++)
  preview.setMode('live')
  preview.submit('stale')
  assert.equal(feedback,1)
  assert.deepEqual(sent,[])

  const play=createPlay()
  const gate=createPrejoinPractice(send,()=>()=>{},play)
  const motion=gate.createMotion<{x:number},number>({
    spawn:()=>({x:10}),
    advance:(p,h,dt)=>{p.x+=(h??0)*dt},
    live:(_,h,p)=>({x:(p?.x??0)+(h??0)}),
  })
  gate.setMode('practice')
  motion.hold(2)
  motion.frame(50)
  const spot=motion.frame(100)!.x
  gate.submit('practice',()=>feedback++)
  play.connect(true)
  gate.setMode('live')
  assert.equal(motion.frame(120)!.x,spot+2)
  assert.equal(feedback,2)
  assert.deepEqual(sent,[])
  gate.submit('next')
  assert.deepEqual(sent,['next'])
  gate.setMode('blocked')
  gate.submit('hidden',()=>feedback++)
  assert.equal(feedback,2)
  assert.deepEqual(sent,['next'])
})
test('going live keeps the same motion, held input and trial position, and only new receipts score',t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document')
  Object.defineProperty(globalThis,'document',{value:{hidden:false},configurable:true})
  t.after(()=>{
    if(prior)Object.defineProperty(globalThis,'document',prior)
    else Reflect.deleteProperty(globalThis,'document')
  })
  const sent:string[]=[]
  const input=createPrejoinPractice<string>(v=>{sent.push(v)},()=>()=>{})
  const handed:(number|undefined)[]=[]
  let x=0
  const motion=input.createMotion<{x:number},number>({
    spawn:()=>({x:10}),
    advance:(p,h,dt)=>{p.x+=(h??0)*dt},
    live:(_,h,from)=>{handed.push(from?.x);x=(from?.x??x)+(h??0);return {x}},
  })
  input.setMode('practice')
  motion.hold(2)
  motion.frame(0)
  const spot=motion.frame(100)!.x
  assert.ok(spot>10)
  input.submit('trial')

  // 房间已就绪，但结算状态还没接上时不能提交。
  input.setMode('live')
  assert.equal(input.canAct(),false)
  const play=createPlay()
  play.connect(true)
  input.attach(play)
  assert.equal(motion.frame(120)!.x,spot+2,'按住的方向和试玩位置应接着走')
  motion.frame(140)
  assert.deepEqual(handed,[spot,undefined],'试玩位置只交接一次')
  // 试玩里起手的动作补一次 begin 才能提交。
  assert.equal(play.submit(),false)
  play.begin()
  assert.equal(play.submit(),true)
  input.submit('live')
  assert.deepEqual(sent,['live'])
})
test('a single notice queue ignores duplicates, expired timers and old hints',()=>{
  const p=createPlay()
  p.notify('earned',100,'one')
  const m=p.message!
  p.notify('repeated',200,'one')
  p.notify('second')
  p.explain('needs connection')
  p.connect(true)
  assert.equal(p.hint,undefined)
  p.dismiss(m)
  p.dismiss(m)
  assert.equal(p.message?.text,'second')
  p.dismiss(p.message!)
  assert.equal(p.message,undefined)
  assert.deepEqual([0,1,2,3,4,1000].map(retryDelay),[1200,2400,4800,9600,15000,15000])
})
