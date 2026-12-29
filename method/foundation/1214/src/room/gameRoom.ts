// Host-owned multiplayer client kit. The host replaces src/room/ on every task:
// do not edit it; put game-specific code in your own files (src/view.ts, UI).
import type { Room } from '@colyseus/sdk';

export type RoomPhase = 'lobby' | 'playing' | 'ended';
export type PlayerInfo = { sessionId: string; seat: number; name: string; ready: boolean; score: number };
/** Everything the foundation owns, as a plain snapshot for rendering. */
export type RoomView = {
  phase: RoomPhase;
  round: number;
  timeLeftMs: number;
  /** Winning sessionId, 'draw', or '' while undecided. */
  winner: string;
  /** sessionId allowed to act in turn-based games; '' when everyone acts at once. */
  turn: string;
  minPlayers: number;
  maxPlayers: number;
  /** Rounds start and restart by themselves; there is no readiness step. */
  autoStart: boolean;
  players: readonly PlayerInfo[];
  /** Undefined until the server has seated this client. */
  me?: PlayerInfo;
  myTurn: boolean;
};
/** Game-owned conversion from decoded state to what the game draws. */
export type ToView<V> = (state: any, sessionId: string) => V;

type Slot = { seat: number; name: string; ready: boolean; score: number };
type BaseState = { phase?: string; round?: number; timeLeftMs?: number; winner?: string; turn?: string;
  minPlayers?: number; maxPlayers?: number; autoStart?: boolean; players?: { forEach(cb: (value: Slot, key: string) => void): void } };

/** The first full state can arrive after join; until then there is nothing to read. */
export function decodedState(state: unknown): BaseState | undefined {
  const value = state as BaseState | undefined;
  return value && value.players !== undefined ? value : undefined;
}

type RoomHeader = {
  phase: RoomPhase;
  round: number;
  timeLeftMs: number;
  winner: string;
  turn: string;
  minPlayers: number;
  maxPlayers: number;
  autoStart: boolean;
  myTurn: boolean;
  meSessionId: string | undefined;
};

type RoomTracker = {
  sessionId: string;
  header: RoomHeader;
  /** Authoritative roster in MapSchema iteration order (never shared with callers). */
  order: PlayerInfo[];
  /** Authoritative roster sorted by seat (never shared with callers). */
  sorted: PlayerInfo[];
};

function samePlayer(a: PlayerInfo, b: PlayerInfo): boolean {
  return a.sessionId === b.sessionId && Object.is(a.seat, b.seat) && a.name === b.name &&
    a.ready === b.ready && Object.is(a.score, b.score);
}

function samePlayers(a: readonly PlayerInfo[], b: readonly PlayerInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!samePlayer(a[i]!, b[i]!)) return false;
  return true;
}

function sameTrackerCore(a: RoomTracker, b: RoomTracker): boolean {
  return a.header.phase === b.header.phase && Object.is(a.header.round, b.header.round) &&
    a.header.turn === b.header.turn && a.header.winner === b.header.winner && samePlayers(a.sorted, b.sorted);
}

function sameTrackerView(a: RoomTracker, b: RoomTracker): boolean {
  return sameTrackerCore(a, b) && a.sessionId === b.sessionId &&
    Object.is(a.header.timeLeftMs, b.header.timeLeftMs) &&
    Object.is(a.header.minPlayers, b.header.minPlayers) &&
    Object.is(a.header.maxPlayers, b.header.maxPlayers) &&
    a.header.autoStart === b.header.autoStart && a.header.myTurn === b.header.myTurn &&
    a.header.meSessionId === b.header.meSessionId;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Structural equality for freshly constructed plain snapshots.
 * Shared object/array references (including shallow-frozen wrappers or reused view roots),
 * Symbol-keyed objects/arrays, and arrays with extra own properties conservatively return false
 * so in-place mutations never suppress UI updates.
 */
function samePlainValue(a: unknown, b: unknown, depth = 0): boolean {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return Object.is(a, b);
  }
  if (a === b || depth >= 8) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length ||
        Object.getPrototypeOf(a) !== Array.prototype || Object.getPrototypeOf(b) !== Array.prototype) {
      return false;
    }
    // Dense plain arrays with no extra own (enumerable, non-enumerable, or Symbol) keys have exactly length + 1 own keys.
    if (Reflect.ownKeys(a).length !== a.length + 1 || Reflect.ownKeys(b).length !== b.length + 1) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(a, i) || !Object.prototype.hasOwnProperty.call(b, i) ||
          !samePlainValue(a[i], b[i], depth + 1)) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(b) || !isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Reflect.ownKeys(a);
  const keysB = Reflect.ownKeys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (typeof key === 'symbol') return false;
    if (!Object.prototype.hasOwnProperty.call(b, key) || !samePlainValue(a[key], b[key], depth + 1)) return false;
  }
  return true;
}

