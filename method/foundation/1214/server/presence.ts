import { Schema, MapSchema, type } from '@colyseus/schema'
import { RoomState, type GameRules } from './room/foundation.js'
import { validPose, type PoseInput } from './shared/pose.js'

class Avatar extends Schema {
  @type('float32') x = 0
  @type('float32') y = 0
  @type('float32') z = 0
  @type('float32') yaw = 0
  updated = -Infinity
}
export class PresenceState extends RoomState {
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
      const now = performance.now()
      if (now - avatar.updated < 50) return { keepTurn: true }
      avatar.updated = now
      avatar.x = input.x
      avatar.y = input.y
      avatar.z = input.z
      avatar.yaw = input.yaw
      if (!state.poses.has(id)) state.poses.set(id, avatar)
      return { keepTurn: true }
    },
    removePlayer(state, id) {
      state.poses.delete(id)
      game.removePlayer?.(state, id)
    },
    setupRound(state, ids) {
      state.poses.clear()
      game.setupRound(state, ids)
    },
  }
}
