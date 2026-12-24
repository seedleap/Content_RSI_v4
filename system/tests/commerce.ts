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
  edit('src/view.ts', "import type { Progress } from './continuity'", "import type { Progress } from './continuity'\nimport { purchasesOf } from '../server/shared/purchases'")
  edit('src/view.ts', 'toView(_state: unknown, _sessionId: string): { progress: Progress } {\n  return { progress: \'ready\' }',
    `toView(state: any, id: string) {
  const save = state?.details?.get(id)?.save
  return { progress: 'ready' as Progress, coins: save ? JSON.parse(save).coins as number : 0,
    crowns: [...state?.crowns?.keys() ?? []] as string[], purchases: purchasesOf(state, id) }`)
  edit('src/Game.tsx', "import { SharedScene } from './SharedScene'", "import { SharedScene } from './SharedScene'\nimport { Shop } from './Shop'\nimport { useCommerce } from './commerce'")
  edit('src/Game.tsx', "  const score = game.room.me?.score ?? 0\n", "  const score = game.room.me?.score ?? 0\n  const commerce = useCommerce(game, game.view?.purchases)\n")
  edit('src/Game.tsx', '}}>{score}</button></>', `}}>{score}</button>
    <output data-probe-coins>{game.view?.coins ?? 0}</output><output data-probe-crowns>{game.view?.crowns.length ?? 0}</output>
    <div data-lp-hud><Shop commerce={commerce} /></div></>`)
}
