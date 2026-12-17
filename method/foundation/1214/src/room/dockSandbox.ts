// Host-owned room admission and renewal. Only the supplied client sees the grant.
const SANDBOX = '__loopitDockSandbox';
const MATCH_CONTEXT = '__loopitDockContext';
const GRANT = /^dp1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const UID = /^[1-9][0-9]{0,19}$/;
// Runner allows 15s for Platform; its caller must not time out first.
const REQUEST_TIMEOUT_MS = 20_000;
// Separate budgets for initial preparation and confirmation; matchmaking is separate.
const INITIAL_STAGE_TIMEOUT_MS = 30_000;
const INITIAL_ATTEMPTS = 2;

export type DockSandboxScope = Readonly<{ projectId: string; uid: string; contextId: string; version: 'v1'; roomProtocol?: 1 }>;
type Binding = { projectId: string; ownerUid: string; version: 'v1'; previewUrl: string; region?: string };
type GrantPayload = Readonly<{ protocol: 1; grant: string }>;
type Runtime = {
  getDockSandboxContext?(): Promise<Readonly<{ mode: 'sandbox' }> | undefined>;
  getDockSandboxGrant?(binding: Binding, options?: { reuse?: true }): Promise<unknown>;
};
type Signal = { (listener: () => void): unknown; remove(listener: () => void): unknown };
type SandboxRoom = {
  request(type: string, payload: GrantPayload, options: { timeout: number }): Promise<unknown>;
  onDrop?: Signal;
  onReconnect?: Signal;
  onLeave: Signal;
};

type Admission = {
  readonly scope: DockSandboxScope;
  joinOptions(): { [SANDBOX]: GrantPayload; [MATCH_CONTEXT]?: string };
  attach(room: SandboxRoom, onFatal: (error: Error) => void): Promise<void>;
};

/** Non-authorizing capacity hint, sent before matchmaking by the native SDK. */
export function dockMatchHeaders(options?: { [MATCH_CONTEXT]?: string }): Record<string, string> {
  const context = options?.[MATCH_CONTEXT];
  return context ? { 'x-loopit-dock-context': context } : {};
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown, max: number): value is string =>
  // eslint-disable-next-line no-control-regex -- Dock binding strings must reject ASCII controls.
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const uid = (value: unknown): value is string =>
  typeof value === 'string' && UID.test(value) && BigInt(value) <= 18446744073709551615n;
const unavailable = () => new Error('Could not connect the room to the Dock sandbox. Try again.');
// Only explicit transient failures may keep using an unexpired, verified grant.
const temporary = () => Object.assign(unavailable(), { retryable: true });
const retryable = (error: unknown) => object(error)?.retryable === true ||
  object(error)?.code === 'DOCK_SANDBOX_RETRYABLE' || object(error)?.code === 'TIMEOUT';
const scopeChanged = () => Object.assign(new Error('The Dock sandbox changed. Reload the preview to continue.'), { code: 'DOCK_SANDBOX_SCOPE_CHANGED' });
const checkActive = (signal: AbortSignal) => {
  if (signal.aborted) throw new DOMException('Connection cancelled', 'AbortError');
};
type EntryStage = 'sandbox_binding' | 'sandbox_context' | 'sandbox_grant' | 'sandbox_confirm' | 'sandbox_match';
const entryFailure = (stage: EntryStage, error: unknown) => Object.assign(
  object(error)?.code === 'DOCK_SANDBOX_SCOPE_CHANGED' ? scopeChanged() : retryable(error) ? temporary() : unavailable(), { stage });
export function recordEntryFailure(stage: EntryStage, error: unknown, startedAt: number, attempt: number) {
  // Fixed categories only: upstream errors, URLs, UIDs and grants must not reach logs.
  try { console.warn('[RoomKit sandbox entry]', { stage, attempt, durationMs: Math.max(0, Date.now() - startedAt),
    code: object(error)?.code === 'DOCK_SANDBOX_SCOPE_CHANGED' ? 'scope_changed' : retryable(error) ? 'temporary' : 'rejected' }); }
  catch { /* Diagnostics do not change admission. */ }
}

