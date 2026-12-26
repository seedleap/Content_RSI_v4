// 开启内购的样例：一件同房可见的永久商品，一件写进云存档的消耗品。只在本机模拟平台上购买，不产生真实订单。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { testPng } from './png.ts'

const icon = 'public/assets/image/shop@r1.png'
export const products = [
  {product_id:'gold_crown', product_version:1, title:'Gold Crown', icon_uri:icon, price_platform_coins:79, enabled:true,
    reward:{effect_key:'add_coins', effect_version:1, params:{asset_id:'gold_crown', amount:1}}},
  {product_id:'coin_pouch', product_version:1, title:'Coin Pouch', icon_uri:icon, price_platform_coins:49, enabled:true,
    reward:{effect_key:'add_coins', effect_version:1, params:{asset_id:'coin_ticket', amount:1}}},
]
const rules = `import { MapSchema, type } from '@colyseus/schema'
import { createDockSaveAdapter, createSaver } from './cloudSave.js'
import { claim, withCommerce, type Counts } from './commerce.js'
import { PresenceState, withPresence } from './presence.js'
import { type GameRules } from './room/foundation.js'
import type { Input } from './shared/protocol.js'
export { ROOM_NAME } from './shared/protocol.js'

type Save = { coins: number; claimed: Counts }
type Seat = { save: Save; loaded: boolean; saver?: ReturnType<typeof createSaver<Save>> }
const seats = new Map<string, Seat>()

export class GameState extends PresenceState {
  // 永久外观给全房看。
  @type({ map: 'boolean' }) crowns = new MapSchema<boolean>()
}
const show = (state: GameState, id: string, seat: Seat) => {
  if (state.players.has(id)) state.personal(id).save = JSON.stringify({ coins: seat.save.coins })
}
const gameplay: GameRules<GameState, Input> = {
  start: 'auto', minPlayers: 1, maxPlayers: 255,
  createState: () => new GameState(),
  setupRound() {},
  addPlayer() {},
  isInput: (raw): raw is Input => raw === 'tap',
  applyInput(state, id) { state.players.get(id)!.score++ },
  result: () => undefined,
  playerJoined(state, player, dock) {
    const seat: Seat = { save: { coins: 0, claimed: {} }, loaded: !dock.available || !player.uid }
    seats.set(player.sessionId, seat)
    if (seat.loaded) return show(state, player.sessionId, seat)
    seat.saver = createSaver<Save>({
      ...createDockSaveAdapter<Save>(dock, { uid: player.uid, scopeId: player.sessionId,
        encode: data => ({ score: data.coins, data }), decode: save => save && save.data as Save }),
      snapshot: () => structuredClone(seat.save),
      restore(saved) { if (saved) seat.save = saved; seat.loaded = true; show(state, player.sessionId, seat) },
    })
    void seat.saver.load()
  },
  removePlayer(state, id) {
    void seats.get(id)?.saver?.flush()
    seats.delete(id)
    state.crowns.delete(id)
  },
}
export const rules = withPresence(withCommerce(gameplay, {
  apply(state, id, { owned, granted }) {
    const seat = seats.get(id)
    if (!seat?.loaded) return false
    if (owned.gold_crown) state.crowns.set(id, true)
    else state.crowns.delete(id)
    const { items, claimed } = claim(seat.save.claimed, granted)
    if (!items.length) return
    for (const { asset, count } of items) if (asset === 'coin_ticket') seat.save.coins += 500 * count
    seat.save.claimed = claimed
    seat.saver?.markDirty()
    seat.saver?.commit()
    show(state, id, seat)
  },
}))
`
// 底座的共用测试工具在这里实跑：登录同房用本作规则，读写失败用一份只存计数的小规则。
const saves = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDockSaveAdapter, createSaver } from './cloudSave.js'
import { PresenceState, withPresence } from './presence.js'
import type { GameRules } from './room/foundation.js'
import { createCloud, driveRules, openRoom, own, reconnect, settle, until } from './tests/kit.js'

