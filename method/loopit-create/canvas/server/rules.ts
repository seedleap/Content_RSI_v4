import { PresenceState, withPresence } from './presence.js'
import type { GameRules } from './room/foundation.js'
import type { Input } from './shared/protocol.js'
export { ROOM_NAME } from './shared/protocol.js'

export class GameState extends PresenceState {}

const gameplay:GameRules<GameState,Input> = {
  start:'auto', minPlayers:1, maxPlayers:8,
  createState:()=>new GameState(),
  setupRound() {}, addPlayer() {}, removePlayer() {},
  isInput(raw):raw is Input {
    const cmd=raw as Input
    return cmd?.type==='place' && Number.isSafeInteger(cmd.seq) && cmd.seq>0 &&
      [cmd.x,cmd.y].every(n=>Number.isFinite(n) && n>=0 && n<=1)
  },
  applyInput(state,id,cmd) {
    const row=state.personal(id)
    if(cmd.seq!==Number(row.receipt)+1)return {reject:'Invalid sequence'}
    // 替换为本作的命中校验和结算。展示坐标 __pose 不参与裁定。
    row.receipt=String(cmd.seq)
  },
  result:()=>undefined,
}
export const rules=withPresence(gameplay)
