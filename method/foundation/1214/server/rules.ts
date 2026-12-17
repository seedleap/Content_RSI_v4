import { PresenceState, withPresence } from './presence.js'
import { type GameRules } from './room/foundation.js'
import type { Input } from './shared/protocol.js'
export { ROOM_NAME } from './shared/protocol.js'

// 在这里为游戏增加需要同步的 Schema 字段。座位和玩家身份由 RoomKit 管理。
export class GameState extends PresenceState {}

const capacity = Number(process.env.MAX_PLAYERS_PER_ROOM)
const gameplay: GameRules<GameState, Input> = {
  start: 'auto',
  minPlayers: 1,
  maxPlayers: Number.isInteger(capacity) && capacity > 0 ? Math.min(8, capacity) : 8,
  createState: () => new GameState(),
  setupRound() {},
  addPlayer() {},
  removePlayer() {},

  // 尚无业务操作。新增 Input 时在此校验消息，再由房间裁定结果。
  isInput: (_raw): _raw is Input => false,
  applyInput() {},
  result: () => undefined,
}
export const rules = withPresence(gameplay)
