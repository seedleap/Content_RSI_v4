import { Client, Room } from '@colyseus/sdk';
import { createGameSession, type SessionStatus } from './gameSession.js';

type ClientFactory = (endpoint: string, options?: { headers?: Record<string, string> }) => Client;
type Session<A> = { readonly adapter?: A; start(): Promise<void>; retry(): Promise<void>; stop(): void;
  requestAutoStart?(intent: 'foreground' | 'browser'): Promise<void> | undefined };
type Invite = { roomId: string; endpoint: string };
export type JoinRequest = { kind: 'quick' | 'create'; name: string; roomId?: never; invite?: never } |
  { kind: 'join'; name: string; roomId: string; invite?: never } | { kind: 'join'; name: string; invite: Invite; roomId?: never };
export type RoomKitConnection = { endpoint: string; canSend(): boolean };
type StandardRoomOptions<A> = {
  roomName: string; localEndpoint?: string; platformUrl?: string; gameId?: string; realtime?: boolean;
  request(): JoinRequest;
  onAttempt?(request: JoinRequest): void;
  isReady(room: Room<any>): boolean;
  canEnter?(): boolean;
  bind(room: Room<any>, connection: RoomKitConnection): A;
  status(value: SessionStatus): void;
};
type SessionOptions<A> = {
  connect(signal: AbortSignal, createClient: ClientFactory): Promise<Room<any>>;
  bind(room: Room<any>): A;
  status(value: SessionStatus): void;
  prewarm?(signal: AbortSignal): Promise<void | { accessUrl: string; playerToken: string }>;
};
type AuthInfo = { data?: { token?: unknown; isAnonymous?: unknown } };
type RoomEntryHost = 'feed' | 'world' | 'web';
type Runtime = {
  exports?: { leapBridgeAuth?: { getAuthInfo(): Promise<AuthInfo> }; getMergedConfigSnapshot?(): Record<string, unknown> };
  subpaths?: { colyseus?: {
    createSession?<A extends { dispose(): void }>(
      sdk: { Client: typeof Client; Room: typeof Room }, options: SessionOptions<A>,
    ): Session<A>;
    createRoomKitSession?<A extends { dispose(): void }>(
      sdk: { Client: typeof Client; Room: typeof Room }, options: StandardRoomOptions<A>,
    ): Session<A>;
    getRoomEntryHost?(host: Window): RoomEntryHost;
    watchForegroundEntryCapability?(onReady: (canQueue: () => boolean) => void): (() => void) | undefined;
  } };
};

const runtime = () => (globalThis as typeof globalThis & { __LoopitRuntime__?: Runtime }).__LoopitRuntime__;

type NativeHost = Window & {
  ReactNativeWebView?: { postMessage?: unknown };
  NativeBridge?: { postMessage?: unknown };
  NativeWorldPlayBridge?: { postMessage?: unknown };
  webkit?: { messageHandlers?: {
    NativeBridge?: { postMessage?: unknown };
    NativeWorldPlayBridge?: { postMessage?: unknown };
  } };
  LeapBridge?: {
    device?: { getDeviceInfo?(): Promise<{ data?: { appVersion?: unknown } }> };
    lifecycle?: { getState?(): Promise<{ visibilityChangedSupported?: unknown }> };
  };
};

function getRoomEntryHost(host: NativeHost): RoomEntryHost {
  const shared = runtime()?.subpaths?.colyseus?.getRoomEntryHost;
  if (typeof shared === 'function') return shared(host);
  // Compatibility for restored projects whose Runtime predates the shared host query.
  const handlers = host.webkit?.messageHandlers;
  if (typeof host.NativeWorldPlayBridge?.postMessage === 'function' ||
      typeof handlers?.NativeWorldPlayBridge?.postMessage === 'function') return 'world';
  return typeof host.ReactNativeWebView?.postMessage === 'function' || typeof host.NativeBridge?.postMessage === 'function' ||
    typeof handlers?.NativeBridge?.postMessage === 'function' ||
    /\bLoopitApp\//.test(host.navigator?.userAgent ?? '') ? 'feed' : 'web';
}

export function isNativeRoomHost(): boolean {
  return typeof window !== 'undefined' && getRoomEntryHost(window as NativeHost) !== 'web';
}

/** Queue an initial start only when the loaded Runtime will gate the native Room itself. */
function roomEntryGateEnabled(): boolean {
  try {
    const current = runtime();
    return typeof current?.subpaths?.colyseus?.createSession === 'function' &&
      current.exports?.getMergedConfigSnapshot?.().colyseus_room_entry_gate_enabled === true;
  } catch { return false; }
}

let confirmedLegacyVisibility = false;

/** Older Room Kit sessions require the original capability probe before queuing native entry. */
export function legacyNativeAutoEntryEnabled(): boolean {
  return confirmedLegacyVisibility && roomEntryGateEnabled();
}

