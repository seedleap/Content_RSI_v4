import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { revise } from '../revision.ts'
import { audit } from '../workshop/check.ts'
import { assertPinned, installBase } from '../workshop/foundation.ts'
import { copySource, digestSource, sha, writeJSON } from '../workshop/files.ts'
import { latest, type Receipt } from '../release/index.ts'
import { publicationRev } from '../release/revs.ts'
import { writeProbe } from './probe.ts'

async function fixture(t:TestContext){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'verified-service-')))
  assert.ok(root.startsWith(join(realpathSync(tmpdir()),'verified-service-')))
  const dir=join(root,'game_1220_0123')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(dir)
  installBase(dir)
  const current=join(dir,'current')
  renameSync(join(dir,'loopit'),current)
  writeProbe(current)
  const edit=(path:string)=>appendFileSync(path,'\n// synthetic change\n')
  for(const name of ['server/game.ts','server/presence.ts','server/capacity.test.ts','backend/src/handler.ts'])
    edit(join(current,name))
  writeFileSync(join(current,'src/experiment.ts'),'// original client')
  const id=randomUUID(), archive=join(dir,'revisions',id), proof=join(archive,'evidence/reconciliation')
  mkdirSync(proof,{recursive:true})
  const gameId='game_1220_0123',projectId=randomUUID(),profile='synthetic',methodId='b'.repeat(64)
  const release=(runId:string,digest:string,baseTaskId:string):Receipt=>({
    gameId,projectId,profile,runId,digest,methodId,releaseId:randomUUID(),taskId:randomUUID(),baseTaskId,
    publicationRev:publicationRev(digest,runId),checkedAt:new Date().toISOString(),target:'prod',step:'release-status',status:'live',dock:'bound'
  })
  const previous=join(archive,'previous')
  copySource(current,previous)
  edit(join(previous,'src/Game.tsx'))
  const parent=release(randomUUID(),digestSource(previous),'older')
  const live=release(id,digestSource(current),parent.taskId!)
  const ledger=join(dir,'releases.jsonl'),prod=join(dir,'releases/prod.json')
  function save(r:Receipt){
    writeJSON(prod,r)
    appendFileSync(ledger,JSON.stringify(r)+'\n')
  }
  mkdirSync(join(dir,'releases'))
  writeJSON(join(dir,'releases/official.json'),{gameId,profile})
  save(live)
  const snapshot=({runId,digest,methodId}:Receipt)=>({runId,digest,methodId})
  writeJSON(join(dir,'game.json'),{schemaVersion:1,gameId,status:'ready',current:snapshot(live),
    run:{...snapshot(live),phase:'done'}})
  const card=join(archive,'card.json')
  writeJSON(card,{id:'fixture',project:projectId,publication:live.publicationRev,endsAt:'2030-01-01T00:00:00Z'})
  const cardHash=sha(readFileSync(card))
  writeJSON(join(archive,'accepted.json'),{project:projectId,publication:live.publicationRev,release:live.releaseId,task:live.taskId,cardHash})
  copySource(current,join(archive,'work'))
  writeJSON(join(archive,'completed.json'),{id,phase:'done',cardHash,base:snapshot(parent),prod:parent,next:snapshot(live)})
  const verified=join(proof,'post-verified.json')
  const status={status:'live',task:live.taskId,project:projectId,audit:'approved',visibility:'public'}
  writeJSON(join(proof,'receipt.json'),live)
  writeJSON(verified,{before:status,after:status,pulled:{projectId,taskId:live.taskId},digest:live.digest})
  const calls:string[]=[]
  const run=(...args:string[])=>revise(dir,args,new AbortController().signal,()=>{},{
    async verify(temp,_signal,_log,ref){
      audit(temp,ref)
      calls.push('checked')
      return {core:'verified',action:'tap',steps:1}
    },
    async release(_,game){
      calls.push('simulated')
      const head=latest(dir,'prod')!
      save(release(game.current!.runId,game.current!.digest,head.taskId!))
      return {staging:undefined,prod:latest(dir,'prod')!}
    }
  })
  const {work}=await run('--plain','--retire','fixture')
  rmSync(join(work,'src/experiment.ts'))
  edit(join(work,'src/Game.tsx'))
  return {dir,work,current,archive,proof,ledger,live,verified,card,run,calls,edit}
}

