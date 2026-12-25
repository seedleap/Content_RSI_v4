import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { createDockSaveAdapter, createSaver, SAVE_REQUEST_MS, saveRetryDelay } from './cloudSave.js'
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

type Call = {path:string, id:string, data?:unknown}
function saver(answer: (call: Call) => unknown) {
  const calls: Call[] = [], errors: string[] = []
  const progress = {n:0}
  const it = createSaver<number>({
    ...adapter(async (path, body, options) => {
      const call = {path, id:options.operationId, data:(body as {data?:unknown}).data}
      calls.push(call)
      return answer(call)
    }),
    snapshot: () => progress.n,
    restore: saved => { progress.n = saved ?? 0 },
    onError: (_, phase) => { errors.push(phase) },
  })
  return {it, calls, errors, progress}
}
const settle = () => new Promise(resolve => setImmediate(resolve))
const down = () => { throw new Error('offline') }
test('a player in the room keeps retrying a failed read until it succeeds', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  let online = false
  const s = saver(() => online ? {result:{epoch:4,save:{data:{n:9}}}} : down())
  const loading = s.it.load()
  await settle()
  for (let i = 0; i < 12; i++) {
    assert.equal(s.calls.length, i + 1)
    assert.equal(s.it.loadStatus(), 'loading')
    t.mock.timers.tick(saveRetryDelay(i))
    await settle()
  }
  online = true
  t.mock.timers.tick(30_000)
  assert.equal(await loading, true)
  assert.equal(s.progress.n, 9)
  assert.equal(new Set(s.calls.map(c => c.id)).size, 1, '重试应沿用同一个操作号')
  assert.equal(s.errors.length, 13)
  assert.ok(s.errors.every(phase => phase === 'load'))
})
test('a failed write is retried with the same content, then newer progress is saved on leave', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  let online = true
  const s = saver(({path}) => !online ? down() : {result:path.endsWith('/load') ? {epoch:4,save:null} : {stale:false}})
  assert.equal(await s.it.load(), true)
  online = false
  s.progress.n = 5
  s.it.commit()
  await settle()
  s.progress.n = 8
  s.it.markDirty()
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(saveRetryDelay(i)); await settle() }
  const writes = s.calls.slice(1)
  assert.equal(writes.length, 11)
  assert.equal(new Set(writes.map(c => c.id)).size, 1, '重试应沿用同一个操作号')
  assert.ok(writes.every(c => (c.data as {n:number}).n === 5))
  online = true
  t.mock.timers.tick(30_000)
  await settle()
  assert.equal(await s.it.flush(), true)
  assert.equal((s.calls.at(-1)!.data as {n:number}).n, 8)
  assert.notEqual(s.calls.at(-1)!.id, writes[0].id)
})
test('leaving stops the endless retry and finishes in bounded time', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const reading = saver(down)
  const loading = reading.it.load()
  await settle()
  assert.equal(await reading.it.flush(), true, '没读到档时没有正式进度可写')
  assert.equal(await loading, false)
  assert.equal(reading.calls.length, 1)

  let online = true
  const s = saver(({path}) => !online ? down() : {result:path.endsWith('/load') ? {epoch:4,save:null} : {stale:false}})
  await s.it.load()
  online = false
  s.progress.n = 5
  s.it.commit()
  await settle()
  s.progress.n = 6
  let saved: boolean | undefined
  void s.it.flush().then(value => { saved = value })
  for (let i = 0; i < 4; i++) { await settle(); t.mock.timers.tick(30_000) }
  await settle()
  assert.equal(saved, false)
  // 读档一次，在房写一次，离开后写四次，之后不再重试。
  assert.equal(s.calls.length, 6)
  assert.equal((s.calls.at(-1)!.data as {n:number}).n, 6)
})