test('signed-in players each get their own save in one room', { timeout: 20_000 }, async t => {
  const cloud = await createCloud()
  await cloud.put('1001', { coins: 5, claimed: {} })
  const room = await openRoom(t, cloud), [a, b] = await room.pair({ uid: '1001' }, { uid: '1002' })
  await until(() => own(a).save?.coins === 5 && own(b).save?.coins === 0, 'saves did not load')
  assert.equal(a.state.details.get(b.sessionId), undefined)
  await reconnect(a)
  await until(() => own(a).save?.coins === 5, 'the save was lost on return')
  const guest = await room.join()
  await until(() => own(guest).save, 'a guest was not seated')
  assert.deepEqual(new Set(cloud.calls.filter(c => c.path.endsWith('/save/load')).map(c => c.uid)), new Set(['1001', '1002']))
})

type Save = { n: number }
function counter() {
  const seats = new Map<string, { n: number; saver: ReturnType<typeof createSaver<Save>> }>()
  const show = (state: PresenceState, id: string, st: string) => {
    if (state.players.has(id)) state.personal(id).save = JSON.stringify({ st, n: seats.get(id)!.n })
  }
  const game: GameRules<PresenceState, 'add'> = {
    start: 'auto', minPlayers: 1, maxPlayers: 9, createState: () => new PresenceState(), setupRound() {}, addPlayer() {}, result: () => undefined,
    isInput: (raw): raw is 'add' => raw === 'add',
    applyInput(state, id) {
      const seat = seats.get(id)!
      if (!seat.saver.isLoaded()) return { reject: 'loading' }
      seat.n++; seat.saver.markDirty(); seat.saver.commit(); show(state, id, 'ready')
    },
    async playerJoined(state, player, dock) {
      const id = player.sessionId, seat = { n: 0 } as { n: number; saver: ReturnType<typeof createSaver<Save>> }
      seats.set(id, seat)
      seat.saver = createSaver<Save>({
        ...createDockSaveAdapter<Save>(dock, { uid: player.uid!, scopeId: id, encode: data => ({ score: data.n, data }), decode: row => row && row.data as Save }),
        snapshot: () => ({ n: seat.n }), restore(saved) { seat.n = saved?.n ?? 0; show(state, id, 'ready') },
        onError: (_error, phase) => { if (phase === 'load') show(state, id, 'retrying') },
      })
      await seat.saver.load()
    },
    tick(state) { for (const [id, seat] of seats) if (seat.saver?.isSuperseded()) show(state, id, 'failed') },
    removePlayer(_state, id) { void seats.get(id)?.saver?.flush(); seats.delete(id) },
  }
  return withPresence(game)
}

test('empty first visit, saved on leave, read back, never crossed between players', async () => {
  const cloud = await createCloud(), one = driveRules(counter(), cloud)
  one.join('a', '1'); one.join('b', '2')
  assert.equal(one.state.phase, 'playing')
  assert.deepEqual([...one.state.players.values()].map(p => p.seat), [0, 1])
  await settle()
  assert.deepEqual(one.own('a').save, { st: 'ready', n: 0 })
  assert.equal(await cloud.saved('1'), undefined)
  one.send('a', 'add'); one.send('a', 'add')
  assert.throws(() => one.send('a', 'other'))
  one.leave('a'); one.leave('b')
  await settle()
  assert.deepEqual(await cloud.saved('1'), { n: 2 })
  const two = driveRules(counter(), cloud)
  two.join('c', '1'); two.join('d', '2')
  await settle()
  assert.deepEqual([two.own('c').save.n, two.own('d').save.n], [2, 0])
})

