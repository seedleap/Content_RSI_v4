// Host-owned Dock routing. Credentials never belong in Room state or game rules.
export const DOCK_SANDBOX_OPTION = '__loopitDockSandbox';
export const DOCK_SANDBOX_MESSAGE = '__loopitDockSandbox';
/** Match hint only. Admission verifies it against Dock, never trusts the client. */
export const DOCK_CONTEXT_OPTION = '__loopitDockContext';
const CONTEXT_PATH = '/api/__dock/room-context';
// One acknowledgement of this connection's completed admission, never a read/write authorization cache.
const INITIAL_CONFIRMATION_WINDOW_MS = 5_000;

/** Host services the Runner passes to gamePlugin.registerRooms. Absent in local checks. */
export interface GameServices {
  projectData?: { load(input: object): Promise<unknown>; save(input: object): Promise<unknown> };
}
export type DockReceipt<R> = { operation: { id: string }; committedAtMs: number; changed: unknown[]; result: R };
/** The game's own Dock routes, with the same path and payload used by H5.
 * Pass the platform-verified UID for player calls; omit it for workload routes. */
export interface DockServer {
  /** False when this Runner has no Dock connection. */
  readonly available: boolean;
  /** Read a route (GET). Cannot write. */
  query<R = unknown>(path: string, options?: { uid?: string; query?: Record<string, string> }): Promise<R>;
  /** POST {operationId, input}; retry with the same operation ID and input. */
  command<R = unknown>(path: string, input: unknown, options: { operationId: string; uid?: string }): Promise<DockReceipt<R>>;
}
export type DockSandboxContext = {
  protocol: 1; projectId: string; uid: string; contextId: string; version: string; expiresAtMs: number;
};
type Preview = { grant: string; context: DockSandboxContext };
type Binding = { uid?: string; preview?: Preview; previewOnly?: boolean };
const invalid = () => Object.assign(new Error('Dock sandbox session is unavailable; rejoin the game'), { retryable: false });
const missing = () => Object.assign(new Error('Dock is not connected for this room'), { retryable: false });
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function grantFrom(value: unknown): string {
  if (!isObject(value) || Object.keys(value).some(key => !['protocol', 'grant'].includes(key)) || value.protocol !== 1 ||
      typeof value.grant !== 'string' || !/^dp1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/.test(value.grant)) throw invalid();
  return value.grant;
}

function sameScope(a: Binding, b: Binding): boolean {
  const x = a.preview?.context, y = b.preview?.context;
  return sameStorage(a, b) && (!x && !y || x?.uid === y?.uid);
}

function sameStorage(a: Binding, b: Binding): boolean {
  const x = a.preview?.context, y = b.preview?.context;
  return !x && !y || Boolean(x && y && x.projectId === y.projectId && x.contextId === y.contextId && x.version === y.version);
}

