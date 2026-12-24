import { DockClientError, isRejectedCommandStatus, type DockCommerceBinding, type DockPurchaseInput, type Command, type DockAuth, type DockClient, type DockExecution, type Query, type Receipt, type SavedCommand } from './index';
import type { DockPreviewConnection, DockPreviewOptions, DockPreviewController } from '@seedleap/loopit-runtime/preview';

export type DockGameConnection = {
  projectId: string;
  functionUrl: string;
  /** Region hint supplied by the host; omitted when the deployment has no region. */
  region?: string;
  getAuth(): Promise<DockAuth>;
  /** Formal H5 auth fallback; supplied by the host, never by the invite URL. */
  onAuthRequired?: () => void;
  execution?: DockExecution;
  sandbox?: true;
  commerce?: DockCommerceBinding;
  userId?: string;
  setHint?: DockPreviewConnection['setHint'];
  /** Lab-hosted drafts only: forwards a preview notification warning to the verified Lab origin. */
  onNotificationWarning?: (warning: string) => void;
};

/** Message to the Lab for X-Dock-Notification-Warning (e.g. "sandbox_rate_exceeded; limit=10; window=60"). */
export function dockNotificationWarningMessage(binding: { projectId: string; version: string }, warning: string) {
  const [code = '', ...parameters] = warning.split(';').map(part => part.trim());
  const values = new Map(parameters.map(p => p.split('=').map(part => part.trim()) as [string, string]));
  const count = (name: string) => (/^[0-9]{1,6}$/.test(values.get(name) ?? '') ? Number(values.get(name)) : undefined);
  const limit = count('limit'), windowSeconds = count('window');
  return {
    type: 'loopit:dock-notification-warning' as const, protocol: 1 as const,
    projectId: binding.projectId, version: binding.version, warning,
    ...(/^[a-z][a-z0-9_]{0,63}$/.test(code) ? { code } : {}),
    ...(limit !== undefined ? { limit } : {}), ...(windowSeconds !== undefined ? { windowSeconds } : {}),
  };
}
export type DockGameView = {
  /** Resolves only after the game has loaded its actual server state. */
  ready?: Promise<void>;
  /** Stop input and reconcile writes. Return a rollback on failed switch. */
  prepareChange(reason: 'switch' | 'restart'): Promise<void | (() => void | Promise<void>)>;
  destroy(): void;
};

/** Keep a recovery route's decoder and consumer paired, including heterogeneous
 * routes. Unknown wire data is decoded before it reaches the typed consumer.
 */
export function dockRecovery<R>(route: Query<R>, consume: (receipt: Receipt<R>, saved: SavedCommand) => void | Promise<void>) {
  return { route: { path: route.path, parse: (value: unknown) => value },
    consume: (receipt: Receipt<unknown>, saved: SavedCommand) => consume({ ...receipt, result: route.parse(receipt.result) }, saved),
  };
}

/** Framework-neutral lifecycle. Startup/explicit refresh recover then load.
 * Commands consume their receipt and refresh state by default; a consumer that
 * already applies the complete result can opt out of that extra read.
 */