function buildRoomSnapshot(state: unknown, sessionId: string): { view: RoomView; tracker: RoomTracker } {
  const base = decodedState(state);
  const publicPlayers: PlayerInfo[] = [];
  const privateOrder: PlayerInfo[] = [];
  base?.players?.forEach((player, id) => {
    const info: PlayerInfo = { sessionId: id, seat: player.seat, name: player.name, ready: player.ready, score: player.score };
    publicPlayers.push(info);
    privateOrder.push({ ...info });
  });
  publicPlayers.sort((a, b) => a.seat - b.seat);
  const privateSorted = privateOrder.slice().sort((a, b) => a.seat - b.seat);
  const me = publicPlayers.find(player => player.sessionId === sessionId);
  const phase = (base?.phase ?? 'lobby') as RoomPhase;
  const turn = base?.turn ?? '';
  const header: RoomHeader = {
    phase, round: base?.round ?? 0, timeLeftMs: base?.timeLeftMs ?? 0, winner: base?.winner ?? '', turn,
    minPlayers: base?.minPlayers ?? 2, maxPlayers: base?.maxPlayers ?? 2, autoStart: base?.autoStart ?? false,
    myTurn: phase === 'playing' && !!me && (turn === '' || turn === sessionId),
    meSessionId: me?.sessionId,
  };
  return {
    tracker: { sessionId, header, order: privateOrder, sorted: privateSorted },
    view: {
      phase: header.phase, round: header.round, timeLeftMs: header.timeLeftMs, winner: header.winner, turn: header.turn,
      minPlayers: header.minPlayers, maxPlayers: header.maxPlayers, autoStart: header.autoStart,
      players: publicPlayers, me, myTurn: header.myTurn,
    },
  };
}

function refreshRoomView(previousView: RoomView, previousTracker: RoomTracker, state: unknown, sessionId: string): {
  next: RoomView; tracker: RoomTracker; coreChanged: boolean;
} {
  const base = decodedState(state);
  let seen = 0;
  let inOrderMatch = sessionId === previousTracker.sessionId;
  base?.players?.forEach((player, id) => {
    if (inOrderMatch) {
      const prior = previousTracker.order[seen];
      if (!prior || prior.sessionId !== id || !Object.is(prior.seat, player.seat) || prior.name !== player.name ||
          prior.ready !== player.ready || !Object.is(prior.score, player.score)) {
        inOrderMatch = false;
      }
    }
    seen++;
  });
  if (inOrderMatch && seen === previousTracker.order.length) {
    const prevHeader = previousTracker.header;
    const phase = (base?.phase ?? 'lobby') as RoomPhase;
    const round = base?.round ?? 0;
    const timeLeftMs = base?.timeLeftMs ?? 0;
    const winner = base?.winner ?? '';
    const turn = base?.turn ?? '';
    const minPlayers = base?.minPlayers ?? 2;
    const maxPlayers = base?.maxPlayers ?? 2;
    const autoStart = base?.autoStart ?? false;
    const myTurn = phase === 'playing' && prevHeader.meSessionId !== undefined && (turn === '' || turn === sessionId);
    const coreChanged = phase !== prevHeader.phase || !Object.is(round, prevHeader.round) ||
      turn !== prevHeader.turn || winner !== prevHeader.winner;
    if (!coreChanged && Object.is(timeLeftMs, prevHeader.timeLeftMs) &&
        Object.is(minPlayers, prevHeader.minPlayers) && Object.is(maxPlayers, prevHeader.maxPlayers) &&
        autoStart === prevHeader.autoStart && myTurn === prevHeader.myTurn) {
      return { next: previousView, tracker: previousTracker, coreChanged: false };
    }
    const nextHeader: RoomHeader = {
      phase, round, timeLeftMs, winner, turn, minPlayers, maxPlayers, autoStart, myTurn,
      meSessionId: prevHeader.meSessionId,
    };
    const publicPlayers = previousTracker.sorted.map(player => ({ ...player }));
    const me = prevHeader.meSessionId === undefined ? undefined : publicPlayers.find(player => player.sessionId === prevHeader.meSessionId);
    return {
      tracker: { sessionId, header: nextHeader, order: previousTracker.order, sorted: previousTracker.sorted },
      coreChanged,
      next: {
        phase, round, timeLeftMs, winner, turn, minPlayers, maxPlayers, autoStart,
        players: publicPlayers, me, myTurn,
      },
    };
  }
  const built = buildRoomSnapshot(state, sessionId);
  const coreChanged = !sameTrackerCore(previousTracker, built.tracker);
  if (!coreChanged && sameTrackerView(previousTracker, built.tracker)) {
    return { next: previousView, tracker: built.tracker, coreChanged: false };
  }
  return { next: built.view, tracker: built.tracker, coreChanged };
}