// The only initial retry owner. SDK/Lab each perform one bounded request.
// Never retry matchmaking, purchases, or an unclassified authorization failure.
function withinBudget<T>(run: () => Promise<T>, signal: AbortSignal, deadline: number): Promise<T> {
  checkActive(signal);
  if (deadline <= Date.now()) return Promise.reject(temporary());
  return new Promise<T>((resolve, reject) => {
    const abort = () => finish(new DOMException('Connection cancelled', 'AbortError'));
    const timer = setTimeout(() => finish(temporary()), deadline - Date.now());
    let settled = false;
    function finish(error?: unknown, value?: T) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error !== undefined) reject(error); else resolve(value as T);
    }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { checkActive(signal); return run(); })
      .then(value => finish(undefined, value), error => finish(error));
  });
}
async function initially<T>(stage: EntryStage, signal: AbortSignal, deadline: number,
    run: (attempt: number, remainingMs: number) => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt++) {
    try { return await withinBudget(() => run(attempt, deadline - Date.now()), signal, deadline); }
    catch (error) {
      checkActive(signal);
      recordEntryFailure(stage, error, startedAt, attempt + 1);
      if (attempt + 1 >= INITIAL_ATTEMPTS || !retryable(error) || deadline <= Date.now()) throw entryFailure(stage, error);
    }
  }
}

const sameScope = (a: DockSandboxScope, b: DockSandboxScope) =>
  a.projectId === b.projectId && a.uid === b.uid && a.contextId === b.contextId && a.version === b.version && a.roomProtocol === b.roomProtocol;

/** The gateway origin is checked separately; verify the release before sending a grant. */
export function assertDockSandboxInvite(endpoint: string, gameId: string | undefined) {
  if (!gameId) throw new Error('Rebuild the game to use Dock sandbox invitations.');
  if (new URL(endpoint).pathname.replace(/\/$/, '') !== `/g/${gameId}`)
    throw new Error('This room code is not for this game.');
}