test('a failed or stalled read is not an empty save, and a newer session wins', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 })
  const cloud = await createCloud()
  await cloud.put('1', { n: 7 })
  cloud.mode = 'down'
  const here = driveRules(counter(), cloud)
  here.join('a', '1'); await settle()
  assert.equal(here.own('a').save.st, 'retrying')
  assert.deepEqual(here.send('a', 'add'), { reject: 'loading' })
  cloud.mode = 'hang'
  t.mock.timers.tick(2_000); await settle()
  t.mock.timers.tick(8_000); await settle()
  assert.equal(here.own('a').save.st, 'retrying')
  cloud.mode = 'ok'
  t.mock.timers.tick(30_000); await settle()
  assert.deepEqual(here.own('a').save, { st: 'ready', n: 7 })

  const there = driveRules(counter(), cloud)
  there.join('z', '1'); await settle()
  there.send('z', 'add'); await settle()
  here.send('a', 'add'); await settle()
  here.run(50)
  assert.equal(here.own('a').save.st, 'failed')
  assert.deepEqual(await cloud.saved('1'), { n: 8 })
  here.leave('a'); there.leave('z'); await settle()
  assert.deepEqual(await cloud.saved('1'), { n: 8 })
})
`
/** cwd 是刚写入 writeProbe 样例的底座副本。按 INTEGRATION.md 的步骤接上内购。 */
export function enableCommerce(cwd:string) {
  const made = spawnSync(process.execPath, ['scripts/commerce.mjs', 'init'], {cwd, encoding:'utf8'})
  assert.equal(made.status, 0, made.stderr)
  const edit = (file:string, from:string, to:string) => {
    const text = readFileSync(join(cwd, file), 'utf8')
    assert.ok(text.includes(from), file + ' ' + from)
    writeFileSync(join(cwd, file), text.replace(from, to))
  }
  mkdirSync(join(cwd, 'public/assets/image'), {recursive:true})
  writeFileSync(join(cwd, icon), testPng(64, 64))
  writeFileSync(join(cwd, 'public/commerce.json'), JSON.stringify({schema_version:2, assets:[
    {asset_id:'gold_crown', type:'balance', name:'Gold crown'}, {asset_id:'coin_ticket', type:'balance', name:'Coin pouch'}], products}, null, 2))
  edit('backend/src/extend.ts', 'consume: []', "consume: ['coin_ticket']")
  writeFileSync(join(cwd, 'server/rules.ts'), rules)
  writeFileSync(join(cwd, 'server/save.test.ts'), saves)
  // 花费按钮就在首屏，不用打开别的界面。
  edit('qa/game.mjs', 'export default {\n', 'export default {\n  short: [async () => {}],\n')
  edit('src/view.ts', "import type { Progress } from './continuity'", "import type { Progress } from './continuity'\nimport { purchasesOf } from '../server/shared/purchases'")
  edit('src/view.ts', 'toView(_state: unknown, _sessionId: string): { progress: Progress } {\n  return { progress: \'ready\' }',
    `toView(state: any, id: string) {
  const save = state?.details?.get(id)?.save
  return { progress: 'ready' as Progress, coins: save ? JSON.parse(save).coins as number : 0,
    crowns: [...state?.crowns?.keys() ?? []] as string[], purchases: purchasesOf(state, id) }`)
  edit('src/Game.tsx', "import { SharedScene } from './SharedScene'", "import { SharedScene } from './SharedScene'\nimport { Shop } from './Shop'\nimport { selectTopUp, useCommerce } from './commerce'")
  edit('src/Game.tsx', "  const score = game.room.me?.score ?? 0\n", "  const score = game.room.me?.score ?? 0\n  const commerce = useCommerce(game, game.view?.purchases)\n  const pack = selectTopUp(300 - (game.view?.coins ?? 0), [{id: 'coin_pouch', amount: 500}])\n")
  edit('src/Game.tsx', '}}>{score}</button></>', `}}>{score}</button>
    <output data-probe-coins>{game.view?.coins ?? 0}</output><output data-probe-crowns>{game.view?.crowns.length ?? 0}</output>
    <div data-lp-hud><Shop commerce={commerce} />
      <button data-probe-spend data-lp-short={pack?.id} disabled={!commerce.canBuy}
        className="absolute bottom-0 left-0 rounded-full bg-black/70 px-4 py-3 text-sm text-white"
        onClick={() => {
          for (let i = 0; i < 8; i++) game.track('feedback_state', 'spend') // 占满这一秒的埋点，购买埋点必然丢，检查仍应通过
          if (pack) void commerce.buy(pack.id)
        }}>300</button></div></>`)
}