export function toRoomView(state: unknown, sessionId: string): RoomView {
  return buildRoomSnapshot(state, sessionId).view;
}

/** Readiness for connecting: the server has seated this session. */
export function isSeated(room: { state: unknown; sessionId: string }): boolean {
  return toRoomView(room.state, room.sessionId).me !== undefined;
}

/** The room code players read out and type is the room's own Colyseus ID, exactly as the
 * server assigned it (case-sensitive). It names a room in the player's own Region. */
export const ROOM_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const INVALID_ROOM_ID = 'That is not a room code';

/** What a player typed, trimmed; anything that cannot be a room ID is an error. */
export function parseRoomId(input: string): string {
  const roomId = input.trim();
  if (!roomId) throw new Error('Enter a room code');
  if (!ROOM_ID.test(roomId)) throw new Error(INVALID_ROOM_ID);
  return roomId;
}

/** Accept an invite endpoint only when it is one of the platform's gateways
 * serving a game path (`/g/<gameId>/`). `gateways` are trusted origins. */
export function isTrustedEndpoint(endpoint: string, gateways: readonly string[]): boolean {
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  const origins = new Set(gateways.flatMap(gateway => { try { return [new URL(gateway).origin]; } catch { return []; } }));
  return origins.has(url.origin) && /^\/g\/[A-Za-z0-9._-]{1,128}\/?$/.test(url.pathname);
}

/** Game-owned adapter: decoded Schema stays inside it; renderers receive plain frames. */
export type FrameAdapter<I, F> = {
  frame(now: number, intent: I): F;
  dispose(): void;
};
export type GameRoomOptions<I, F> = {
  /** Created once per joined room, disposed on leave/retry/unmount. May bind in the lobby. */
  bindFrame?(room: Room<any>, connection?: { canSend(): boolean }): FrameAdapter<I, F>;
  /** Optional check for new admissions. An existing Room can keep running and reconnect. */
  canEnter?(): boolean;
  /** UI snapshot cadence; native frame adapters default to 100 ms. Legacy default: every patch. */
  uiIntervalMs?: number;
};

export type RoomNoticeEvent = Readonly<{
  reason: string;
  code?: string;
  params?: Readonly<Record<string, string | number>>;
}>;

export type GameStore<V, I, F = V, Action = I> = {
  subscribe(listener: () => void): () => void;
  /** Latest snapshots; also safe to read every animation frame. */
  getRoom(): RoomView;
  getView(): V;
  isSynchronized(): boolean;
  /** Last server rejection for this client, e.g. "It is not your turn". */
  getNotice(): string | undefined;
  /** Optional structured rejection event carrying stable `code` and `params` for client-side localization. */
  getNoticeEvent?(): RoomNoticeEvent | undefined;
  /** One call per render frame. This advances native input and reads display poses. */
  frame(now: number, intent: I): F | undefined;
  send(input: Action): void;
  setReady(ready: boolean): void;
  setName?(name: string): void;
  readonly roomId: string;
  dispose(): void;
};

