import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readListing } from '../release/listing.ts'
import { inspectSource, parse, verifyReceipt } from '../release/loopit.ts'
import { latest } from '../release/index.ts'

test('只用已签收成品中的英文文案，缺失时不采用档案目录的外部文件',t=>{
  const dir=mkdtempSync(join(tmpdir(),'Content_RSI_v4-listing-')), source=join(dir,'current')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  mkdirSync(source)
  const file=join(source,'release.en.json')
  const listing={title:'Tower Rush',description:'Tap to drop each block.'}
  writeFileSync(join(dir,'release.en.json'),JSON.stringify(listing))
  assert.throws(()=>readListing(source),/release.en.json/)
  for(const invalid of [
    {...listing,title:'方块'}, {...listing,description:'Tap 方块'}, {...listing,description:' '},
    {...listing,title:'--project'}, {...listing,description:'a'.repeat(2001)}
  ]){
    writeFileSync(file,JSON.stringify(invalid))
    assert.throws(()=>readListing(source),/英文/)
  }
  writeFileSync(file,JSON.stringify(listing))
  assert.deepEqual(readListing(source),listing)
})

test('发布前核实工程文件和玩法说明，拒绝自带项目绑定',t=>{
  const dir=mkdtempSync(join(tmpdir(),'Content_RSI_v4-source-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  assert.throws(()=>inspectSource(dir),/package.json/)
  for(const path of ['public','server'])mkdirSync(join(dir,path))
  for(const path of ['package.json','pnpm-lock.yaml','server/package.json','server/pnpm-lock.yaml','public/colyseus.json'])
    writeFileSync(join(dir,path),'{}')
  writeFileSync(join(dir,'README.md'),'ok')
  assert.throws(()=>inspectSource(dir),/玩法/)
  writeFileSync(join(dir,'README.md'),'Tap the screen to jump.')
  inspectSource(dir)
  mkdirSync(join(dir,'.loopit/local'),{recursive:true})
  assert.throws(()=>inspectSource(dir),/项目绑定/)
})

test('有真实发布记录却缺少单端回执时，不新建重复项目',t=>{
  const dir=mkdtempSync(join(tmpdir(),'Content_RSI_v4-history-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,'releases.jsonl'),JSON.stringify({target:'prod',status:'live'}))
  assert.throws(()=>latest(dir,'prod'),/缺少最新回执/)
  assert.equal(latest(dir,'staging'),undefined)
})

test('精确处理大数编号，区分真实构建与任务号',()=>{
  const r={projectId:'90071992547409932345',taskId:'t1'}
  const raw='[{"projectId":90071992547409932345,"status":"live","publication":{"state":"live","task_id":"t1","build_id":90071992547409931234,"published_at":"2026-12-14T00:00:00Z"}}]'
  const result=verifyReceipt(raw,r)
  assert.equal(result.build,'90071992547409931234')
  assert.equal(result.buildSource,'publication')
  assert.equal(result.liveAt,'2026-12-14T00:00:00Z')
  const row=parse(raw)[0]
  delete row.publication.build_id
  assert.equal(verifyReceipt(JSON.stringify([row]),r).buildSource,'taskId')
  row.status=row.publication.state='in_review'
  assert.equal(verifyReceipt(JSON.stringify([row]),r).liveAt,undefined)
})

test('拒绝预览、非公开、项目漂移和互相矛盾的回执',()=>{
  const expected={projectId:'pid',taskId:'tid',build:'bid'}
  const publication={state:'live',task_id:'tid',build_id:'bid'}
  const row={projectId:'pid',status:'live',publication}
  for(const invalid of [
    [],[row,row],[{status:'preview'}],[{...row,projectId:'wrong'}],
    [{...row,publication:{...publication,visibility:'private'}}],
    [{...row,publication:{...publication,task_id:'old'}}],
    [{...row,task_id:'old'}],[{...row,build_id:'old'}],
    [{...row,publication:{...publication,build_id:'wrong'}}],
  ])assert.throws(()=>verifyReceipt(JSON.stringify(invalid),expected))
})
