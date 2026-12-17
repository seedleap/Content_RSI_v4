/** Own one connection attempt, Room and adapter together. Assets/UI are consumers,
 * not dependencies that recreate this owner. connect must await initial state. */
import { leaveRoom, type ReleasableRoom } from './roomConnection.js';

type Signal<F extends (...args: any[]) => void> = {
  (listener: F): unknown;
  remove(listener: F): unknown;
};
export interface SessionRoom extends ReleasableRoom {
  onLeave: Signal<(code: number, reason?: string) => void>;
  onError: Signal<(code: number, message?: string) => void>;
  /** The SDK reconnects on its own after an unintended drop; these report it. */
  onDrop?: Signal<(code: number, reason?: string) => void>;
  onReconnect?: Signal<() => void>;
  onStateChange?: Signal<() => void>;
}
/** `reconnecting` is true while a dropped connection is being restored: keep showing
 * the game (its state is kept) with a small "Reconnecting…" notice. */
export type SessionStatus =
  | { phase: 'connecting' | 'idle' }
  | { phase: 'connected'; reconnecting?: boolean }
  | { phase: 'failed' | 'disconnected'; message: string; code?: number };

export function createGameSession<R extends SessionRoom, A extends { dispose(): void }>(options: {
  connect(signal: AbortSignal): Promise<R>;
  canBind?(): boolean;
  bind(room: R): A;
  status(value: SessionStatus): void;
}) {
  let generation = 0;
  let abort: AbortController | undefined;
  let current: { room: R; adapter: A; acceptsActions(): boolean; detach(): void } | undefined;
  const clear = () => {
    generation++;
    abort?.abort(); abort = undefined;
    const previous = current; current = undefined;
    if (previous) {
      previous.detach();
      try { previous.adapter.dispose(); } finally { leaveRoom(previous.room); }
    }
  };
  return {
    get adapter(): A | undefined { return current?.adapter; },
    get acceptsActions(): boolean { return current?.acceptsActions() ?? false; },
    async start(): Promise<void> {
      clear();
      const ticket = generation;
      const attempt = new AbortController(); abort = attempt;
      options.status({ phase: 'connecting' });
      let joined: R | undefined;
      try {
        joined = await options.connect(attempt.signal);
        if (ticket !== generation) { leaveRoom(joined); return; }
        if (options.canBind?.() === false) {
          leaveRoom(joined);
          clear();
          options.status({ phase: 'idle' });
          return;
        }
        const room = joined;
        const adapter = options.bind(room);
        const left = (code: number, reason?: string) => {
          if (ticket !== generation) return;
          clear();
          options.status({ phase: 'disconnected', code, message: reason || `Room closed (${code})` });
        };
        const error = (code: number | undefined, message?: string) => {
          if (ticket !== generation) return;
          // The SDK forwards raw WebSocket errors without a code before onDrop/onLeave.
          // Let that close event decide recovery; protocol errors still end the session.
          if (code === undefined) return;
          clear();
          options.status({ phase: 'failed', code, message: message || `Room error (${code})` });
        };
        let synchronized = true;
        let waitingForSnapshot = false;
        const dropped = () => {
          if (ticket !== generation) return;
          synchronized = waitingForSnapshot = false;
          options.status({ phase: 'connected', reconnecting: true });
        };
        const snapshot = () => {
          if (ticket !== generation || !waitingForSnapshot || room.connection?.isOpen === false) return;
          waitingForSnapshot = false;
          synchronized = true;
          options.status({ phase: 'connected' });
        };
        const restored = () => {
          if (ticket !== generation) return;
          // In the pinned SDK, the handshake signal precedes the full Room state.
          waitingForSnapshot = true;
          if (!room.onStateChange) snapshot();
        };
        current = { room, adapter, acceptsActions: () => synchronized && room.connection?.isOpen !== false, detach() {
          room.onLeave.remove(left); room.onError.remove(error);
          room.onDrop?.remove(dropped); room.onReconnect?.remove(restored);
          room.onStateChange?.remove(snapshot);
        } };
        room.onLeave(left); room.onError(error);
        room.onDrop?.(dropped); room.onReconnect?.(restored);
        room.onStateChange?.(snapshot);
        options.status({ phase: 'connected' });
      } catch (error) {
        if (joined && current?.room !== joined) leaveRoom(joined);
        if (ticket !== generation) return;
        clear();
        options.status({ phase: 'failed', message: error instanceof Error ? error.message : String(error) });
      }
    },
    stop() { clear(); options.status({ phase: 'idle' }); },
  };
}
