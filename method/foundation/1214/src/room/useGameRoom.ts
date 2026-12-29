// Host-owned multiplayer client kit. The host replaces src/room/ on every task:
// do not edit it; put game-specific code in your own files (src/view.ts, UI).
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Room } from '@colyseus/sdk';
import { connectReadyRoom, leaveRoom, readRoomInvite, roomInviteUrl } from './roomConnection.js';
import { assertDockSandboxInvite, dockMatchHeaders, prepareDockSandbox, recordEntryFailure, type DockSandboxScope } from './dockSandbox.js';
import { createRoomKitSession, createStandardRoomKitSession, isNativeRoomHost, legacyNativeAutoEntryEnabled, readPlayerToken, type JoinRequest, type RoomKitConnection } from './managedSession.js';
import type { SessionStatus } from './gameSession.js';
import { createGameStore, isSeated, isTrustedEndpoint, observeRoomCapabilities, parseRoomId, releaseRoomCapabilities, toRoomView,
  type GameStore, type GameRoomOptions, type RoomNoticeEvent, type RoomView, type ToView } from './gameRoom.js';

type Invite = { roomId: string; endpoint: string };
type Bridge = { prewarmEndpoint?(): Promise<void | string>; resolveEndpoint(options?: { signal: AbortSignal }): Promise<string> };

const bridge = () => (window as Window & { __LOOPIT_COLYSEUS__?: Bridge }).__LOOPIT_COLYSEUS__;
/** This player's own endpoint (the Region the bridge picks), or the local dev server. */
async function resolveEndpoint(signal: AbortSignal): Promise<string> {
  if (import.meta.env.VITE_COLYSEUS_ENDPOINT) return import.meta.env.VITE_COLYSEUS_ENDPOINT;
  const current = bridge();
  if (!current) throw new Error('Multiplayer service unavailable');
  return current.resolveEndpoint({ signal });
}

let gatewayList: Promise<string[]> | undefined;
/** Gateways listed by the platform (injected at build time), plus a local dev endpoint. */
function gateways(): Promise<string[]> {
  gatewayList ??= (async () => {
    const local = import.meta.env.VITE_COLYSEUS_ENDPOINT ? [import.meta.env.VITE_COLYSEUS_ENDPOINT] : [];
    const platform = import.meta.env.VITE_LOOPIT_COLYSEUS_PLATFORM_URL;
    if (!platform) return local;
    const response = await fetch(new URL('/api/regions', platform), { cache: 'no-store' });
    if (!response.ok) throw new Error('Unable to check the invitation right now');
    const body = await response.json() as { regions?: Array<{ gatewayUrl?: unknown }> };
    return [...local, ...(body.regions ?? []).flatMap(region => typeof region.gatewayUrl === 'string' ? [region.gatewayUrl] : [])];
  })().catch(error => { gatewayList = undefined; throw error; });
  return gatewayList;
}

/** An invite link names a room on a gateway; follow it only to one of the platform's gateways. */
async function checkInvite(endpoint: string): Promise<void> {
  if (!isTrustedEndpoint(endpoint, await gateways())) throw new Error('This invitation is not for this game');
}

function urlInvite(): Invite | undefined {
  try { return readRoomInvite(window.location.href); } catch { return undefined; }
}

/** Remove the previous room from the share URL when the player leaves or chooses another mode. */
function clearInvite() {
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('endpoint');
    url.searchParams.delete('roomId');
    window.history.replaceState(window.history.state, '', url.href);
  } catch { /* The host can restrict history updates. */ }
}

const EMPTY_ROOM: RoomView = toRoomView(undefined, '');

type BridgeAuthInfo = { data?: { token?: unknown; domainname?: unknown; isAnonymous?: unknown } };
type ProfileAuth = { getAuthInfo(): Promise<BridgeAuthInfo> };

function runtimeBridgeAuth(): ProfileAuth | undefined {
  return (globalThis as typeof globalThis & {
    __LoopitRuntime__?: { exports?: { leapBridgeAuth?: ProfileAuth } };
  }).__LoopitRuntime__?.exports?.leapBridgeAuth;
}

const PROFILE_TIMEOUT_MS = 12_000;

