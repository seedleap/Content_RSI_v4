import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { createDockSaveAdapter, SAVE_REQUEST_MS } from './cloudSave.js'
import type { DockSaveClient } from './room/persist.js'

function adapter(command: DockSaveClient['command']) {
  return createDockSaveAdapter<number>({ command }, {
    uid: 'test', scopeId: 'test',
    encode: n => ({score:n, data:{n}}), decode: row => row && Number(row.data.n),
  })
}
test('cloud save requires an explicit save, a valid lease and confirmed writes', async () => {
  for (const result of [{save:null},{epoch:1},{save:{},epoch:1},{save:null,epoch:0},{save:{data:[]},epoch:1}]) {
    await assert.rejects(adapter(async () => ({result})).load())
  }
  const api = adapter(async path => path.endsWith('/load')
    ? runInNewContext('({result:{epoch:3,save:{data:{n:9}}}})') : {result:{}})
  assert.deepEqual(await api.load(), {epoch:3,data:9})
  await assert.rejects(api.save(2, {epoch:3, seq:1, reason:'commit'}))
})
test('a stalled cloud read is bounded and retry reuses its operation ID', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const calls:string[]=[]
  let release!:(v:unknown)=>void
  const api = adapter(async (_path, _body, options) => {
    calls.push(options.operationId)
    if (calls.length===1) return new Promise(resolve=>{ release=resolve })
    return {result:{epoch:7,save:null}}
  })
  const failed=assert.rejects(api.load(),/timed out/)
  t.mock.timers.tick(SAVE_REQUEST_MS)
  await failed
  assert.deepEqual(await api.load(),{epoch:7,data:null})
  release({result:{epoch:3,save:{data:{n:42}}}})
  assert.equal(calls.length,2)
  assert.equal(calls[0],calls[1])
})