/** One controller per Room. UID comes only from the Runner's verified login. */
export function createRoomDock(services?: GameServices, now: () => number = Date.now, requiresSandbox?: () => boolean) {
  const data = services?.projectData;
  const bindings = new Map<string, Binding>();
  const confirmations = new Map<string, { preview: Preview; until: number }>();
  // Background room work may finish after a player leaves. Keep only that
  // already-verified authority, never extend its grant lifetime or change scope.
  const archived = new Map<string, Binding>();
  const pending = new Map<string, Promise<void>>();
  let disposed = false;
  let sandboxSeen = false;

  function pruneExpiredDepartures() {
    for (const [key, entry] of archived) if (entry.preview!.context.expiresAtMs <= now()) archived.delete(key);
  }

  function knownBindings(): Binding[] {
    pruneExpiredDepartures();
    return [...bindings.values(), ...archived.values()];
  }

  function scopeKey(context: DockSandboxContext): string {
    return JSON.stringify([context.uid, context.projectId, context.contextId, context.version]);
  }

  function remove(sessionId: string) {
    const entry = bindings.get(sessionId);
    bindings.delete(sessionId);
    confirmations.delete(sessionId);
    if (entry?.preview && entry.preview.context.expiresAtMs > now())
      archived.set(scopeKey(entry.preview.context), entry);
  }

  async function serial<T>(uid: string, run: () => Promise<T>): Promise<T> {
    const previous = pending.get(uid) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    pending.set(uid, current);
    await previous;
    try { return await run(); }
    finally { release(); if (pending.get(uid) === current) pending.delete(uid); }
  }

  async function verify(uid: string, raw: unknown): Promise<Preview> {
    const grant = grantFrom(raw);
    if (!data) throw missing();
    const reply = await data.load({ path: CONTEXT_PATH, uid, previewGrant: grant });
    if (!isObject(reply) || reply.protocol !== 1 || reply.uid !== uid ||
        typeof reply.projectId !== 'string' || !reply.projectId || typeof reply.contextId !== 'string' || !reply.contextId ||
        typeof reply.version !== 'string' || !reply.version || typeof reply.expiresAtMs !== 'number' ||
        !Number.isSafeInteger(reply.expiresAtMs) || reply.expiresAtMs <= now()) throw invalid();
    return { grant, context: Object.freeze({ protocol: 1, projectId: reply.projectId, uid,
      contextId: reply.contextId, version: reply.version, expiresAtMs: reply.expiresAtMs }) };
  }

  function adapter(records: () => Iterable<Binding>): DockServer {
    function scope(uid?: string): { previewGrant?: string } {
      const all = [...records()];
      const matching = uid === undefined ? all : all.filter(entry => entry.uid === uid);
      let selected = matching[0];
      if (matching.some(entry => entry.previewOnly && !entry.preview ||
          !(uid === undefined ? sameStorage(entry, selected!) : sameScope(entry, selected!)))) throw invalid();
      // A workload keeps its original absent UID. A verified player grant proves
      // only the shared storage context; it never becomes the business principal.
      if (uid === undefined) for (const entry of matching) if (entry.preview &&
          entry.preview.context.expiresAtMs > (selected?.preview?.context.expiresAtMs ?? 0)) selected = entry;
      if (selected?.preview) {
        if (selected.preview.context.expiresAtMs <= now()) throw invalid();
        return { previewGrant: selected.preview.grant };
      }
      if (selected?.previewOnly) throw invalid();
      // A sandbox call with no known player must never become a formal request.
      // Formal rooms keep the existing game-wide and cross-user API behavior.
      if (!selected && (requiresSandbox?.() || sandboxSeen || all.some(entry => entry.preview || entry.previewOnly))) throw invalid();
      return {};
    }
    return Object.freeze({
      available: Boolean(data),
      async query<R>(path: string, options: { uid?: string; query?: Record<string, string> } = {}): Promise<R> {
        if (!data) throw missing();
        return await data.load({ path, ...(options.uid !== undefined ? { uid: options.uid } : {}),
          ...(options.query !== undefined ? { query: options.query } : {}), ...scope(options.uid) }) as R;
      },
      async command<R>(path: string, input: unknown, options: { operationId: string; uid?: string }): Promise<DockReceipt<R>> {
        if (!data) throw missing();
        return await data.save({ path, input, operationId: options.operationId,
          ...(options.uid !== undefined ? { uid: options.uid } : {}), ...scope(options.uid) }) as DockReceipt<R>;
      },
    });
  }

  async function refresh(sessionId: string, uid: string | undefined, raw: unknown, reconnect = false): Promise<DockSandboxContext> {
    if (!uid) throw invalid();
    return serial(uid, async () => {
      const current = bindings.get(sessionId);
      if (disposed || !current?.preview || current.uid !== uid) throw invalid();
      const confirmation = confirmations.get(sessionId);
      confirmations.delete(sessionId); // A failed/new-grant confirmation or reconnect also consumes it.
      try {
        if (!reconnect && confirmation && confirmation.until > now() &&
            confirmation.preview.grant === grantFrom(raw) && sameScope(current, { uid, preview: confirmation.preview })) {
          // This acknowledges onJoin, not the current remote sandbox round. A reset
          // after onJoin still rejects every subsequent read/write at Dock.
          return confirmation.preview.context;
        }
        // Read a reconnect's grant inside the lock: another tab may have
        // renewed it while this reconnect was waiting for its turn.
        const preview = await verify(uid, reconnect ? { protocol: 1, grant: current.preview.grant } : raw);
        if (disposed || bindings.get(sessionId) !== current || !sameScope(current, { uid, preview })) throw invalid();
        if (current.preview!.context.expiresAtMs <= preview.context.expiresAtMs) current.preview = preview;
        return preview.context;
      } catch (error) {
        // Keep the last verified scope. A transient failure (or a bad tab)
        // must not poison other sessions; expired/reset grants fail at Dock.
        throw Object.assign(invalid(), { retryable: isObject(error) && error.retryable === true });
      }
    });
  }

  return Object.freeze({
    dock: adapter(() => bindings.values()),
    async join(sessionId: string, uid: string | undefined, raw: unknown, supplied = raw !== undefined, previewOnly = false,
               admit?: (context?: DockSandboxContext) => void) {
      if (supplied && !uid) throw invalid();
      return await serial(uid ?? sessionId, async () => {
        const preview = supplied ? await verify(uid!, raw) : undefined;
        if (disposed || bindings.has(sessionId)) throw invalid();
        const incoming: Binding = { uid, preview, previewOnly };
        const active = uid ? [...bindings.values()].find(entry => entry.uid === uid) : undefined;
        if (active && !sameScope(active, incoming)) throw invalid();
        const key = preview && scopeKey(preview.context);
        // Only a successful admission may refresh earlier callbacks or leave a
        // binding. The Room checks the connection and claims its seat synchronously.
        admit?.(preview?.context);
        let binding = incoming;
        if (preview && key) {
          pruneExpiredDepartures();
          binding = active ?? archived.get(key) ?? incoming;
          if (binding.preview!.context.expiresAtMs <= preview.context.expiresAtMs) binding.preview = preview;
          archived.delete(key);
          confirmations.set(sessionId, { preview, until: Math.min(now() + INITIAL_CONFIRMATION_WINDOW_MS, preview.context.expiresAtMs) });
        }
        bindings.set(sessionId, binding);
        // A grant-less bot may play in an explicitly live Room. Its restriction
        // belongs to that player, not to every later request by real players.
        // A standalone controller has no trusted room mode, so stays closed.
        sandboxSeen ||= Boolean(preview || (previewOnly && !requiresSandbox));
        return binding.preview?.context;
      });
    },
    refresh,
    async reconnect(sessionId: string) {
      const binding = bindings.get(sessionId);
      if (binding?.preview) await refresh(sessionId, binding.uid, undefined, true);
    },
    forPlayer(sessionId: string): DockServer {
      const player = bindings.get(sessionId);
      // A cached room hook can finish another departed player's queued save,
      // but cannot follow that UID into a later, different sandbox context.
      if (player?.previewOnly && !player.preview) return adapter(() => [player]);
      return adapter(() => player ? [player, ...knownBindings().filter(value => value.uid !== player.uid && sameStorage(value, player))] : []);
    },
    // Detached round settlements keep their original storage selection even if
    // the next round prunes departed players or a later join uses another save.
    snapshot(sessionIds: Iterable<string>): DockServer {
      const saved = [...sessionIds].flatMap(id => {
        const value = bindings.get(id);
        return value ? [value] : [];
      });
      return adapter(() => saved);
    },
    prune(sessionIds: Iterable<string>) {
      const retained = new Set(sessionIds);
      for (const id of bindings.keys()) if (!retained.has(id)) remove(id);
    },
    remove,
    clear() { disposed = true; bindings.clear(); archived.clear(); confirmations.clear(); },
  });
}

/** Compatibility for public consumers; Room instances use createRoomDock. */
export function dockServer(services?: GameServices): DockServer { return createRoomDock(services).dock; }