export function createDockSession<T>(options: {
  client: DockClient;
  resolve: Parameters<DockClient['recover']>[0];
  load(uid: string): Promise<T>;
  apply(state: T, uid: string): void;
  status(state: 'loading' | 'ready' | 'paused' | 'error' | 'closed', error?: unknown): void;
  /** Cancel partial input; do not synthesize pointer-up events. */
  pause(): void;
  /** Optional business-owned persistence for unsubmitted editor content. */
  saveDraft?(): void | Promise<void>;
}) {
  let closed = false, changing = false, writable = false;
  let actorUid: string | undefined;
  let active: Promise<unknown> | undefined;
  let refreshing: Promise<void> | undefined;
  const status = (state: Parameters<typeof options.status>[0], error?: unknown) => {
    writable = state === 'ready';
    if (!closed || state === 'closed') options.status(state, error);
  };
  const assertOpen = () => { if (closed) throw Error('SESSION_CLOSED'); };
  async function reconcile() {
    assertOpen();
    const uid = await options.client.currentActor();
    if (actorUid !== undefined && actorUid !== uid) throw Error('ACTOR_CHANGED');
    actorUid = uid;
    await options.client.recover(saved => {
      if (saved.actorUid !== uid) throw Error('ACTOR_CHANGED');
      const handler = options.resolve(saved);
      return handler && { route: handler.route, consume: async (receipt, original) => {
        assertOpen(); await handler.consume(receipt, original);
      } };
    });
    await loadState(uid);
  }
  async function loadState(uid: string) {
    const state = await options.load(uid);
    if (closed) return;
    if (await options.client.currentActor() !== uid) throw Error('ACTOR_CHANGED');
    if (closed) return;
    // The outgoing actor is reconciled before a preview switch, but its view
    // must remain hidden until a failed switch rolls back and reloads it.
    if (!changing) options.apply(state, uid);
    status(changing ? 'paused' : 'ready');
  }
  function run<R>(work: () => Promise<R>, recoverableError?: (error: DockClientError) => boolean): Promise<R> {
    status('loading');
    const task = Promise.resolve().then(work).catch(async error => {
      let canContinue = false;
      // A rejected command or unsubmitted purchase keeps its error local to
      // the action; uncertain/confirmed writes still need receipt recovery.
      if (recoverableError && !closed && !changing && error instanceof DockClientError && !error.operation && recoverableError(error)) {
        try { canContinue = await options.client.currentActor() === actorUid; }
        catch { /* An unavailable identity cannot restore a writable session. */ }
      }
      if (!closed) status(changing ? 'paused' : canContinue ? 'ready' : 'error', canContinue ? undefined : error);
      throw error;
    });
    active = task;
    void task.finally(() => { if (active === task) active = undefined; }).catch(() => {});
    return task;
  }
  function refresh(): Promise<void> {
    if (closed) return Promise.reject(Error('SESSION_CLOSED'));
    if (changing) return Promise.reject(Error('SESSION_NOT_READY'));
    if (refreshing) return refreshing;
    const read = () => {
      assertOpen();
      if (changing) throw Error('SESSION_NOT_READY');
      return run(reconcile);
    };
    // A write no longer necessarily reloads. Queue an explicit refresh after
    // it, including recovery of an ambiguous failure, and coalesce callers.
    const task = active ? active.then(read, read) : read();
    refreshing = task;
    void task.finally(() => { if (refreshing === task) refreshing = undefined; }).catch(() => {});
    return task;
  }
  const ready = refresh();
  void ready.catch(() => {});
  return {
    ready, refresh,
    async command<I, R>(route: Command<I, R>, input: NoInfer<I>, commandOptions?: {
      operationId?: string;
      /** Set false only when the registered consumer applies all required view state. */
      refresh?: boolean;
    }): Promise<Receipt<R>> {
      assertOpen();
      if (!writable || active || refreshing || changing) throw Error('SESSION_NOT_READY');
      const { refresh: refreshAfterCommand = true, ...requestOptions } = commandOptions ?? {};
      return run(async () => {
        let saved!: SavedCommand;
        let handler!: NonNullable<ReturnType<typeof options.resolve>>;
        // Use the client's request identity for the session check as well.
        // Keep the wire result intact for consumers with their own decoder.
        const wire = await options.client.command({ ...route, parse: (value: unknown) => value }, input, { ...requestOptions, assertRecoverable(original) {
          if (original.actorUid !== actorUid) throw Error('ACTOR_CHANGED');
          const resolved = options.resolve(original);
          if (!resolved || resolved.route.path !== original.path) throw Error(`RECOVERY_ROUTE_REQUIRED: ${original.path}`);
          saved = original; handler = resolved;
        } });
        try {
          const receipt = { ...wire, result: route.parse(wire.result) };
          if (!closed && !changing) {
            await handler.consume({ ...wire, result: handler.route.parse(wire.result) }, saved);
            if (!closed) await options.client.acknowledge(saved);
            if (!closed && !changing && refreshAfterCommand) await loadState(actorUid!);
          }
          if (!closed) status(changing ? 'paused' : 'ready');
          return receipt;
        } catch (error) {
          const failure = new DockClientError(error instanceof DockClientError ? error.code : 'RECEIPT_NOT_APPLIED',
            error instanceof Error ? error.message : String(error), error instanceof DockClientError ? error.status : undefined,
            { operationId: wire.operation.id, status: 'confirmed' });
          failure.cause = error;
          throw failure;
        }
      }, error => error.code === 'INVALID_JSON' || isRejectedCommandStatus(error.status, error.code));
    },
    async purchaseProduct(input: DockPurchaseInput) {
      assertOpen();
      if (!writable || active || refreshing || changing) throw Error('SESSION_NOT_READY');
      return run(async () => {
        const result = await options.client.purchaseProduct(input, { assertRecoverable(saved) {
          assertOpen();
          if (changing) throw Error('SCOPE_CHANGED');
          if (saved.actorUid !== actorUid) throw Error('ACTOR_CHANGED');
        } });
        assertOpen();
        if (changing) throw Error('SCOPE_CHANGED');
        if (result.status === 'delivered' || result.status === 'refunded') await loadState(actorUid!);
        else if (result.status === 'pending') status('error', new DockClientError('PURCHASE_PENDING', 'Resolve the original purchase before continuing'));
        else if (result.status === 'needs_repair') status('error', new DockClientError('PURCHASE_NEEDS_REPAIR', 'Contact support for the original purchase; do not buy again automatically'));
        else status('ready');
        return result;
      }, error => error.code === 'PURCHASE_NOT_SUBMITTED');
    },
    async prepareChange(_reason: 'switch' | 'restart'): Promise<() => Promise<void>> {
      assertOpen();
      if (changing) throw Error('SESSION_NOT_READY');
      changing = true; status('paused');
      try {
        options.pause(); await options.saveDraft?.();
        // A lost response is resolved by replaying the original journal below.
        await active?.catch(() => {});
        await reconcile();
        return async () => {
          if (closed || !changing) return;
          changing = false;
          // A refused switch must restore the outgoing actor from the server
          // before input is enabled. Business views may have hidden its data
          // immediately to protect the identity boundary.
          await run(reconcile);
        };
      } catch (error) { changing = false; status('error', error); throw error; }
    },
    destroy() {
      if (closed) return;
      closed = true; writable = false;
      try { options.pause(); } finally { status('closed'); }
    },
  };
}
export interface DockGameOptions {
  formal?: DockGameConnection;
  /** Host-owned binding to a checked backend version; never read from an invite URL. */
  preview?: Pick<DockPreviewOptions, 'projectId' | 'version' | 'previewUrl'> & { ownerUid: string; region?: string; commerce?: DockCommerceBinding };
  language?: string;
  /** Host-supplied author identity; separate from the formal project ticket. */
  getAuthorAuth?: DockGameConnection['getAuth'];
  /** Only for an explicit test host; App identity is the SDK default. */
  getAuthorToken?: DockPreviewOptions['getAuthorToken'];
  /** The game scroll viewport. Editor reserves the actual official panel height. */
  viewport?: HTMLElement;
  /** Power retains room on switch, clears stale scene references on restart. */
  mount(connection: DockGameConnection, reason: 'open' | 'switch' | 'restart'): DockGameView | Promise<DockGameView>;
}