test('only the confirmed, independently pulled project can retain its unchanged service tree',async t=>{
  const {dir,current,work,run,live,calls,edit}=await fixture(t)
  assert.throws(()=>assertPinned(work),/1214/)
  assert.throws(()=>assertPinned(work,work),/1214/)
  const other=join(dir,'untrusted')
  copySource(current,other)
  assert.throws(()=>assertPinned(work,other),/1214/)
  assert.equal((await run('--check')).phase,'checked')
  assert.equal(digestSource(current),live.digest)
  assert.deepEqual(calls,['checked'])
  assert.equal((await run('--publish')).phase,'done')
  const second=await run('--plain')
  edit(join(second.work,'src/Game.tsx'))
  assert.equal((await run('--check')).phase,'checked')
  assert.deepEqual(calls,['checked','simulated','checked'])
  const secondReceipt=latest(dir,'prod')!
  renameSync(join(dir,'revisions',secondReceipt.runId,'work'),join(dir,'missing-archive'))
  await assert.rejects(run('--check'),/1214/)
})

test('publication evidence cannot approve changing a protected file or service dependencies',async t=>{
  const {work,current,archive,run,calls,edit}=await fixture(t)
  for(const file of ['server/game.ts','backend/src/handler.ts','server/capacity.test.ts','scripts/check-workshop.mjs',
    'src/events.ts','src/useSession.ts','server/dev.mjs','server/rules.ts','package.json','pnpm-lock.yaml','vite.config.ts']){
    edit(join(work,file))
    await assert.rejects(run('--check'),/1214/,file)
    copyFileSync(join(current,file),join(work,file))
  }
  const script=join(work,'server/extra.ts')
  writeFileSync(script,'export {}')
  await assert.rejects(run('--check'),/1214/)
  rmSync(script)
  const copy=join(archive,'other-test')
  copySource(work,copy)
  edit(join(copy,'src/Game.tsx'))
  assert.throws(()=>audit(copy,current),/1214/)
  const staging=join(archive,'..','..','releases/staging.json')
  writeJSON(staging,{target:'staging'})
  assert.throws(()=>audit(work,current),/1214/)
  rmSync(staging)
  const original=join(archive,'work/server/game.ts')
  edit(original)
  await assert.rejects(run('--check'),/1214/)
  copyFileSync(join(current,'server/game.ts'),original)
  edit(join(archive,'previous/src/Game.tsx'))
  await assert.rejects(run('--check'),/1214/)
  assert.deepEqual(calls,[])
})

test('missing, wrong project, mixed parent, wrong task, stale or unapproved pulls never qualify',async t=>{
  const {dir,current,work,archive,proof,ledger,verified,card,run,calls}=await fixture(t)
  const corruptions:[string,(x:any)=>void][]=[
    [verified,x=>{x.before.audit='pending'}], [verified,x=>{x.after.status='in_review'}],
    [verified,x=>{x.after.visibility='private'}], [verified,x=>{x.pulled.taskId=randomUUID()}],
    [verified,x=>{x.before.project=randomUUID()}], [verified,x=>{x.digest='wrong'}],
    [join(proof,'receipt.json'),x=>{x.taskId=randomUUID()}],
    [join(dir,'releases/official.json'),x=>{x.profile='other'}],
    [join(archive,'completed.json'),x=>{x.prod.projectId=randomUUID()}],
    [join(archive,'completed.json'),x=>{x.prod.taskId=randomUUID()}],
    [join(archive,'completed.json'),x=>{x.phase='checked'}],
    [join(archive,'completed.json'),x=>{x.next.methodId='wrong'}],
    [join(archive,'accepted.json'),x=>{x.release=randomUUID()}],
    [card,x=>{x.id='replaced'}],
    [ledger,x=>{x.resumeBlocked=true}]
  ]
  for(const [path,mutate] of corruptions){
    const original=readFileSync(path),doc=JSON.parse(original.toString())
    mutate(doc)
    if(path===ledger)writeFileSync(path,JSON.stringify(doc)+'\n')
    else writeJSON(path,doc)
    await assert.rejects(run('--check'),/1214/,path)
    writeFileSync(path,original)
  }
  const replacement=join(dir,'copy')
  renameSync(verified,replacement)
  await assert.rejects(run('--check'),/1214/)
  if(process.platform!=='win32'){
    symlinkSync(replacement,verified)
    await assert.rejects(run('--check'),/1214/)
    rmSync(verified)
  }
  renameSync(replacement,verified)
  const original=join(current,'server/game.ts')
  appendFileSync(original,'\n// changed on both sides')
  copyFileSync(original,join(work,'server/game.ts'))
  await assert.rejects(run('--check'),/存档与验收记录不符/)
  assert.deepEqual(calls,[])
})