type ProfileOutcome = { name?: string; settled: boolean };

async function readProfileOutcome(
  auth: ProfileAuth | undefined = runtimeBridgeAuth(),
  signal?: AbortSignal,
): Promise<ProfileOutcome> {
  if (typeof auth?.getAuthInfo !== 'function') return { settled: true };
  if (signal?.aborted) return { settled: false };
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, PROFILE_TIMEOUT_MS);
  try {
    const { data } = await auth.getAuthInfo() ?? {};
    if (controller.signal.aborted) return { settled: false };
    if (data?.isAnonymous === true) return { settled: true };
    const token = typeof data?.token === 'string' ? data.token.trim() : '';
    const domain = typeof data?.domainname === 'string' ? data.domainname.trim() : '';
    if (!token || !domain) return { settled: false };
    const base = new URL(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
      return { settled: true };
    }
    const url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}/api/v1/game_state/profiles`);
    const rawProjectId = typeof window !== 'undefined'
      ? (window as Window & { __ENV__?: { project_id?: unknown } }).__ENV__?.project_id
      : undefined;
    const projectId = typeof rawProjectId === 'string' && rawProjectId.trim() ? rawProjectId.trim() : 'default';
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Game-ID': projectId,
        'X-Scene': 'Loopit-Sdk',
      },
      body: JSON.stringify({ user_ids: [], include_self: true }),
      signal: controller.signal,
    });
    if (!response.ok) return { settled: false };
    const payload = await response.json() as unknown;
    const inner = payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data?: unknown }).data
      : payload;
    const profiles = inner && typeof inner === 'object' ? (inner as { profiles?: unknown }).profiles : undefined;
    if (!Array.isArray(profiles)) return { settled: false };
    const first = profiles[0] as { nickname?: unknown } | undefined;
    const nickname = typeof first?.nickname === 'string' ? first.nickname.trim() : '';
    return { settled: true, ...(nickname ? { name: nickname } : {}) };
  } catch {
    return { settled: false };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * Read the signed-in player's Loopit nickname directly from the authenticated HTTPS profile endpoint,
 * without mounting `useSocial` or touching its blocking CapabilityGate overlay.
 * Returns undefined outside the App, for a guest, on non-HTTPS endpoints, or on any failure.
 */
export async function readProfileNickname(
  auth: ProfileAuth | undefined = runtimeBridgeAuth(),
  signal?: AbortSignal,
): Promise<string | undefined> {
  return (await readProfileOutcome(auth, signal)).name;
}

/** A room entered with an empty name shows the Loopit nickname; a name the game chose is kept. */
export const syncsProfileName = (requestedName: string | undefined) => !requestedName?.trim();

/**
 * Call once in the game root, above screens and Canvas. They consume the same session.
 * - `status`: the connection. `status.phase` is exactly one of `idle` (before an entry call,
 *   and after `leave`), `connecting`, `connected` (`reconnecting: true` while a dropped
 *   connection is restored), `failed` (could not join, or a room error) or `disconnected`
 *   (the room closed). `failed` and `disconnected` carry `message` and an optional `code`;
 *   offer `retry` for both.
 * - `room`: foundation state (phase `lobby` | `playing` | `ended`, players, ready, turn,
 *   timer, winner, autoStart).
 * - `view`: your `toView(state, sessionId)` result; undefined until connected.
 * - `frame(now, intent)`: native input/prediction/display through options.bindFrame.
 * - `latest()`: both snapshots for a requestAnimationFrame loop (no re-render needed).
 * - Entry: `play` (opened invite link, else random match), `quickPlay`, `create`, `join`.
 *   The game designs its own entry screen; `<Lobby>` is one optional ready-made screen.
 * Enter with an empty name to show each player's Loopit nickname: the kit passes it with the join when
 * already loaded, otherwise sends it once seated (`Player N` outside the App). A non-empty name is kept.
 * Never read `room.state` in components. Show `code` (the current room's ID) unchanged;
 * pass what the player typed to `join` unchanged. A code names a room in the player's own Region.
 */
export function useGameRoom<V, I, F = V, Action = I>(roomName: string, toView: ToView<V>, options: GameRoomOptions<I, F> = {}) {
  const [status, setStatus] = useState<SessionStatus>({ phase: 'idle' });
  const [autoEntryRevision, setAutoEntryRevision] = useState(0);
  const [synchronized, setSynchronized] = useState(false);
  const [room, setRoomView] = useState<RoomView>(EMPTY_ROOM);
  const [view, setView] = useState<V>();
  const [notice, setNotice] = useState<string>();
  const [noticeEvent, setNoticeEvent] = useState<RoomNoticeEvent>();
  const [, setPublishVersion] = useState(0);
  const [joined, setJoined] = useState<Invite>();
  /** The invite link this page was opened from: `play` joins that room. */
  const [opened] = useState(urlInvite);
  const request = useRef<JoinRequest>({ kind: 'quick', name: 'Player' });
  const attempted = useRef<JoinRequest>();
  const endpointUsed = useRef<string>();
  const dockScope = useRef<DockSandboxScope>();
  const currentStatus = useRef(status);
  const autoEntry = useRef<Promise<void>>();
  const autoEntryFailure = useRef<'failed' | 'disconnected'>();
  const entryPermit = useRef(options.canEnter);
  entryPermit.current = options.canEnter;
  const canEnter = () => entryPermit.current?.() !== false;
  const profile = useRef<{
    name?: string;
    settled?: boolean;
    inFlight?: boolean;
    entry: number;
    triedEntry: number;
    wantEntry: number;
    abort?: AbortController;
  }>({ entry: 0, triedEntry: 0, wantEntry: 0 });
  /** The name the active or last connection attempt actually sent to the room. */
  const sentName = useRef<string>();
  const needsProfileName = useRef(false);
  const syncProfileName = (store = session.current?.adapter) => {
    const name = profile.current.name;
    if (store && name && needsProfileName.current) {
      needsProfileName.current = false;
      store.setName?.(name);
    }
  };
  const loadProfileName = () => {
    const current = profile.current;
    if (current.settled) return;
    current.wantEntry = current.entry;
    if (current.inFlight || current.triedEntry === current.entry) return;
    const auth = runtimeBridgeAuth();
    if (typeof auth?.getAuthInfo !== 'function') return;
    current.triedEntry = current.entry;
    current.inFlight = true;
    const controller = new AbortController();
    current.abort = controller;
    void readProfileOutcome(auth, controller.signal).then(outcome => {
      current.inFlight = false;
      if (controller.signal.aborted) return;
      if (outcome.settled) current.settled = true;
      if (outcome.name) {
        current.name = outcome.name;
        syncProfileName();
        return;
      }
      if (!current.settled && current.wantEntry === current.entry && current.triedEntry < current.entry) {
        loadProfileName();
      }
    });
  };
  /** Fill an empty entry name once when storing an intent so `request.current` keeps a stable reference. */
  const withLoadedProfileName = (next: JoinRequest): JoinRequest => {
    const name = profile.current.name;
    return name && syncsProfileName(next.name) && name !== next.name ? { ...next, name } as JoinRequest : next;
  };
  const session = useRef<ReturnType<typeof createRoomKitSession<GameStore<V, I, F, Action>>> | null>(null);
  if (!session.current) {
    const bind = (joinedRoom: Room<any>, connection?: RoomKitConnection) => {
      if (!canEnter()) throw new DOMException('Room entry cancelled', 'AbortError');
      // The seat and its initial state are confirmed, including for the managed Runtime.
      if (!connection && options.bindFrame) {
        joinedRoom.reconnection.minUptime = 0;
        joinedRoom.reconnection.maxDelay = Math.min(joinedRoom.reconnection.maxDelay, 1500);
      }
      const adapter = options.bindFrame?.(joinedRoom, connection);
      let store: GameStore<V, I, F, Action>;
      try { store = createGameStore<V, I, F, Action>(joinedRoom, toView, { adapter, uiIntervalMs: options.uiIntervalMs, canSend: connection?.canSend }); }
      catch (error) { adapter?.dispose(); throw error; }
      const publish = () => {
        setRoomView(store.getRoom()); setView(store.getView()); setNotice(store.getNotice()); setNoticeEvent(store.getNoticeEvent?.());
        setSynchronized(store.isSynchronized());
        // The store already suppresses unchanged snapshots; bump a monotonic counter on real
        // publications so custom views that mutate and reuse one root object still re-render.
        setPublishVersion(version => version + 1);
      };
      store.subscribe(publish);
      publish();
      const entryName = sentName.current ?? request.current.name;
      needsProfileName.current = syncsProfileName(entryName);
      if (needsProfileName.current) loadProfileName();
      syncProfileName(store);
      const endpoint = connection?.endpoint ?? endpointUsed.current;
      if (endpoint) setJoined({ roomId: store.roomId, endpoint });
      return store;
    };
    const publishStatus = (value: SessionStatus) => {
      currentStatus.current = value;
      // Navigation cleanup can publish idle after a failure in the same document.
      if (value.phase === 'failed' || value.phase === 'disconnected') autoEntryFailure.current = value.phase;
      else if (value.phase === 'connected') autoEntryFailure.current = undefined;
      setStatus(value);
      if (value.phase !== 'connected') {
        needsProfileName.current = false;
        if (value.phase === 'failed' || value.phase === 'disconnected') profile.current.wantEntry = 0;
        setJoined(undefined); setRoomView(EMPTY_ROOM); setView(undefined); setNotice(undefined); setNoticeEvent(undefined); setSynchronized(false);
      }
    };
    session.current = createStandardRoomKitSession({
      roomName,
      localEndpoint: import.meta.env.VITE_COLYSEUS_ENDPOINT,
      platformUrl: import.meta.env.VITE_LOOPIT_COLYSEUS_PLATFORM_URL,
      gameId: import.meta.env.VITE_LOOPIT_COLYSEUS_GAME_ID,
      realtime: !!options.bindFrame,
      canEnter,
      request: () => request.current,
      onAttempt: next => {
        attempted.current = next;
        sentName.current = next.name;
        if (syncsProfileName(next.name)) loadProfileName();
        if (!next.invite) clearInvite();
      },
      isReady: joinedRoom => {
        observeRoomCapabilities(joinedRoom as Parameters<typeof observeRoomCapabilities>[0]);
        return isSeated(joinedRoom);
      },
      bind,
      status: publishStatus,
    }) ?? createRoomKitSession({
      bind, status: publishStatus,
      prewarm: async signal => {
        // Only the one-shot launch belongs to prewarm; resolveEndpoint starts the foreground deadline.
        // Invitations have their own Region; draft previews use separate Dock admission.
        const next = request.current;
        if (signal.aborted || next.invite || import.meta.env.VITE_COLYSEUS_ENDPOINT ||
            new URLSearchParams(window.location.search).get('loopit_preview') === 'draft') return;
        const accessUrl = await bridge()?.prewarmEndpoint?.();
        if (typeof accessUrl !== 'string' || !accessUrl || signal.aborted || request.current !== next) return;
        const playerToken = await readPlayerToken();
        if (playerToken && !signal.aborted && request.current === next) return { accessUrl, playerToken };
      },
      connect: async (signal, createClient) => {
        if (!canEnter()) throw new DOMException('Room entry cancelled', 'AbortError');
        const next = request.current;
        attempted.current = next;
        if (syncsProfileName(next.name)) loadProfileName();
        if (!next.invite) clearInvite();
        let connectedEndpoint: string | undefined;
        let sandbox: Awaited<ReturnType<typeof prepareDockSandbox>>;
        const joinRoom = async (endpoint: string, kind: JoinRequest['kind'], roomId?: string, invited = false) => {
          // The routing hint must exist before the SDK sends matchmaking HTTP.
          if (signal.aborted || !canEnter()) throw new DOMException('Connection cancelled', 'AbortError');
          const dockOptions = sandbox?.joinOptions();
          const token = await readPlayerToken();
          if (signal.aborted || !canEnter()) throw new DOMException('Connection cancelled', 'AbortError');
          const client = createClient(endpoint, { headers: dockMatchHeaders(dockOptions) });
          // Colyseus can restore a token from its own storage. App auth is authoritative.
          client.auth.token = token ?? '';
          if (sandbox) {
            if (!client.auth.token) throw new Error('Sign in to connect to the Dock sandbox.');
            if (invited) assertDockSandboxInvite(endpoint, import.meta.env.VITE_LOOPIT_COLYSEUS_GAME_ID);
            dockScope.current = sandbox.scope;
          }
          const entryName = syncsProfileName(next.name) && profile.current.name ? profile.current.name : next.name;
          sentName.current = entryName;
          const options = { name: entryName, ...dockOptions };
          connectedEndpoint = endpoint;
          const matchStartedAt = Date.now();
          try {
            const joined = kind === 'create'
              ? await client.create(roomName, options)
              : kind === 'join'
                ? await client.joinById(roomId ?? '', { ...options, __loopitRoomName: roomName })
                : await client.joinOrCreate(roomName, options);
            observeRoomCapabilities(joined as Parameters<typeof observeRoomCapabilities>[0]);
            return joined;
          } catch (error) {
            if (sandbox) {
              recordEntryFailure('sandbox_match', error, matchStartedAt, 1);
              throw new Error('Could not join the Dock sandbox room. Try again.');
            }
            throw error;
          }
        };
        const joinedRoom = await connectReadyRoom<any>({
          signal,
          invite: next.invite ?? null,
          resolveEndpoint: () => resolveEndpoint(signal),
          // Its 30s budget must not consume the separate 20s matchmaking budget.
          prepareJoin: async () => { sandbox = await prepareDockSandbox(signal, dockScope.current); },
          join: endpoint => joinRoom(endpoint, next.kind, next.roomId),
          joinById: async (endpoint, roomId) => {
            await checkInvite(endpoint);
            return joinRoom(endpoint, 'join', roomId, true);
          },
          isReady: joinedRoom => isSeated(joinedRoom as { state: unknown; sessionId: string }),
        });
        if (signal.aborted || !canEnter()) {
          releaseRoomCapabilities(joinedRoom);
          leaveRoom(joinedRoom);
          throw new DOMException('Connection cancelled', 'AbortError');
        }
        if (!sandbox) {
          endpointUsed.current = connectedEndpoint;
          return joinedRoom;
        }
        // The normal session owner only takes over after the compatibility
        // check. Cancel the pending Room too if the user retries during it.
        let left = false;
        const leavePendingRoom = () => {
          if (left) return;
          left = true;
          releaseRoomCapabilities(joinedRoom);
          leaveRoom(joinedRoom);
        };
        signal.addEventListener('abort', leavePendingRoom, { once: true });
        try {
          await sandbox.attach(joinedRoom, error => {
            if (signal.aborted) return;
            session.current?.stop();
            setJoined(undefined);
            setStatus({ phase: 'failed', message: error.message });
          });
          if (signal.aborted || !canEnter()) throw new DOMException('Connection cancelled', 'AbortError');
          endpointUsed.current = connectedEndpoint;
          return joinedRoom;
        } catch (error) {
          leavePendingRoom();
          throw error;
        } finally {
          signal.removeEventListener('abort', leavePendingRoom);
        }
      },
    });
  }
  useEffect(() => () => { autoEntry.current = undefined; profile.current.abort?.abort(); session.current?.stop(); }, []);

  // Actions only touch refs and state setters, so they are created once and keep
  // the same identity across renders: safe in effect dependencies and handlers.
  const actions = useMemo(() => {
    const submit = (next: JoinRequest) => {
      if (!canEnter()) return;
      sentName.current = undefined;
      profile.current.entry += 1;
      profile.current.wantEntry = 0;
      request.current = withLoadedProfileName(next);
      return session.current!.start();
    };
    const start = (next: JoinRequest) => { void submit(next); };
    const playRequest = (name: string, quick = false): JoinRequest =>
      opened && !quick ? { kind: 'join', name, invite: opened } : { kind: 'quick', name };
    // A typed code joins that room in this player's own Region.
    const join = (input: string, name: string) => {
      try { start({ kind: 'join', name, roomId: parseRoomId(input) }); }
      catch (error) {
        const reason = error instanceof Error ? error.message : 'Invalid room code';
        setNotice(reason);
        setNoticeEvent({ reason, code: 'invalid_room_code' });
      }
    };
    return {
      /** Call exactly once per animation frame; use the returned plain frame for actors and camera. */
      frame: (now: number, intent: I) => session.current?.adapter?.frame(now, intent),
      /** Both snapshots without waiting for React; call inside a render loop. */
      latest: () => { const store = session.current?.adapter; return store ? { room: store.getRoom(), view: store.getView() } : undefined; },
      /** Join the room an opened invite link names, otherwise match into any open room. */
      play: (name: string) => start(playRequest(name)),
      /** Keep one automatic intent until the SDK joins, fails, or cancels it. */
      queueAutoPlay: (name: string, quick = false, intent: 'foreground' | 'browser' = 'foreground') => {
        if (autoEntry.current || autoEntryFailure.current || currentStatus.current.phase !== 'idle') return false;
        if (!canEnter()) return false;
        const next = withLoadedProfileName(playRequest(name, quick));
        const owner = session.current!;
        const previous = request.current;
        // A legacy Runtime may auto-start in Feed only when the existing
        // capability probe has allowed it. Recheck before calling legacy start.
        if (!owner.requestAutoStart && isNativeRoomHost() &&
          (intent !== 'foreground' || !legacyNativeAutoEntryEnabled())) return false;
        const previousEntry = profile.current.entry;
        const previousWant = profile.current.wantEntry;
        let pending: Promise<void> | undefined;
        if (owner.requestAutoStart) {
          sentName.current = undefined;
          profile.current.entry += 1;
          profile.current.wantEntry = 0;
          request.current = next;
          pending = owner.requestAutoStart(intent);
        } else pending = submit(next);
        if (!pending) {
          request.current = previous;
          profile.current.entry = previousEntry;
          profile.current.wantEntry = previousWant;
          return false;
        }
        autoEntry.current = pending;
        const settle = () => {
          if (autoEntry.current !== pending) return;
          autoEntry.current = undefined;
          // SDK cancellation can leave the phase idle, including on document restore.
          if (!autoEntryFailure.current && currentStatus.current.phase === 'idle') setAutoEntryRevision(value => value + 1);
        };
        void pending.then(settle, settle);
        return true;
      },
      quickPlay: (name: string) => start({ kind: 'quick', name }),
      /** A new private room; its ID becomes `code`. */
      create: (name: string) => start({ kind: 'create', name }),
      join: (input: string, name: string) => join(input, name),
      retry: () => {
        if (!canEnter()) return;
        // An action ignored by the SDK while waiting for Retry did not enter a room.
        sentName.current = undefined;
        profile.current.entry += 1;
        profile.current.wantEntry = 0;
        request.current = withLoadedProfileName(attempted.current ?? request.current);
        void session.current!.retry();
      },
      cancelPendingEntry: () => { if (!session.current?.adapter) session.current?.stop(); },
      /** Toggle readiness in the lobby or after a round; all ready starts the next round. */
      ready: (value = true) => session.current?.adapter?.setReady(value),
      /** Send a Loopit nickname once seated. Not needed after an empty-name entry: the kit already does it. */
      setName: (name: string) => session.current?.adapter?.setName?.(name),
      /** Send a discrete gameplay action while the room is playing. */
      send: (input: Action) => session.current?.adapter?.send(input),
      leave: () => { attempted.current = undefined; sentName.current = undefined; needsProfileName.current = false; profile.current.wantEntry = 0; session.current?.stop(); clearInvite(); setJoined(undefined); },
    };
  }, []);
  return {
    usesRuntimeEntry: typeof session.current?.requestAutoStart === 'function',
    status: status.phase === 'connected' && !synchronized ? { ...status, reconnecting: true } : status,
    room, view, notice, noticeEvent, autoEntryRevision, autoEntryFailure: autoEntryFailure.current,
    /** True when the page was opened from an invite link. */
    invited: opened !== undefined,
    /** The current room's ID, which players type to join. Show it unchanged. */
    code: joined?.roomId,
    /** Invite link for the current room (set after connecting). */
    shareUrl: joined ? roomInviteUrl(window.location.href, joined.endpoint, joined.roomId) : undefined,
    ...actions,
  };
}

export type GameRoomHandle<V, I, F = V> = ReturnType<typeof useGameRoom<V, I, F>>;