type PreviewGrant = { protocol: 1; projectId: string; version: string; contextId: string; playerId: string; token: string; ttlMs: number };
type LoopitRuntimeExports = {
  tripCapabilityGate?: (value: { allowed: false; capabilityId: 'social'; reason: 'anonymous' }) => void;
  leapBridgeAuth?: { getAuthInfo(): Promise<{ data: { userId?: string | number; token?: string } }> };
  getDockSandboxContext?(): Promise<Readonly<{ mode: 'sandbox' }> | undefined>;
  getDockSandboxGrant?(binding: NonNullable<DockGameOptions['preview']>, options?: { reuse?: true }): Promise<PreviewGrant & { expiresAtMs: number }>;
};
const loopitRuntimeExports = () =>
  (globalThis as typeof globalThis & { __LoopitRuntime__?: { exports?: LoopitRuntimeExports } }).__LoopitRuntime__?.exports;
const isNativeWebView = () =>
  typeof window !== 'undefined' && typeof (window as Window & { ReactNativeWebView?: { postMessage?: unknown } }).ReactNativeWebView?.postMessage === 'function';
const isValidGrantTtl = (ttlMs: unknown): ttlMs is number => Number.isSafeInteger(ttlMs) && (ttlMs as number) >= 1000 && (ttlMs as number) <= 3600000;
async function withTimeout<T>(timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeoutMs);
  try { return await work(abort.signal); } finally { clearTimeout(timer); }
}