export async function supportsManagedForegroundEntry(): Promise<boolean> {
  const host = window as NativeHost;
  if (getRoomEntryHost(host) !== 'feed' || !roomEntryGateEnabled()) return false;
  try {
    const state = await host.LeapBridge?.lifecycle?.getState?.();
    if (state?.visibilityChangedSupported === true && roomEntryGateEnabled()) {
      confirmedLegacyVisibility = true;
      return true;
    }
  } catch { /* An unavailable capability must not permit a raw automatic start. */ }
  return false;
}

/** Report Feed capability once. Committed visibility in the Runtime grants entry. */
export function watchNativeAutoEntry(onReady: (canRequest: () => boolean) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const colyseus = runtime()?.subpaths?.colyseus;
  if (typeof colyseus?.createRoomKitSession === 'function' && typeof colyseus.watchForegroundEntryCapability === 'function') {
    const stop = colyseus.watchForegroundEntryCapability(onReady);
    if (stop) return stop;
  }
  if (getRoomEntryHost(window as NativeHost) !== 'feed') return () => {};

  let stopped = false, pending = false, checkAgain = false;
  const check = async () => {
    if (stopped) return;
    // A display event may arrive before an older host capability reply.
    if (pending) { checkAgain = true; return; }
    pending = true;
    checkAgain = false;
    const supported = await supportsManagedForegroundEntry();
    pending = false;
    if (stopped) return;
    if (supported) {
      stop();
      // The gate can be disabled after this probe. Check it at the point of use.
      onReady(legacyNativeAutoEntryEnabled);
    } else if (checkAgain) void check();
  };
  const onLifecycle = (event: Event) => {
    const detail = (event as CustomEvent<{ phase?: string }>).detail;
    if (detail?.phase === 'didAppear') void check();
  };
  const stop = () => {
    stopped = true;
    window.removeEventListener('loopit:lifecycle', onLifecycle);
  };
  window.addEventListener('loopit:lifecycle', onLifecycle);
  void check();
  return stop;
}

/** An old CDN fallback cannot manage sessions on a host that can preload them. */
async function assertLegacyRuntimeAllowed(): Promise<void> {
  const marked = (globalThis as typeof globalThis & { __LoopitManagedColyseus__?: unknown }).__LoopitManagedColyseus__ === true;
  if (!marked || typeof window === 'undefined') return;
  const host = window as NativeHost;
  // The Android Feed shim can appear after the game bundle starts.
  if (getRoomEntryHost(host) !== 'feed') return;

  try {
    const { data } = await host.LeapBridge?.device?.getDeviceInfo?.() ?? {};
    const version = typeof data?.appVersion === 'string' && /^1\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(data.appVersion);
    // 1.3.57 is the first candidate release. The capability also identifies pre-release builds.
    const knownOld = version && (Number(version[1]) < 3 || (version[1] === '3' && Number(version[2]) < 57));
    if (knownOld && (await host.LeapBridge?.lifecycle?.getState?.())?.visibilityChangedSupported !== true) return;
  } catch { /* A failed host probe is not evidence that this is a legacy App. */ }
  throw new Error('Multiplayer is not ready. Reload the game and try again.');
}

/** Read the signed-in App token when the runtime supplies one. */
export async function readPlayerToken(): Promise<string | undefined> {
  try {
    const { data } = await runtime()?.exports?.leapBridgeAuth?.getAuthInfo() ?? {};
    if (data?.isAnonymous !== true && typeof data?.token === 'string' && data.token) return data.token;
  } catch { /* No App identity: join as a guest. */ }
}

/** Use the loaded CDN Runtime, keeping the game’s own pinned Colyseus constructors. */
export function createRoomKitSession<A extends { dispose(): void }>(options: SessionOptions<A>): Session<A> {
  const colyseus = runtime()?.subpaths?.colyseus;
  if (typeof colyseus?.createSession === 'function') return colyseus.createSession({ Client, Room }, options);

  // Old and embedded runtimes keep their existing local session and raw client.
  const legacy = createGameSession({ ...options,
    connect: async signal => {
      await assertLegacyRuntimeAllowed();
      return options.connect(signal, (endpoint, clientOptions) => new Client(endpoint, clientOptions));
    },
  });
  return { get adapter() { return legacy.adapter; }, start: legacy.start, retry: legacy.start, stop: legacy.stop };
}

/** The optional factory is the versioned seam; never fall back after it accepts a request. */
export function createStandardRoomKitSession<A extends { dispose(): void }>(options: StandardRoomOptions<A>): Session<A> | undefined {
  const colyseus = runtime()?.subpaths?.colyseus;
  return typeof colyseus?.createRoomKitSession === 'function' ? colyseus.createRoomKitSession({ Client, Room }, options) : undefined;
}
