// 付费权益进房间。不调用 withCommerce 的作品不受影响。
// 房间不能读写付费余额，只读玩家本人会话已核销并存好的记录，交给作品写进玩法状态和存档。
import { saveRetryDelay } from './cloudSave.js'
import type { PresenceState } from './presence.js'
import type { DockServer, GameRules } from './room/foundation.js'
import { readPurchases, type Counts, type Purchases } from './shared/purchases.js'
export type { Counts, Purchases } from './shared/purchases.js'

type Refresh = { type: '__commerce' }
const isRefresh = (raw: unknown): raw is Refresh => (raw as Refresh | null)?.type === '__commerce'

/**
 * 算出还没进存档的份数。claimed 与发放的内容要写进同一份存档：存档写成了就不会再发，
 * 没写成下次读旧档会重新算出同样的份数。退款不倒扣已发的消耗品。
 */
export function claim(claimed: Counts | undefined, granted: Counts) {
  const items: { asset: string; count: number }[] = []
  const next: Record<string, number> = { ...claimed }
  for (const [asset, total] of Object.entries(granted)) {
    const count = total - (next[asset] ?? 0)
    if (count <= 0) continue
    items.push({ asset, count })
    next[asset] = total
  }
  return { items, claimed: next }
}

type Options<S> = {
  /**
   * 把整份权益应用到这位玩家。入座后调用一次，之后每次有新权益再调用。
   * 本人存档还没读到时返回 false，底座稍后再来，不会丢。
   */
  apply(state: S, playerId: string, purchases: Purchases): void | boolean
}
type Seat = { alive: boolean; running: boolean; again: boolean; rev: number; wake?: () => void; pull(): void }

export function withCommerce<S extends PresenceState, I>(game: GameRules<S, I>, options: Options<S>): GameRules<S, I | Refresh> {
  // rules 由所有房间共用，进度按房间状态和座位分开记。
  const rooms = new WeakMap<S, Map<string, Seat>>()

  function open(state: S, id: string, uid: string, dock: DockServer) {
    const seat: Seat = { alive: true, running: false, again: false, rev: -1, pull: () => { void run() } }
    const pause = (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(done, ms)
      function done() { clearTimeout(timer); seat.wake = undefined; resolve() }
      seat.wake = done
    })
    const here = () => seat.alive && state.players.has(id)
    function deliver(next: Purchases) {
      if (next.rev < seat.rev) return true
      if (next.rev > seat.rev && options.apply(state, id, next) === false) return false
      seat.rev = next.rev
      state.personal(id).purchases = JSON.stringify(next)
      return true
    }
    async function run() {
      if (seat.running) { seat.again = true; return }
      seat.running = true
      for (let failures = 0; here();) {
        seat.again = false
        try {
          const next = readPurchases(await dock.query('/api/commerce/state', { uid }))
          while (here() && !deliver(next)) await pause(500)
          // 玩家的刷新请求可能很密，合并后最多每秒读一次。
          await pause(1000)
          failures = 0
          if (!seat.again) break
        } catch (error) {
          console.warn('[commerce] purchases were not applied, retrying', (error as Error)?.message ?? error)
          await pause(saveRetryDelay(failures++))
        }
      }
      seat.running = false
    }
    let seats = rooms.get(state)
    if (!seats) rooms.set(state, seats = new Map())
    seats.set(id, seat)
    seat.pull()
  }

  return {
    ...game,
    isInput: (raw): raw is I | Refresh => isRefresh(raw) || game.isInput(raw),
    applyInput(state, id, input, context) {
      if (!isRefresh(input)) return game.applyInput(state, id, input as I, context)
      // 只提醒房间重读，不带任何数量。买了什么以平台记录为准。
      rooms.get(state)?.get(id)?.pull()
      return { keepTurn: true }
    },
    playerJoined(state, player, dock) {
      // 游客和没有云端的本机房间没有可读的权益。
      if (player.uid && dock.available && state.players.has(player.sessionId)) open(state, player.sessionId, player.uid, dock)
      return game.playerJoined?.(state, player, dock)
    },
    removePlayer(state, id) {
      const seat = rooms.get(state)?.get(id)
      if (seat) {
        seat.alive = false
        seat.wake?.()
        rooms.get(state)!.delete(id)
      }
      game.removePlayer?.(state, id)
    },
  }
}
