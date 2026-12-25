// 双人房间和云存档的共用测试工具，只给 *.test.ts 用，不进成品。用法见 INTEGRATION.md 的“房间和存档测试”。
// 房间是真实的 Colyseus 服务和客户端，云端跑本作自己的 backend/src/handler.ts，数据只在内存里。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Client, type Room } from '@colyseus/sdk'
import { Server } from '@colyseus/core'
import { WebSocketTransport } from '@colyseus/ws-transport'
import { gamePlugin } from '../game.js'
import { createLocalDock } from '../localDock.mjs'
import { dockServer, type GameServices } from '../room/dock.js'
import { PlayerSlot, type GameRules, type InputResult } from '../room/foundation.js'
import type { PresenceState } from '../presence.js'
import { ROOM_NAME } from '../rules.js'

type Player = Room<any>

/** 等到 check 返回真值，并把它交回。超时按 what 报错。 */
export async function until<T>(check: () => T, what: string, ms = 5000): Promise<T> {
  for (const end = performance.now() + ms; ; await delay(15)) {
    const value = check()
    if (value) return value
    if (performance.now() > end) assert.fail(what)
  }
}

const parse = (text?: string) => text ? JSON.parse(text) : undefined
/** 只有本人能收到的个人记录，字段为空时是 undefined。 */
function personal(state: any, id: string) {
  const row = state?.details?.get(id)
  return { frame: parse(row?.frame), save: parse(row?.save), receipt: parse(row?.receipt), purchases: parse(row?.purchases) }
}
export const own = (player: Player) => personal(player.state, player.sessionId)

/** 启动本作真实房间，测试结束时关闭。传入 cloud 才能带 uid 登录和读写存档。 */
export async function openRoom(t: TestContext, cloud?: Cloud) {
  const http = createServer()
  const server = new Server({ transport: new WebSocketTransport({ server: http }), greet: false, gracefullyShutdown: false })
  gamePlugin.registerRooms(cloud ? cloud.rooms(server) : server, cloud?.services)
  await server.listen(0, '127.0.0.1')
  t.after(() => server.gracefullyShutdown(false))
  const { port } = http.address() as { port: number }
  /** 加入一位玩家，入座并收到首个房间状态后返回。不传 uid 是游客。 */
  async function join({ uid, name = '' }: { uid?: string; name?: string } = {}): Promise<Player> {
    assert.ok(!uid || cloud, '带 uid 的玩家需要 openRoom(t, await createCloud())')
    const client = new Client(`ws://127.0.0.1:${port}`)
    if (uid) client.auth.token = 'local.' + uid
    const player = await client.joinOrCreate(ROOM_NAME, { name }) as Player
    await until(() => player.state?.players?.has(player.sessionId), '玩家没有入座')
    return player
  }
  return {
    join,
    /** 两位玩家同房，互相看得到对方后返回。 */
    async pair(first?: { uid?: string; name?: string }, second?: { uid?: string; name?: string }) {
      const a = await join(first), b = await join(second)
      assert.equal(b.roomId, a.roomId, '两位玩家没有进同一间房')
      await until(() => [a, b].every(p => [a, b].every(q => p.state.players.has(q.sessionId))), '两位玩家没有互相看到')
      return [a, b] as const
    },
  }
}

/** 断开一位玩家的连接，等它自动回到原座位。 */
export async function reconnect(player: Player) {
  const id = player.sessionId, seat = player.state.players.get(id).seat
  let back = false
  player.reconnection.minUptime = 0
  player.onReconnect.once(() => { back = true })
  player.connection.transport.close()
  await until(() => back && player.state?.players?.get(id)?.seat === seat, '断线后没有回到原座位', 8000)
  assert.equal(player.sessionId, id)
}

export type Cloud = Awaited<ReturnType<typeof createCloud>>
let busy = 0
/** 内存里的云端。mode 设为 down 时请求立即失败，hang 时一直不返回。 */
export async function createCloud() {
  const dock = await createLocalDock(fileURLToPath(new URL('../..', import.meta.url)))
  const { load, save } = dock.services.projectData as Record<'load' | 'save', (request: object) => Promise<any>>
  const calls: { path: string; uid?: string; input?: any }[] = []
  let n = 0
  const write = (uid: string, path: string, input: object) => save({ path, uid, input, operationId: 'kit-' + ++n })
  const gate = (run: typeof load) => async (request: any) => {
    calls.push(structuredClone({ path: request.path, uid: request.uid, input: request.input }))
    if (cloud.mode === 'down') throw new Error('offline')
    if (cloud.mode === 'hang') return new Promise<never>(() => {})
    busy++
    try { return await run(request) } finally { busy-- }
  }
  const cloud = {
    mode: 'ok' as 'ok' | 'down' | 'hang',
    /** 房间发出的请求，按顺序记录。 */
    calls,
    services: { projectData: { load: gate(load), save: gate(save) } } as GameServices,
    rooms: dock.rooms as (server: Server) => Server,
    /** 预置一份老档。 */
    async put(uid: string, data: object, score = 0) {
      const { result } = await write(uid, '/api/base/save/load', {})
      const { result: saved } = await write(uid, '/api/base/save', { epoch: result.epoch, seq: 1, score, name: '', data })
      assert.equal(saved.stale, false)
    },
    /** 云端现存的进度，没有存过是 undefined。 */
    async saved(uid: string) {
      return (await load({ path: '/api/base/save', uid })).save?.data
    },
  }
  return cloud
}

/** 让已发出的读写和回调跑完，不推进时间。配合 t.mock.timers 使用。 */
export async function settle() {
  for (let quiet = 0; quiet < 12; quiet = busy ? 0 : quiet + 1) await new Promise(resolve => setImmediate(resolve))
}

/** 不经网络直接驱动玩法规则，适合长时间推进和读写失败。入座、开局和离座的顺序与真实房间相同。 */
export function driveRules<S extends PresenceState, I>(rules: GameRules<S, I>, cloud?: Cloud) {
  const state = rules.createState(), dock = dockServer(cloud?.services)
  const players = new Map<string, { sessionId: string; name: string; uid?: string }>()
  return {
    state,
    own: (id: string) => personal(state, id),
    /** 入座。读档在后台进行，需要等它时 await settle()。 */
    join(id: string, uid?: string) {
      const taken = new Set([...state.players.values()].map(p => p.seat)), slot = new PlayerSlot()
      while (taken.has(slot.seat)) slot.seat++
      slot.name = id
      const player = { sessionId: id, name: id, ...(uid ? { uid } : {}) }
      players.set(id, player)
      state.players.set(id, slot)
      void Promise.resolve().then(() => rules.playerJoined?.(state, player, dock))
        .catch(error => console.warn('playerJoined failed', error))
      if (state.phase === 'playing') return rules.addPlayer?.(state, id)
      if (state.players.size < rules.minPlayers) return
      state.round++
      rules.setupRound(state, [...state.players.keys()])
      state.phase = 'playing'
    },
    leave(id: string) {
      players.delete(id)
      state.players.delete(id)
      rules.removePlayer?.(state, id)
    },
    /** 先过 isInput 校验再执行，返回房间的裁定。 */
    send(id: string, input: unknown): InputResult {
      assert.ok(rules.isInput(input), '不是合法操作 ' + JSON.stringify(input))
      return rules.applyInput(state, id, input, { player: players.get(id)!, dock })
    },
    /** 按固定步长推进 tick。用了 t.mock.timers 时先自行推进时钟。 */
    run(ms: number, step = 50) { for (let at = 0; at < ms; at += step) rules.tick?.(state, step) },
  }
}
