import type { Server } from '@colyseus/core'
import { StateView } from '@colyseus/schema'
import { createGameRoom, type GameServices } from './room/foundation.js'
import { ROOM_NAME, rules } from './rules.js'

// Preserve the plugin entry and RoomKit admission, reconnection and persistence.
export const gamePlugin = {
  id: 'game', displayName: 'game',
  registerRooms(server: Server, services?: GameServices) {
    const Base = createGameRoom(rules, services)
    class GameRoom extends Base {
      async onJoin(...args: Parameters<InstanceType<typeof Base>['onJoin']>) {
        await super.onJoin(...args)
        const [client] = args
        if (!this.state.players.has(client.sessionId)) return
        // The SDK transfers this view when the same seat reconnects.
        client.view = new StateView()
        client.view.add(this.state.personal(client.sessionId))
      }
      onLeave(...args: Parameters<InstanceType<typeof Base>['onLeave']>) {
        try { super.onLeave(...args) }
        finally { args[0].view?.dispose() }
      }
    }
    server.define(ROOM_NAME, GameRoom)
  },
}
