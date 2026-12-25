// 真实房间里的双人基本流程，不需要浏览器、账号或云服务。本作的玩法断言接着写在 server/ 下的 *.test.ts。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openRoom, reconnect, until } from './tests/kit.js'

test('solo start, join during play, shared state, reconnect and leave', { timeout: 30_000 }, async t => {
  const room = await openRoom(t)
  const a = await room.join()
  await until(() => a.state.phase === 'playing' && a.state.players.size === 1, 'A waited for a second player')
  const b = await room.join()
  assert.equal(b.roomId, a.roomId)
  assert.notEqual(b.sessionId, a.sessionId)
  await until(() => [a, b].every(p => p.state.phase === 'playing' && p.state.players.has(a.sessionId) &&
    p.state.players.has(b.sessionId)), 'rosters did not converge')

  // 用 RoomKit 的昵称消息验证双向通道，不给空模板添加演示玩法。每个座位只接受一次改名。
  const id = b.sessionId, name = () => a.state.players.get(id)?.name
  b.send('__loopit_profile_name', 'Guest B')
  await until(() => name() === 'Guest B', 'A did not receive B’s name')
  a.send('__loopit_profile_name', 'guest b')
  await until(() => b.state.players.get(a.sessionId).name === 'guest b #1', 'a duplicate name was not told apart')
  await reconnect(b)
  assert.equal(name(), 'Guest B')
  assert.equal(a.state.players.size, 2)

  await b.leave()
  await until(() => a.state.players.size === 1 && !a.state.players.has(id), 'B still seated after leaving')
  assert.equal(a.state.phase, 'playing')
  await a.leave()
})