/** Reuse loopit-runtime's capability overlay for external visitors (draft query only controls UI, never grants access). */
function openLoopitForExternalVisitor(): void {
  if (typeof window === 'undefined' || isNativeWebView()) return;
  if (new URLSearchParams(window.location.search).get('loopit_preview') === 'draft') return;
  const verdict = { allowed: false as const, capabilityId: 'social' as const, reason: 'anonymous' as const };
  const runtime = loopitRuntimeExports();
  if (typeof runtime?.tripCapabilityGate === 'function') runtime.tripCapabilityGate(verdict);
}

/** Host publishes this public, non-secret manifest beside index.html for project/version routing. */
export async function loadDockBinding(services: { documentUrl?: string; fetch?: typeof fetch } = {}): Promise<Pick<DockGameOptions, 'formal' | 'preview' | 'getAuthorAuth'>> {
  const url = new URL('dock-binding.json', services.documentUrl ?? document.baseURI);
  const response = await (services.fetch ?? fetch)(url.href, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw Error('HOST_BINDING_UNAVAILABLE: the host has not connected this project');
  const value = await response.json();
  const endpoint = (text: unknown): string => {
    if (typeof text !== 'string') throw Error('INVALID_HOST_BINDING');
    const u = new URL(text);
    if (u.username || u.password || u.search || u.hash || !['https:', 'http:'].includes(u.protocol)) throw Error('INVALID_HOST_BINDING');
    return u.href.replace(/\/+$/, '');
  };
  if (value?.schemaVersion !== 1 || typeof value.projectId !== 'string' || !value.projectId.trim()) throw Error('INVALID_HOST_BINDING');
  const projectId = value.projectId;
  const commerce: DockCommerceBinding | undefined = value.commerce;
  if (commerce && (commerce.schema_version !== 2 || typeof commerce.manifest_hash !== 'string' || !/^[a-f0-9]{64}$/.test(commerce.manifest_hash))) throw Error('INVALID_HOST_BINDING');
  const appAuth = async (): Promise<DockAuth> => {
    // Use the loaded Runtime facade; a bare package import cannot resolve in published H5.
    const auth = loopitRuntimeExports()?.leapBridgeAuth;
    if (typeof auth?.getAuthInfo !== 'function') { openLoopitForExternalVisitor(); throw Error('AUTH_REQUIRED: Loopit App runtime is unavailable for this identity'); }
    let data: { userId?: string | number; token?: string };
    try { ({ data } = await auth.getAuthInfo()); } catch (error) { openLoopitForExternalVisitor(); throw error; }
    if (!data?.userId || !data?.token) { openLoopitForExternalVisitor(); throw Error('AUTH_REQUIRED: current App identity is unavailable'); }
    return { userId: data.userId, token: data.token };
  };
  const formal = value.formal ? {
    projectId, functionUrl: endpoint(value.formal.functionUrl), region: value.region, ...(commerce ? { commerce } : {}),
    onAuthRequired: openLoopitForExternalVisitor, getAuth: appAuth,
  } : undefined;
  if (value.preview && (typeof value.preview.version !== 'string' || !value.preview.version)) throw Error('INVALID_HOST_BINDING');
  const preview = value.preview ? { projectId, ownerUid: value.preview.ownerUid, version: value.preview.version, previewUrl: endpoint(value.preview.previewUrl), region: value.region, ...(commerce ? { commerce } : {}) } : undefined;
  if (!formal && !preview) throw Error('INVALID_HOST_BINDING');
  return { formal, preview, getAuthorAuth: appAuth };
}

function reservePreviewSpace(viewport: HTMLElement): () => void {
  if (typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return () => {};
  const previous = { maxHeight: viewport.style.maxHeight, marginBottom: viewport.style.marginBottom, overflowY: viewport.style.overflowY };
  let panel: Element | null = null;
  const update = () => {
    const next = document.querySelector('[data-loopit-preview]');
    if (next !== panel) { if (panel) resize.unobserve(panel); panel = next; if (panel) resize.observe(panel); }
    // Restore first so a constrained viewport does not progressively shrink.
    Object.assign(viewport.style, previous);
    if (!panel) return;
    const rect = viewport.getBoundingClientRect();
    const inset = Math.max(0, rect.bottom - panel.getBoundingClientRect().top + 12);
    if (!inset) return;
    viewport.style.maxHeight = `${Math.max(0, rect.height - inset)}px`;
    // Keep its layout footprint so a centered GameView does not drop back into the panel.
    viewport.style.marginBottom = `calc(${previous.marginBottom || '0px'} + ${inset}px)`;
    viewport.style.overflowY = 'auto';
  };
  const resize = new ResizeObserver(update), mutation = new MutationObserver(update);
  resize.observe(viewport); mutation.observe(document.body, { childList: true }); window.addEventListener('resize', update); update();
  return () => { resize.disconnect(); mutation.disconnect(); window.removeEventListener('resize', update); Object.assign(viewport.style, previous); };
}

/** Host policy is public and carries no identity. An unavailable policy never
 * enables anonymous access; the existing creator authorization still applies. */
async function allowsAnonymousDraft(binding: NonNullable<DockGameOptions['preview']>, fetcher: typeof fetch): Promise<boolean> {
  try {
    return await withTimeout(5000, async signal => {
      const response = await fetcher(`${binding.previewUrl}/__dock/preview/config`, {
        headers: binding.region ? { 'x-region': binding.region } : {},
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
      });
      return response.ok && (await response.json())?.allowAnonymous === true;
    });
  } catch { return false; }
}

/** Basic isolated gameplay survives optional panel failures. Grants owner UID or slot 1 when anonymous testing is enabled. */
async function openDraft(binding: NonNullable<DockGameOptions['preview']>,
  authorize: () => Promise<string>, playerId: 'self' | '1', fetcher: typeof fetch) {
  const uid = playerId === 'self' ? binding.ownerUid : playerId;
  let deadline = 0, grant: PreviewGrant, renewing: Promise<void> | undefined;
  async function request(): Promise<PreviewGrant> {
    const token = await authorize();
    return withTimeout(15000, async signal => {
      const response = await fetcher(`${binding.previewUrl}/__dock/preview/session`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(binding.region ? { 'x-region': binding.region } : {}) },
        body: JSON.stringify({ playerId }), redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
      });
      const value = await response.json();
      if (!response.ok) throw Error(value?.error?.code ?? 'DRAFT_UNAVAILABLE');
      if (value?.protocol !== 1 || value.projectId !== binding.projectId || value.version !== binding.version ||
        value.playerId !== uid || typeof value.contextId !== 'string' || !value.contextId ||
        !value.token?.startsWith('dp1.') || !isValidGrantTtl(value.ttlMs)) throw Error('INVALID_PREVIEW_GRANT');
      return value;
    });
  }
  grant = await request(); deadline = performance.now() + grant.ttlMs / 2;
  const execution = Object.freeze({ kind: 'preview' as const, contextId: grant.contextId, version: binding.version });
  const connection: DockGameConnection = {
    projectId: binding.projectId, functionUrl: binding.previewUrl, region: binding.region, userId: uid, execution,
    async getAuth() {
      await authorize();
      if (performance.now() >= deadline) {
        renewing ??= request().then(next => {
          if (next.contextId !== execution.contextId) throw Error('PREVIEW_RESTARTED');
          grant = next; deadline = performance.now() + grant.ttlMs / 2;
        }).finally(() => { renewing = undefined; });
        await renewing;
      }
      return { userId: uid, token: grant.token, preview: execution };
    },
  };
  return { connection };
}

