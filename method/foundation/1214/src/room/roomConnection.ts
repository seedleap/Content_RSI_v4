import type { Room } from "@colyseus/sdk";

export type ConnectionPhase = "resolving" | "joining" | "synchronizing" | "connected";

/** Before the first decoded state, even reflected root collections may be absent. */
export type InitialStateRoom<State> = Omit<Room<State>, "state"> & {
  readonly state: Partial<Room<State>["state"]> | undefined;
};

function cancelled(): Error {
  return new DOMException("Connection cancelled", "AbortError");
}

export type ReleasableRoom = Pick<Room<any>, "leave"> & {
  readonly connection?: { readonly isOpen: boolean };
  onReconnect?(listener: () => void): unknown;
  reconnection?: Pick<Room<any>["reconnection"], "enabled" | "isReconnecting" | "enqueuedMessages">;
};
const awaitingRelease = new WeakSet<ReleasableRoom>();

/** Release a live Room, including one returned after a cancelled join. */
export function leaveRoom(room: ReleasableRoom): void {
  const leave = () => {
    try { void room.leave().catch(() => undefined); } catch { /* Already closed. */ }
  };
  const release = () => {
    if (awaitingRelease.has(room)) return;
    if (room.reconnection?.isReconnecting && room.onReconnect) {
      // The pinned SDK cannot send Leave on a dropped socket or cancel a
      // scheduled retry. Stop future retries and discard offline gameplay.
      // If the scheduled retry succeeds, let its handshake finish, then leave.
      awaitingRelease.add(room);
      room.reconnection.enabled = false;
      room.reconnection.enqueuedMessages.length = 0;
      room.onReconnect(() => queueMicrotask(leave));
    } else if (room.connection?.isOpen !== false) {
      leave();
    }
  };
  // onDrop fires just before the SDK marks the Room as reconnecting.
  if (room.connection?.isOpen === false) queueMicrotask(release);
  else release();
}

function bounded<T>(
  work: Promise<T>, signal: AbortSignal, timeoutMs: number,
  lateResult?: (value: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error !== undefined) reject(error);
      else resolve(value as T);
    };
    const abort = () => finish(cancelled());
    const timer = setTimeout(() => finish(new Error("Connection timed out")), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    work.then(value => {
      if (settled) lateResult?.(value);
      else finish(undefined, value);
    }, error => finish(error));
    if (signal.aborted) abort();
  });
}

export function waitForInitialState<State>(
  room: Room<State>, isReady: (room: InitialStateRoom<State>) => boolean,
  signal: AbortSignal, timeoutMs = 15_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      room.onStateChange.remove(check);
      room.onError.remove(error);
      room.onLeave.remove(left);
      signal.removeEventListener("abort", abort);
    };
    const finish = (reason?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (reason !== undefined) reject(reason);
      else resolve();
    };
    const check = () => {
      try { if (isReady(room)) finish(); } catch (reason) { finish(reason); }
    };
    const error = (_code: number, message?: string) => finish(new Error(message || "Room error"));
    const left = () => finish(new Error("Room closed before initial state"));
    const abort = () => finish(cancelled());
    const timer = setTimeout(() => finish(new Error("Initial state timed out")), timeoutMs);
    // Subscribe before checking: state may already exist, or arrive on a later patch.
    room.onStateChange(check);
    room.onError(error);
    room.onLeave(left);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else check();
  });
}

/** Query parameters address a live room; never carry credentials or player identity. */
export function readRoomInvite(href: string): { endpoint: string; roomId: string } | undefined {
  const url = new URL(href);
  const endpoint = url.searchParams.get("endpoint");
  const roomId = url.searchParams.get("roomId");
  if (endpoint === null && roomId === null) return undefined;
  if (!endpoint || !roomId?.trim()) throw new Error("Invalid room invitation: endpoint and roomId are required");
  const target = new URL(endpoint);
  if (!["http:", "https:", "ws:", "wss:"].includes(target.protocol)
    || target.username || target.password || target.hash || target.search) {
    throw new Error("Invalid room invitation endpoint");
  }
  if (url.protocol === "https:" && ["http:", "ws:"].includes(target.protocol)) {
    throw new Error("Room invitation requires a secure endpoint");
  }
  return { endpoint, roomId };
}

export function roomInviteUrl(href: string, endpoint: string, roomId: string): string {
  const url = new URL(href);
  url.searchParams.set("endpoint", endpoint);
  url.searchParams.set("roomId", roomId);
  readRoomInvite(url.href);
  return url.href;
}

/** Resolves only after game-specific required state is usable, not just JOIN_ROOM. */
export async function connectReadyRoom<State>(options: {
  resolveEndpoint: () => Promise<string>;
  /** Preparation owns its deadline and observes signal; matching starts afterwards. */
  prepareJoin?: (endpoint: string) => Promise<void>;
  join: (endpoint: string) => Promise<Room<State>>;
  joinById?: (endpoint: string, roomId: string) => Promise<Room<State>>;
  /** Explicit Room Kit intent. Legacy callers omit this to follow the current URL. */
  invite?: { endpoint: string; roomId: string } | null;
  isReady: (room: InitialStateRoom<State>) => boolean;
  onJoined?: (room: Room<State>) => void;
  onPhase?: (phase: ConnectionPhase) => void;
  signal: AbortSignal;
  endpointTimeoutMs?: number;
  joinTimeoutMs?: number;
  stateTimeoutMs?: number;
}): Promise<Room<State>> {
  const { signal } = options;
  let room: Room<State> | undefined;
  try {
    if (signal.aborted) throw cancelled();
    const invite = options.invite === undefined && typeof window !== "undefined"
      ? readRoomInvite(window.location.href) : options.invite;
    if (invite && !options.joinById) throw new Error("This game does not support room invitations");
    options.onPhase?.("resolving");
    // Region selection/readiness polling remains owned by the injected bridge.
    const endpoint = invite?.endpoint ?? await bounded(options.resolveEndpoint(), signal, options.endpointTimeoutMs ?? 100_000);
    if (signal.aborted) throw cancelled();
    await options.prepareJoin?.(endpoint);
    if (signal.aborted) throw cancelled();
    options.onPhase?.("joining");
    room = await bounded(invite ? options.joinById!(endpoint, invite.roomId) : options.join(endpoint),
      signal, options.joinTimeoutMs ?? 20_000, leaveRoom);
    if (signal.aborted) throw cancelled();
    // Register transient messages before awaiting the initial state.
    options.onJoined?.(room);
    options.onPhase?.("synchronizing");
    await waitForInitialState(room, options.isReady, signal, options.stateTimeoutMs);
    if (signal.aborted) throw cancelled();
    // Sandboxed embeds may disallow history updates; this must not break a ready room.
    if (typeof window !== "undefined") {
      try {
        window.history.replaceState(window.history.state, "",
          roomInviteUrl(window.location.href, endpoint, room.roomId));
      } catch { /* The host can restrict navigation/history. */ }
    }
    options.onPhase?.("connected");
    return room;
  } catch (error) {
    if (room) leaveRoom(room);
    throw error;
  }
}
