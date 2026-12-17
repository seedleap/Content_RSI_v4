// A fresh local RoomKit instance. Never connects to the staging or live service.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Server } from '@colyseus/core'
import { WebSocketTransport } from '@colyseus/ws-transport'
import { Client } from '@colyseus/sdk'
import { gamePlugin } from './game.js'
import { ROOM_NAME } from './rules.js'

async function until(ready: () => boolean, failure: string) {
  const end = Date.now() + 8000
  while (!ready()) {
    if (Date.now() > end) assert.fail(failure)
    await delay(25)
  }
}

test('8 players share one room, player 9 gets another, reconnect preserves a full seat', { timeout: 40000 }, async t => {
  const http = createServer()
  const server = new Server({ transport: new WebSocketTransport({ server: http }), greet: false, gracefullyShutdown: false })
  gamePlugin.registerRooms(server)
  await server.listen(0, '127.0.0.1')
  const address = http.address()
  assert.ok(address && typeof address === 'object')
  const url = 'ws://127.0.0.1:' + address.port
  const join = () => new Client(url).joinOrCreate(ROOM_NAME, { name: '' })
  const clients: Awaited<ReturnType<typeof join>>[] = []
  t.after(async () => {
    await Promise.allSettled(clients.map(c => c.leave()))
    await server.gracefullyShutdown(false)
  })
  // Use the normal matchmaker for each independent client, including the overflow player.
  for (let i = 0; i < 9; i++) clients.push(await join())
  const primary = clients.slice(0, 8)
  const [first] = primary
  const eighth = primary[7]
  const spare = clients[8]
  assert.equal(new Set(primary.map(c => c.roomId)).size, 1, 'first eight players split across rooms')
  assert.equal(new Set(primary.map(c => c.sessionId)).size, 8)
  assert.notEqual(spare.roomId, first.roomId, 'ninth player entered a full room')
  await until(() => primary.every(c => c.state?.phase === 'playing' && c.state.maxPlayers === 8 &&
    c.state.players?.size === 8 && primary.every(other => c.state.players.has(other.sessionId))) &&
    spare.state?.phase === 'playing' && spare.state.players?.size === 1, '8+1 seats did not converge')
  const seats = () => primary.map(c => first.state.players.get(c.sessionId)?.seat)
  assert.equal(new Set(seats()).size, 8)
  const before = seats()
  const id = eighth.sessionId
  const pose = (x: number) => ({ type: '__pose', x, y: 2, z: -3, yaw: 1 })
  first.send('input', { ...pose(11), sessionId: id })
  eighth.send('input', pose(88))
  await until(() => primary.every(c => c.state.poses?.get(first.sessionId)?.x === 11 &&
    c.state.poses.get(id)?.x === 88), 'peers cannot see each other’s positions')
  assert.equal(spare.state.poses.size, 0)
  let reconnected = false
  eighth.reconnection.minUptime = 0
  eighth.onReconnect.once(() => { reconnected = true })
  eighth.connection.transport.close()
  await until(() => reconnected && eighth.state?.players?.size === 8, 'eighth client did not rejoin the full room')
  assert.equal(eighth.sessionId, id)
  assert.equal(eighth.roomId, first.roomId)
  assert.deepEqual(seats(), before)
  assert.equal(eighth.state.poses.get(first.sessionId)?.x, 11)
  assert.equal(first.state.poses.get(id)?.x, 88)
  eighth.send('input', pose(99))
  await until(() => primary.every(c => c.state.poses.get(id)?.x === 99), 'rejoined avatar stopped moving')
  eighth.send('__loopit_profile_name', 'Guest Eight')
  await until(() => primary.every(c => c.state.players.get(id)?.name === 'Guest Eight'), 'last seat cannot update peers')
  assert.equal(spare.state.players.size, 1)
  assert.ok(!spare.state.players.has(id))
  await eighth.leave()
  clients.splice(7, 1)
  await until(() => !first.state.players.has(id) && !first.state.poses.has(id), 'departed avatar remained')
})
