// 对真实房间做协议回归，不需要浏览器、账号或云服务。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Server } from '@colyseus/core'
import { WebSocketTransport } from '@colyseus/ws-transport'
import { Client } from '@colyseus/sdk'
import { gamePlugin } from './game.js'
import { ROOM_NAME } from './rules.js'

async function until(condition: () => boolean, description: string, ms = 5000) {
  const end = Date.now() + ms
  while (!condition()) {
    if (Date.now() > end) assert.fail(description)
    await delay(20)
  }
}

test('solo start, join during play, shared state, reconnect and leave', { timeout: 30_000 }, async t => {
  const http = createServer()
  const server = new Server({ transport: new WebSocketTransport({ server: http }), greet: false, gracefullyShutdown: false })
  gamePlugin.registerRooms(server)
  await server.listen(0, '127.0.0.1')
  t.after(() => server.gracefullyShutdown(false))

  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = `ws://127.0.0.1:${address.port}`
  const join = () => new Client(endpoint).joinOrCreate(ROOM_NAME, { name: '' })
  const a = await join()
  await until(() => a.state?.phase === 'playing' && a.state.players?.size === 1, 'A waited for a second player')
  const b = await join()
  assert.equal(b.roomId, a.roomId)
  assert.notEqual(b.sessionId, a.sessionId)
  await until(() => [a, b].every(r => r.state?.phase === 'playing' &&
    r.state.players?.has(a.sessionId) && r.state.players?.has(b.sessionId)), 'rosters did not converge')

  // 使用 RoomKit 已有的昵称更新，验证双向通道，不给空模板添加演示玩法。
  const id = b.sessionId
  const seat = b.state.players.get(id).seat
  b.send('__loopit_profile_name', 'Guest B')
  await until(() => a.state.players.get(id)?.name === 'Guest B', 'A did not receive B’s update')

  let reconnected = false
  b.reconnection.minUptime = 0
  b.onReconnect.once(() => { reconnected = true })
  b.connection.transport.close()
  await until(() => reconnected && b.state?.players?.get(id)?.name === 'Guest B', 'B did not recover', 8000)
  assert.equal(b.sessionId, id)
  assert.equal(b.state.players.get(id).seat, seat)
  assert.equal(a.state.players.size, 2)

  await b.leave()
  await until(() => a.state.players.size === 1 && !a.state.players.has(id), 'B still seated after leaving')
  assert.equal(a.state.phase, 'playing')
  await a.leave()
})
