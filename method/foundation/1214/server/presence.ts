import { Schema, MapSchema, type, view } from '@colyseus/schema'
import { RoomState, type GameRules } from './room/foundation.js'
import { validPose, type PoseInput } from './shared/pose.js'

class Avatar extends Schema {
  @type('float32') x = 0
  @type('float32') y = 0
  @type('float32') z = 0
  @type('float32') yaw = 0
  @type('uint32') t = 0
}
// Individual progress is opt-in. Only the owner's StateView includes this row.
class Personal extends Schema {
  @type('string') frame = ''
  @type('string') save = ''
  @type('string') receipt = ''
  /** 房间已生效的付费权益，只由 withCommerce 写入。没开内购时一直为空，不产生流量。 */
  @type('string') purchases = ''
}

export class PresenceState extends RoomState {
  @view() @type({ map: Personal }) details = new MapSchema<Personal>()
  personal(id: string) {
    if (!this.players.has(id)) throw new Error('Player is not seated')
    let row = this.details.get(id)
    if (!row) this.details.set(id, row = new Personal())
    return row
  }
  @type({ map: Avatar }) poses = new MapSchema<Avatar>()
}

export function withPresence<S extends PresenceState, I>(game: GameRules<S,I>): GameRules<S,I | PoseInput> {
  return {
    ...game,
    isInput(raw): raw is I | PoseInput {
      return (raw as PoseInput)?.type === '__pose' ? validPose(raw) : game.isInput(raw)
    },
    applyInput(state, id, input, ctx) {
      if (!validPose(input)) return game.applyInput(state, id, input as I, ctx)
      const avatar = state.poses.get(id) ?? new Avatar()
      // Colyseus coalesces writes within a patch. Retain the last position even
      // when two samples arrive together after a network stall.
      avatar.x = input.x
      avatar.y = input.y
      avatar.z = input.z
      avatar.yaw = input.yaw
      avatar.t = input.t ?? Math.round(performance.now())
      if (!state.poses.has(id)) state.poses.set(id, avatar)
      return { keepTurn: true }
    },
    removePlayer(state, id) {
      state.poses.delete(id)
      state.details.delete(id)
      game.removePlayer?.(state, id)
    },
    setupRound(state, ids) {
      state.poses.clear()
      game.setupRound(state, ids)
    },
  }
}
