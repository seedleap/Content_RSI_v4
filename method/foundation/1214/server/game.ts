import type { Server } from '@colyseus/core';
import { createGameRoom, type GameServices } from './room/foundation.js';
import { ROOM_NAME, rules } from './rules.js';

// Plugin entry the Runner loads. Keep this shape; change only the rules.
// The publisher reads id and displayName from the built file without running it,
// so both must stay plain string literals, never constants or expressions.
export const gamePlugin = {
  id: 'game', displayName: 'game',
  // The Runner passes host services (the game's Dock routes); local checks pass none.
  registerRooms(server: Server, services?: GameServices) { server.define(ROOM_NAME, createGameRoom(rules, services)); },
};