/** Lab exchanges the author's credential on its server; only a scoped grant crosses the parent channel. */
async function openLabDraft(binding: NonNullable<DockGameOptions['preview']>, host: string, signal: AbortSignal) {
  const origin = new URL(host);
  if (origin.origin !== host || !['https:', 'http:'].includes(origin.protocol) || typeof window === 'undefined' || window.parent === window) throw Error('PREVIEW_HOST_REQUIRED');
  async function request(): Promise<PreviewGrant & { previewUrl: string }> {
    if (signal.aborted) throw Error('GAME_CLOSED');
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', receive); window.removeEventListener('load', send); signal.removeEventListener('abort', abort); };
      const fail = (code: string) => { cleanup(); reject(Error(code)); };
      const abort = () => fail('GAME_CLOSED');
      const receive = (event: MessageEvent) => {
        if (event.source !== window.parent || event.origin !== host ||
            event.data?.type !== 'loopit:dock-preview:response' || event.data.protocol !== 1 || event.data.requestId !== requestId) return;
        if (event.data.error) { fail('DOCK_PREVIEW_UNAVAILABLE'); return; }
        const value = event.data.session;
        if (value?.protocol !== 1 || value.projectId !== binding.projectId || value.version !== binding.version ||
            value.previewUrl !== binding.previewUrl || !['1', '2', '3', '4'].includes(value.playerId) ||
            typeof value.contextId !== 'string' || !value.contextId || value.contextId.length > 128 ||
            typeof value.token !== 'string' || value.token.length > 512 || !/^dp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value.token) ||
            !isValidGrantTtl(value.ttlMs)) { fail('INVALID_PREVIEW_GRANT'); return; }
        cleanup(); resolve(value);
      };
      const send = () => window.parent.postMessage({ type: 'loopit:dock-preview:request', protocol: 1, requestId, projectId: binding.projectId, version: binding.version }, host);
      const timer = setTimeout(() => fail('PREVIEW_HOST_TIMEOUT'), 45000);
      window.addEventListener('message', receive); signal.addEventListener('abort', abort, { once: true });
      // Send after document load so parent does not treat this first grant as stale.
      if (window.document.readyState === 'complete') send(); else window.addEventListener('load', send, { once: true });
    });
  }
  const started = performance.now();
  let grant = await request(), deadline = started + grant.ttlMs / 2, renewing: Promise<void> | undefined;
  const execution = Object.freeze({ kind: 'preview' as const, contextId: grant.contextId, version: binding.version });
  const playerId = grant.playerId;
  const connection: DockGameConnection = {
    projectId: binding.projectId, functionUrl: binding.previewUrl, region: binding.region, userId: playerId, execution,
    // `host` is the Lab origin checked above; never '*'.
    onNotificationWarning: warning => { if (!signal.aborted) window.parent.postMessage(dockNotificationWarningMessage(binding, warning), host); },
    async getAuth() {
      if (signal.aborted) throw Error('GAME_CLOSED');
      if (performance.now() >= deadline) {
        const requested = performance.now();
        renewing ??= request().then(next => {
          if (next.contextId !== execution.contextId) throw Error('PREVIEW_RESTARTED');
          if (next.playerId !== playerId) throw Error('ACTOR_CHANGED');
          grant = next; deadline = requested + grant.ttlMs / 2;
        }).finally(() => { renewing = undefined; });
        await renewing;
      }
      if (signal.aborted) throw Error('GAME_CLOSED');
      return { userId: playerId, token: grant.token, preview: execution };
    },
  };
  return { connection };
}