type JoinedRoom = Pick<Room<any>, 'state' | 'sessionId' | 'roomId' | 'send' | 'onStateChange' | 'onMessage'> &
  Partial<Pick<Room<any>, 'connection' | 'reconnection' | 'onDrop' | 'onReconnect'>>;

type RoomCapsRecord = {
  profileName: boolean;
  onProfileName?: () => void;
  detach?: () => void;
};
const roomCaps = new WeakMap<object, RoomCapsRecord>();

/**
 * Subscribe to optional Room Kit capability notices (`__loopit_caps`) as soon as a Room instance
 * is created so announcements arriving before `bind()` (e.g. during Dock `sandbox.attach()`) are cached.
 */
export function observeRoomCapabilities(room: Pick<JoinedRoom, 'onMessage'> | null | undefined): RoomCapsRecord | undefined {
  if (!room || typeof room !== 'object') return undefined;
  let rec = roomCaps.get(room);
  if (!rec) {
    rec = { profileName: false };
    roomCaps.set(room, rec);
    if (typeof room.onMessage === 'function') {
      rec.detach = room.onMessage('__loopit_caps', (message: { profileName?: unknown }) => {
        if (message?.profileName !== true) return;
        rec!.profileName = true;
        rec!.onProfileName?.();
      });
    }
  }
  return rec;
}

export function releaseRoomCapabilities(room: object | null | undefined): void {
  if (!room || typeof room !== 'object') return;
  const rec = roomCaps.get(room);
  if (!rec) return;
  rec.onProfileName = undefined;
  rec.detach?.();
  roomCaps.delete(room);
}

/** UI snapshots and frame simulation have separate clocks. Legacy games retain
 * every-patch publishing; movement adapters can render without React updates. */
