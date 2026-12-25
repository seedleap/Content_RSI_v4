import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseTags } from '../release/revs.ts'
import { checkTrialMarker, hasRuntime, withTrialMarker } from '../trial-marker.ts'

const tags=releaseTags('1'.repeat(64),'2'.repeat(32))!
const assigned='    page.assigned = true\n'
test('旧作验收和上传前检查实际成品。仅有目标事件或旧发布号不能通过',t=>{
  const work=mkdtempSync(join(tmpdir(),'publication-'))
  t.after(()=>rmSync(work,{recursive:true,force:true}))
  checkTrialMarker(work,undefined)
  assert.equal(hasRuntime(work),false)
  mkdirSync(join(work,'src'))
  mkdirSync(join(work,'dist'))
  writeFileSync(join(work,'package.json'),'{"dependencies":{"@seedleap/loopit-runtime":"test"}}')
  assert.equal(hasRuntime(work),true)
  writeFileSync(join(work,'src/trial-client.ts'),withTrialMarker(assigned))
  const file=join(work,'dist/game.js')
  assert.throws(()=>checkTrialMarker(work,undefined),/发布标记/)
  for(const text of [tags.VITE_RSI_PUBLICATION_REV+' result',
    'iteration_version '+tags.VITE_RSI_CREATIVE_REV,'iteration_version '+releaseTags('1'.repeat(64),'3'.repeat(32))!.VITE_RSI_PUBLICATION_REV]){
    writeFileSync(file,text)
    assert.throws(()=>checkTrialMarker(work,tags),/独立版本/)
  }
  writeFileSync(file,'iteration_version '+tags.VITE_RSI_PUBLICATION_REV)
  checkTrialMarker(work,tags)
  assert.throws(()=>withTrialMarker(''),/分配确认/)
  assert.throws(()=>withTrialMarker(assigned+assigned),/分配确认/)
})