/** One entry point for React useEffect or a plain H5 application. Return destroy
 * immediately from useEffect; handle ready errors visibly. Formal playback never
 * loads preview code or asks for preview authorization. Draft data stays isolated;
 * anonymous draft testing requires the server's explicit opt-in.
 */
export function startDockGame(options: DockGameOptions, services: {
  /** Internal test seams; applications use the browser URL and packaged SDK. */
  href?: string;
  loadPreview?: () => Promise<Pick<typeof import('@seedleap/loopit-runtime/preview'), 'startDockPreview'>>;
  fetch?: typeof fetch;
} = {}): { ready: Promise<void>; retry(): Promise<void>; destroy(): void } {
  let disposed = false, failed = false;
  let game: DockGameView | undefined;
  let candidate: DockGameView | undefined;
  let preview: DockPreviewController | null | undefined;
  let releaseSpace: (() => void) | undefined;
  let hostedAbort: AbortController | undefined;
  let close!: () => void;
  const closed = new Promise<void>(resolve => { close = resolve; });
  const href = services.href ?? (typeof window !== 'undefined' ? window.location.href : 'https://no-browser.invalid');
  const query = new URL(href).searchParams;
  const mode = query.get('__loopit_preview');
  const draft = mode !== 'cover' && query.get('loopit_preview') === 'draft';
  function release() {
    hostedAbort?.abort(); hostedAbort = undefined;
    preview?.destroy(); preview = undefined;
    releaseSpace?.(); releaseSpace = undefined;
    candidate?.destroy(); candidate = undefined;
    game?.destroy(); game = undefined;
  }
  async function activate(connection: DockGameConnection, reason: 'open' | 'switch' | 'restart') {
    if (disposed) return;
    const previous = reason === 'switch' ? game : undefined;
    // A reset invalidates the old world. A player switch keeps its paused view
    // until the candidate has loaded, so a failed read can restore it intact.
    if (!previous) { game?.destroy(); game = undefined; }
    let next: DockGameView | undefined;
    try {
      const mounting = Promise.resolve(options.mount(connection, reason));
      next = await Promise.race([mounting, closed.then(() => undefined)]);
      if (!next) {
        // Async mount may complete after this document has already moved on.
        void mounting.then(view => view.destroy(), () => {});
        return;
      }
      if (disposed) { next.destroy(); return; }
      candidate = next;
      // SDK initialization waits for activate before exposing its controller.
      // Disposal must unblock it even if destroying the game strands its ready.
      await Promise.race([next.ready, closed]);
      if (disposed) return;
      game = next; candidate = undefined;
      previous?.destroy();
      failed = false;
    } catch (error) {
      if (candidate === next) { candidate = undefined; next?.destroy(); }
      failed = !game;
      throw error;
    }
  }
  async function initialize(reuseInitialGrant: boolean) {
    // Explicit options remain supported for trusted embedders and tests. Games
    // normally consume the single host manifest without writing configuration.
    // A failed attempt must reread the host manifest on retry. Do not cache it
    // by mutating the caller's options (the host may have repaired its binding).
    const config = options.formal || options.preview ? options : { ...options, ...await loadDockBinding() };
    if (disposed) return;
    const binding = config.preview;
    const labHost = draft ? query.get('loopit_preview_host') : null;
    const ordinaryHostedDraft = labHost !== null && !binding?.commerce;
    const runtime = loopitRuntimeExports();
    // A framed host must explicitly establish its mode. Missing SDK/Lab support
    // cannot silently send an author test through formal App authentication.
    const framed = typeof window !== 'undefined' && window.parent && window.parent !== window && !isNativeWebView();
    if (framed && !runtime?.getDockSandboxContext && !ordinaryHostedDraft) throw Error('SANDBOX_CONTEXT_REQUIRED');
    let sandbox: Readonly<{ mode: 'sandbox' }> | undefined;
    try { sandbox = await runtime?.getDockSandboxContext?.(); }
    catch (error) {
      // Older hosted drafts use main's separate simulated-player handshake.
      // This route never grants sandbox purchase authority or formal identity.
      if (!ordinaryHostedDraft || (error as { code?: string })?.code !== 'SANDBOX_CONTEXT_REQUIRED') throw error;
    }
    if (disposed) return;
    if (sandbox?.mode === 'sandbox') {
      if (!binding || binding.version !== 'v1' || !binding.ownerUid || !runtime?.getDockSandboxGrant ||
        (config.formal && config.formal.projectId !== binding.projectId)) throw Error('SANDBOX_BINDING_REQUIRED');
      const readGrant = async (reuse = false) => {
        const requestedAtMs = Date.now();
        // Share first admission with RoomKit; retry and renewal must fetch a
        // fresh grant so a reset/rejection cannot keep returning the old one.
        const grant = await runtime.getDockSandboxGrant!(binding, reuse ? { reuse: true } : undefined);
        const expectedPlayer = grant.playerId === binding.ownerUid ? binding.ownerUid
          : String((await config.getAuthorAuth?.())?.userId ?? '');
        if (grant.protocol !== 1 || grant.projectId !== binding.projectId || grant.version !== binding.version ||
          grant.playerId !== expectedPlayer || !grant.playerId || !grant.contextId || !grant.token.startsWith('dp1.') || grant.expiresAtMs <= Date.now()) throw Error('SANDBOX_SCOPE_MISMATCH');
        // Lease renewal must not wait for an issuer clock that leads this browser.
        const renewBeforeMs = Math.min(60_000, Math.max(1000, grant.ttlMs / 4));
        return { ...grant, renewAtMs: Math.min(grant.expiresAtMs, requestedAtMs + grant.ttlMs) - renewBeforeMs };
      };
      let grant = await readGrant(reuseInitialGrant);
      if (disposed) return;
      const { contextId, playerId } = grant;
      const execution: DockExecution = Object.freeze({ kind: 'preview', version: grant.version, contextId });
      await activate({ projectId: binding.projectId, functionUrl: binding.previewUrl, region: binding.region, commerce: binding.commerce,
        sandbox: true, execution, userId: grant.playerId, getAuth: async () => {
          if (disposed) throw Error('GAME_CLOSED');
          if (grant.renewAtMs <= Date.now()) grant = await readGrant();
          if (grant.contextId !== contextId || grant.playerId !== playerId) throw Error('SCOPE_CHANGED');
          return { userId: grant.playerId, token: grant.token, preview: execution };
        } }, 'open');
      return;
    }
    if (labHost !== null) {
      if (!binding?.ownerUid || !binding.projectId || !binding.version || !binding.previewUrl) throw Error('PREVIEW_BINDING_REQUIRED');
      if (config.formal && config.formal.projectId !== binding.projectId) throw Error('PROJECT_MISMATCH');
      const hosted = await openLabDraft(binding, labHost, hostedAbort!.signal);
      if (!disposed) await activate(hosted.connection, 'open');
      return;
    }
    if (!draft || !binding?.ownerUid) {
      if (!config.formal) throw Error('FORMAL_BINDING_REQUIRED: host must configure the game service');
      await activate(config.formal, 'open'); return;
    }
    if (!binding?.projectId || !binding.version || !binding.previewUrl) {
      throw Error('PREVIEW_BINDING_REQUIRED: host must configure the draft backend version and preview URL');
    }
    if (config.formal && config.formal.projectId !== binding.projectId) throw Error('PROJECT_MISMATCH');
    const anonymous = await allowsAnonymousDraft(binding, services.fetch ?? fetch);
    if (disposed) return;
    const getAuthorAuth = config.getAuthorAuth ?? config.formal?.getAuth;
    if (!anonymous) {
      if (!getAuthorAuth) throw Error('AUTH_REQUIRED');
      const auth = await getAuthorAuth();
      if (disposed) return;
      if (String(auth.userId) !== binding.ownerUid) {
        await activate(config.formal!, 'open'); return;
      }
    }
    const draftBinding = anonymous ? { ...binding, previewUrl: `${binding.previewUrl}/anonymous` } : binding;
    const getAuthorToken = async () => {
      // The published panel API expects a nonempty provider value. This public
      // marker is NOT an author credential; only the enabled anonymous route
      // accepts this session request. Gameplay always uses a server-issued grant.
      if (anonymous) return 'anonymous-preview';
      const current = await getAuthorAuth!();
      if (String(current.userId) !== binding.ownerUid || !current.token || current.token.startsWith('dp1.')) throw Error('ACTOR_CHANGED');
      return options.getAuthorToken ? options.getAuthorToken() : current.token;
    };
    let gameError: unknown;
    try {
      const sdk = await (services.loadPreview ?? (() => import('@seedleap/loopit-runtime/preview')))();
      if (disposed) return;
      preview = await sdk.startDockPreview({ ...draftBinding, language: options.language, getAuthorToken,
        beforeChange: async reason => {
          if (disposed) throw Error('GAME_CLOSED');
          return game?.prepareChange(reason);
        }, activate: async (connection, reason) => {
          try { await activate(connection, reason); }
          catch (error) { gameError = error; throw error; }
        },
      });
      if (disposed) { preview?.destroy(); preview = undefined; return; }
      if (!preview) throw Error('PREVIEW_CONTEXT_CHANGED');
    } catch (error) {
      if (disposed) return;
      // A real game/data error remains visible. Only optional tool failures can
      // fall back to basic gameplay, still in server-isolated draft data.
      if (gameError === error) throw error;
      preview?.destroy(); preview = undefined;
      const own = await openDraft(draftBinding, getAuthorToken, anonymous ? '1' : 'self', services.fetch ?? fetch);
      if (!disposed) await activate(own.connection, 'open');
      return;
    }
    if (options.viewport) {
      try { releaseSpace = reservePreviewSpace(options.viewport); }
      catch { /* Optional panel layout cannot stop the running game. */ }
    }
  }
  let attempt: Promise<void>;
  function start(reuseInitialGrant = false) {
    failed = false;
    // Failed startup/reset can leave a controller without a valid game. Replace
    // it on retry instead of layering another panel over the failed attempt.
    release();
    hostedAbort = new AbortController();
    attempt = initialize(reuseInitialGrant).catch(error => { failed = true; release(); throw error; });
    // Keep the rejection visible to callers, including React StrictMode users.
    void attempt.catch(() => {});
    return attempt;
  }
  const ready = start(true);
  return { ready,
    /** Retry failed startup/reset. A refused switch retains the current game;
     * retry the target player from the panel. Live sessions use session.refresh()
     * so a transient read/write error does not discard the current editor. */
    retry() {
      if (disposed) return Promise.reject(Error('GAME_CLOSED'));
      return failed ? start() : attempt;
    },
    destroy() {
      if (disposed) return;
      disposed = true; close(); release();
    },
  };
}