export function createGameStore<V, I, F = V, Action = I>(room: JoinedRoom, toView: ToView<V>,
  options: { adapter?: FrameAdapter<I, F>; uiIntervalMs?: number; canSend?(): boolean } = {}): GameStore<V, I, F, Action> {
  const listeners = new Set<() => void>();
  let active = true;
  let synchronized = true, awaitingSnapshot = false;
  const dropped = () => {
    notice = undefined;
    noticeEvent = undefined;
    if (options.canSend) {
      publish();
      return;
    }
    const wasSynchronized = synchronized;
    synchronized = awaitingSnapshot = false;
    publish(wasSynchronized);
  };
  const reconnected = () => { awaitingSnapshot = true; };
  const canSend = () => active && (options.canSend?.() ??
    (synchronized && room.connection?.isOpen !== false && !room.reconnection?.isReconnecting));
  const initialRoom = buildRoomSnapshot(room.state, room.sessionId);
  let roomView = initialRoom.view;
  let roomTracker = initialRoom.tracker;
  let view = toView(decodedState(room.state), room.sessionId);
  let dirty = false;
  let viewChanged = false;
  let notice: string | undefined;
  let noticeEvent: RoomNoticeEvent | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const interval = Math.max(0, options.uiIntervalMs ?? (options.adapter ? 100 : 0));
  const getView = () => {
    if (dirty) {
      const next = toView(decodedState(room.state), room.sessionId);
      if (!interval || !samePlainValue(view, next)) {
        view = next;
        viewChanged = true;
      }
      dirty = false;
    }
    return view;
  };
  const isSynchronized = () => active && (options.canSend?.() ?? synchronized);
  let publishedRoom = roomView;
  let publishedView = view;
  let publishedNotice = notice;
  let publishedNoticeEvent = noticeEvent;
  let publishedSynchronized = isSynchronized();
  const publish = (force = false) => {
    if (pending !== undefined) clearTimeout(pending);
    pending = undefined;
    if (!active) return;
    getView();
    const nextSynchronized = isSynchronized();
    if (!force && roomView === publishedRoom && !viewChanged && view === publishedView &&
        notice === publishedNotice && noticeEvent === publishedNoticeEvent && nextSynchronized === publishedSynchronized) {
      return;
    }
    publishedRoom = roomView;
    publishedView = view;
    viewChanged = false;
    publishedNotice = notice;
    publishedNoticeEvent = noticeEvent;
    publishedSynchronized = nextSynchronized;
    listeners.forEach(listener => listener());
  };
  const caps = observeRoomCapabilities(room);
  let supportsProfileName = caps?.profileName === true;
  let pendingProfileName: string | undefined;
  let lastSentProfileName: string | undefined;
  const flushProfileName = () => {
    if (!supportsProfileName || !pendingProfileName || pendingProfileName === lastSentProfileName || !canSend()) return;
    lastSentProfileName = pendingProfileName;
    room.send('__loopit_profile_name', pendingProfileName);
  };
  // Phase/round, roster, ready, turn, scores and results are immediate. The timer
  // and game-owned HUD data wait for the UI cadence and skip publishing when unchanged.
  const changed = () => {
    if (!active) return;
    // Runtime-managed and embedded sessions both bind this store. The SDK emits
    // onReconnect before it decodes a new Room state; neither path may send yet.
    const resumed = awaitingSnapshot && room.connection?.isOpen !== false && !room.reconnection?.isReconnecting;
    if (resumed) {
      synchronized = true; awaitingSnapshot = false;
      flushProfileName();
    }
    const previousPhase = roomTracker.header.phase;
    const previousRound = roomTracker.header.round;
    if (!interval) {
      // Legacy non-throttled stores preserve fresh snapshots on every patch.
      const built = buildRoomSnapshot(room.state, room.sessionId);
      roomView = built.view;
      roomTracker = built.tracker;
      dirty = true;
      if (roomTracker.header.phase !== previousPhase || !Object.is(roomTracker.header.round, previousRound)) {
        notice = undefined;
        noticeEvent = undefined;
      }
      publish(true);
      return;
    }
    const refreshed = refreshRoomView(roomView, roomTracker, room.state, room.sessionId);
    roomView = refreshed.next;
    roomTracker = refreshed.tracker;
    dirty = true;
    if (roomTracker.header.phase !== previousPhase || !Object.is(roomTracker.header.round, previousRound)) {
      notice = undefined;
      noticeEvent = undefined;
    }
    // The Runtime gate opens on the authoritative patch. Publish that patch
    // with the sync state before allowing the HUD to drop its reconnect hint.
    if (refreshed.coreChanged || resumed || (options.canSend && publishedSynchronized !== isSynchronized())) publish(resumed);
    else pending ??= setTimeout(() => publish(), interval);
  };
  room.onStateChange(changed);
  room.onDrop?.(dropped);
  if (!options.canSend) room.onReconnect?.(reconnected);
  const removeRejected = room.onMessage('rejected', (message: { reason?: string; code?: string; params?: Record<string, unknown> }) => {
    if (!active) return;
    const reason = typeof message?.reason === 'string' ? message.reason : 'Not allowed';
    const code = typeof message?.code === 'string' && message.code.trim() ? message.code.trim() : undefined;
    let params: Record<string, string | number> | undefined;
    if (isPlainObject(message?.params)) {
      const clean: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(message.params)) {
        if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) clean[k] = v;
      }
      if (Object.keys(clean).length > 0) params = clean;
    }
    notice = reason;
    noticeEvent = { reason, ...(code ? { code } : {}), ...(params ? { params } : {}) };
    publish(true);
  });
  if (caps) {
    caps.onProfileName = () => {
      if (!active) return;
      supportsProfileName = true;
      flushProfileName();
    };
  }
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getRoom: () => roomView,
    getView,
    isSynchronized,
    getNotice: () => notice,
    getNoticeEvent: () => noticeEvent,
    frame: (now, intent) => active ? options.adapter?.frame(now, intent) : undefined,
    // Ordinary discrete messages remain available; native movement goes through frame().
    send(input) { if (canSend() && roomView.phase === 'playing') { notice = undefined; noticeEvent = undefined; room.send('input', input); } },
    setReady(ready) { if (canSend()) room.send('ready', ready); },
    // Only send `__loopit_profile_name` after the room advertises capability so older room servers never disconnect in production.
    setName(name) {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) return;
      pendingProfileName = trimmed;
      flushProfileName();
    },
    roomId: room.roomId,
    dispose() {
      if (!active) return;
      active = false;
      if (pending !== undefined) clearTimeout(pending);
      listeners.clear();
      room.onStateChange.remove(changed);
      room.onDrop?.remove(dropped);
      if (!options.canSend) room.onReconnect?.remove(reconnected);
      removeRejected?.();
      releaseRoomCapabilities(room);
      options.adapter?.dispose();
    },
  };
}