async function readBinding(signal: AbortSignal): Promise<{ grantBinding: Binding; roomProtocol?: 1 } | undefined> {
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 5_000);
  try {
    const response = await fetch(new URL('dock-binding.json', document.baseURI), {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: request.signal,
    });
    if (!response.ok) throw unavailable();
    const value = object(await response.json());
    if (value?.schemaVersion !== 1 || !text(value.projectId, 256)) throw unavailable();
    if (Object.prototype.hasOwnProperty.call(value, 'disabled')) {
      if (value.disabled !== true || Object.keys(value).length !== 3) throw unavailable();
      return undefined;
    }
    const preview = object(value.preview);
    if (preview?.version !== 'v1' || !uid(preview.ownerUid) || typeof preview.previewUrl !== 'string' ||
        (value.region !== undefined && value.region !== '' && !text(value.region, 128))) throw unavailable();
    const url = new URL(preview.previewUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw unavailable();
    if (value.sandboxPlayers !== undefined && value.sandboxPlayers !== 1) throw unavailable();
    const grantBinding: Binding = { projectId: value.projectId, ownerUid: preview.ownerUid, version: 'v1',
      previewUrl: url.href.replace(/\/+$/, ''), ...(typeof value.region === 'string' ? { region: value.region } : {}) };
    return { grantBinding, roomProtocol: value.sandboxPlayers as 1 | undefined };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export async function prepareDockSandbox(signal: AbortSignal, previousScope?: DockSandboxScope): Promise<Admission | undefined> {
  const noSandbox = () => { if (previousScope) throw scopeChanged(); return undefined; };
  if (typeof window === 'undefined') return noSandbox();
  checkActive(signal);
  const query = new URLSearchParams(window.location.search);
  const framed = window.parent !== window;
  const native = typeof (window as Window & { ReactNativeWebView?: { postMessage?: unknown } }).ReactNativeWebView?.postMessage === 'function';
  const lab = framed && query.has('loopit_preview_host');
  if (query.get('loopit_preview') !== 'draft' || query.get('__loopit_preview') === 'cover' ||
      (!lab && (!native || framed))) return noSandbox();

  const prepareDeadline = Date.now() + INITIAL_STAGE_TIMEOUT_MS;
  // The host publishes an explicit disabled binding for pure Colyseus games.
  // CDN failures and broken bindings cannot select formal mode.
  let binding: Awaited<ReturnType<typeof readBinding>>;
  try { binding = await withinBudget(() => readBinding(signal), signal, prepareDeadline); }
  catch (error) { checkActive(signal); recordEntryFailure('sandbox_binding', error, prepareDeadline - INITIAL_STAGE_TIMEOUT_MS, 1); throw entryFailure('sandbox_binding', error); }
  checkActive(signal);
  if (!binding) return noSandbox();
  const { grantBinding: sandboxBinding, roomProtocol } = binding;
  if (previousScope && (previousScope.projectId !== sandboxBinding.projectId || previousScope.roomProtocol !== roomProtocol))
    throw scopeChanged();

  const runtime = (globalThis as typeof globalThis & { __LoopitRuntime__?: { exports?: Runtime } }).__LoopitRuntime__?.exports;
  let context: Awaited<ReturnType<NonNullable<Runtime['getDockSandboxContext']>>>;
  try { context = await withinBudget(async () => runtime?.getDockSandboxContext?.(), signal, prepareDeadline); }
  catch (error) { checkActive(signal); recordEntryFailure('sandbox_context', error, prepareDeadline - INITIAL_STAGE_TIMEOUT_MS, 1); throw entryFailure('sandbox_context', error); }
  checkActive(signal);
  if (context?.mode !== 'sandbox' || !runtime?.getDockSandboxGrant) {
    const error = unavailable();
    recordEntryFailure('sandbox_context', error, prepareDeadline - INITIAL_STAGE_TIMEOUT_MS, 1);
    throw entryFailure('sandbox_context', error);
  }
  const getGrant = runtime.getDockSandboxGrant.bind(runtime);
  const readGrant = async (expected?: DockSandboxScope, reuse = false) => {
    const requestedAt = Date.now();
    let value: Record<string, unknown> | undefined;
    try { value = object(await getGrant(sandboxBinding, reuse ? { reuse: true } : undefined)); }
    catch (error) { checkActive(signal); throw retryable(error) ? temporary() : unavailable(); }
    checkActive(signal);
    if (value?.protocol !== 1 || value.projectId !== sandboxBinding.projectId ||
        !uid(value.playerId) || (!roomProtocol && value.playerId !== sandboxBinding.ownerUid) || value.version !== 'v1' ||
        typeof value.contextId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.contextId) || typeof value.token !== 'string' || !GRANT.test(value.token) ||
        !Number.isSafeInteger(value.ttlMs) || typeof value.ttlMs !== 'number' ||
        value.ttlMs < 1_000 || value.ttlMs > 3_600_000 ||
        !Number.isSafeInteger(value.expiresAtMs) || typeof value.expiresAtMs !== 'number' ||
        value.expiresAtMs > requestedAt + value.ttlMs + 60_000) throw unavailable();
    const expiresAt = Math.min(value.expiresAtMs, requestedAt + value.ttlMs);
    if (expiresAt <= Date.now()) throw unavailable();
    const scope: DockSandboxScope = Object.freeze({ projectId: sandboxBinding.projectId,
      uid: value.playerId, contextId: value.contextId, version: 'v1', roomProtocol });
    if (expected && !sameScope(expected, scope)) throw scopeChanged();
    return { scope, payload: Object.freeze({ protocol: 1 as const, grant: value.token }),
      expiresAt: value.expiresAtMs, validUntil: expiresAt,
      renewAt: expiresAt - Math.min(60_000, value.ttlMs / 4) };
  };

  let grant = await initially('sandbox_grant', signal, prepareDeadline, attempt =>
    readGrant(previousScope, !previousScope && attempt === 0));
  const scope = grant.scope;
  return {
    scope,
    // Author sandbox rooms published before isolated matching understand only the grant.
    joinOptions: () => ({ [SANDBOX]: grant.payload, ...(roomProtocol ? { [MATCH_CONTEXT]: `s:${scope.contextId}` } : {}) }),
    async attach(room, onFatal) {
      const doc = document;
      let stopped = false;
      let online = true;
      let attached = false;
      let recheck = false;
      let epoch = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      let failures = 0;
      let retryAt = 0;
      let pending: Promise<void> | undefined;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        clearTimeout(expiryTimer);
        signal.removeEventListener('abort', stop);
        doc.removeEventListener('visibilitychange', visible);
        room.onDrop?.remove(dropped);
        room.onReconnect?.remove(restored);
        room.onLeave.remove(stop);
      };
      const verify = async (next: typeof grant, timeout = REQUEST_TIMEOUT_MS) => {
        let ack: Record<string, unknown> | undefined;
        try { ack = object(await room.request(SANDBOX, next.payload, { timeout })); }
        catch (error) {
          // Colyseus 0.18 exposes request timeouts as a plain Error without a
          // code. Match only this request's exact timeout, not server messages.
          const timedOut = error instanceof Error && error.message ===
            `request "${SANDBOX}" timed out after ${timeout}ms.`;
          throw retryable(error) || timedOut ? temporary() : unavailable();
        }
        // A narrow acknowledgement carries no token or upstream error body.
        // Older rooms still return their existing success/error responses.
        if (ack?.protocol === 1 && ack.retryable === true && Object.keys(ack).length === 2) throw temporary();
        if (ack?.protocol !== 1 || !text(ack.projectId, 256) || !uid(ack.uid) ||
            !text(ack.contextId, 128) || ack.version !== 'v1' || ack.expiresAtMs !== next.expiresAt) throw unavailable();
        if (ack.projectId !== scope.projectId || ack.uid !== scope.uid ||
            ack.contextId !== scope.contextId || ack.version !== scope.version) throw scopeChanged();
      };
      const expire = () => {
        if (stopped) return;
        stop();
        onFatal(unavailable());
      };
      const armExpiry = () => {
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(expire, Math.max(0, grant.validUntil - Date.now()));
      };
      const renew = () => {
        if (stopped || !attached || !online || pending) return;
        clearTimeout(timer);
        if (grant.validUntil <= Date.now()) { expire(); return; }
        const due = Math.max(recheck ? 0 : grant.renewAt, retryAt);
        if (due > Date.now()) {
          timer = setTimeout(renew, due - Date.now());
          return;
        }
        recheck = false;
        const ticket = epoch;
        const current = () => !stopped && online && ticket === epoch;
        pending = (async () => {
          const next = await readGrant(scope);
          if (!current()) return;
          await verify(next);
          if (current()) {
            if (next.validUntil <= Date.now()) throw unavailable();
            grant = next;
            failures = 0;
            retryAt = 0;
            armExpiry();
          }
        })().catch((error: Error) => {
          if (!current()) return;
          if (retryable(error) && grant.validUntil > Date.now()) {
            // One pending request, bounded backoff; the independent expiry timer
            // also stops a hung renewal and fences its eventual response.
            const delay = Math.min(1_000 * 2 ** Math.min(failures++, 3), 5_000);
            retryAt = Date.now() + delay * (1 + Math.random() * 0.2);
            return;
          }
          stop();
          onFatal(error);
        }).finally(() => {
          pending = undefined;
          renew();
        });
      };
      const visible = () => { if (!doc.hidden) renew(); };
      const dropped = () => { online = false; epoch++; clearTimeout(timer); };
      const restored = () => { online = true; epoch++; recheck = true; renew(); };
      checkActive(signal);
      signal.addEventListener('abort', stop, { once: true });
      doc.addEventListener('visibilitychange', visible);
      room.onDrop?.(dropped);
      room.onReconnect?.(restored);
      room.onLeave(stop);
      try {
        const deadline = Date.now() + INITIAL_STAGE_TIMEOUT_MS;
        await initially('sandbox_confirm', signal, deadline, async (_attempt, remainingMs) => {
          const ticket = epoch;
          if (stopped || !online) throw unavailable();
          if (grant.renewAt <= Date.now()) {
            const next = await readGrant(scope);
            checkActive(signal);
            if (stopped || !online || ticket !== epoch || deadline <= Date.now()) throw unavailable();
            grant = next;
          }
          checkActive(signal);
          if (stopped || !online || ticket !== epoch || grant.validUntil <= Date.now()) throw unavailable();
          const timeout = Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remainingMs, deadline - Date.now(), grant.validUntil - Date.now()));
          try { await withinBudget(() => verify(grant, timeout), signal, Math.min(deadline, grant.validUntil)); }
          catch (error) { if (grant.validUntil <= Date.now()) throw unavailable(); throw error; }
          if (stopped || !online || ticket !== epoch) throw unavailable();
        });
        checkActive(signal);
        if (stopped || !online || grant.validUntil <= Date.now()) throw unavailable();
        attached = true;
        armExpiry();
        renew();
      } catch (error) {
        stop();
        throw error;
      }
    },
  };
}
