/** Host-prepared H5 client. No server SDK or fixture dependency. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type RecordKey = Readonly<{ collection: string; id: string }>;
export type VersionRef = Readonly<{ key: RecordKey; version: number }>;
export type Versioned<T> = Readonly<{ ref: VersionRef; schemaVersion: number; value: T }>;
export type OperationKey = Readonly<{ id: string; action: string; target: RecordKey }>;
/** Wire contract from scripts/runtime/state.ts. Business data is always in result. */
export type Receipt<R> = Readonly<{ operation: OperationKey; committedAtMs: number; changed: VersionRef[]; result: R }>;
export type Decoder<T> = (value: unknown) => T;
export type Query<T> = Readonly<{ path: string; parse: Decoder<T> }>;
export type Command<I, R> = Query<R> & { readonly inputType?: I };
export type DockExecution = Readonly<{ kind: 'preview'; contextId: string; version: string }>;
export type DockAuth = { userId: string | number; token: string; preview?: DockExecution };
export type DockStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;
export type SavedCommand = Readonly<{
  projectId: string;
  functionUrl: string;
  execution?: DockExecution;
  actorUid: string;
  operationId: string;
  path: string;
  input: Json;
  status: 'pending' | 'confirmed';
  receipt?: Receipt<Json>;
}>;
export type DockPurchaseInput = Readonly<{ request_id: string; product_id: string; product_version: number }>;
/** App requestId is diagnostic. Only the author sandbox uses H5 request_id for replay. */
export type DockPurchaseResult = Readonly<{ request_id?: string; requestId?: string;
  status: 'delivered' | 'pending' | 'cancelled' | 'failed' | 'closed' | 'rejected' | 'refunded' | 'needs_repair'; code?: string }>;
export type DockCommerceBinding = Readonly<{ schema_version: 2; manifest_hash: string }>;
const PURCHASE_PATH = '__dock/purchase';
function purchaseId(value: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(value)) fail('INVALID_INPUT', 'Invalid purchase request ID');
  return value;
}
export type DockClientOptions = {
  /** Both values come from trusted host/project configuration, never an invite URL. */
  projectId: string;
  functionUrl: string;
  /** Region hint for the Edge/Data path. The host may override per environment. */
  region?: string;
  getAuth: () => Promise<DockAuth>;
  /** Host-owned opaque declaration identity; prices/rewards remain server-owned. */
  commerce?: DockCommerceBinding;
  /** Host UI fallback for a formal request rejected as unauthenticated. */
  onAuthRequired?: () => void;
  /** Immutable for this client. Recreate after a preview restart or backend update. */
  execution?: DockExecution;
  /** Set only by the Runtime-authorized host connection. */
  sandbox?: true;
  /** Host hook for a preview reply's X-Dock-Notification-Warning. The client also logs it. */
  onNotificationWarning?: (warning: string) => void;
  storage: DockStorage;
  fetch?: typeof globalThis.fetch;
};
const NOTIFICATION_WARNING_HEADER = 'X-Dock-Notification-Warning';
export class DockClientError extends Error {
  declare cause?: unknown;
  constructor(public readonly code: string, message: string, public readonly status?: number,
    /** A confirmed commit remains successful even when local delivery fails. */
    public readonly operation?: Pick<SavedCommand, 'operationId' | 'status'>) {
    super(message);
    this.name = 'DockClientError';
  }
}
const fail = (code: string, message: string): never => { throw new DockClientError(code, message); };
// A rejected project credential says nothing about an earlier request's commit.
export const isRejectedCommandStatus = (status?: number, code?: string) => code !== 'GAME_ACCESS_DENIED' && status !== undefined && [400, 403, 404, 405, 410, 413, 415, 422].includes(status);
function operationError(error: unknown, operation: Pick<SavedCommand, 'operationId' | 'status'>, keepOperation = false): DockClientError {
  const original = error instanceof DockClientError ? error : undefined;
  const failure = new DockClientError(original?.code ?? (operation.status === 'confirmed' ? 'RECEIPT_NOT_APPLIED' : 'REQUEST_FAILED'),
    error instanceof Error ? error.message : String(error), original?.status,
    keepOperation || operation.status === 'confirmed' || !isRejectedCommandStatus(original?.status, original?.code) ? operation : undefined);
  failure.cause = error;
  return failure;
}
export function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('INVALID_RESPONSE', 'Expected an object');
  return value as Record<string, unknown>;
}
export function stringValue(value: unknown): string {
  if (typeof value !== 'string' || !value.length) return fail('INVALID_RESPONSE', 'Expected a non-empty string');
  return value;
}
export function numberValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fail('INVALID_RESPONSE', 'Expected a finite number');
  return value;
}
/** Also rejects non-JSON inputs before persistence instead of silently changing intent. */
export function jsonValue(value: unknown, path = '$'): Json {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item, index) => jsonValue(item, `${path}[${index}]`));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item, `${path}.${key}`)]));
  }
  return fail('INVALID_JSON', `Only finite JSON values are accepted at ${path}`);
}
export function recordKey(value: unknown): RecordKey {
  const x = objectValue(value);
  return { collection: stringValue(x.collection), id: stringValue(x.id) };
}
export function versionRef(value: unknown): VersionRef {
  const x = objectValue(value), version = numberValue(x.version);
  if (!Number.isSafeInteger(version) || version < 1) return fail('INVALID_RESPONSE', 'Invalid record version');
  return { key: recordKey(x.key), version };
}
function decodeReceipt<R>(value: unknown, operationId: string, parse: Decoder<R>): Receipt<R> {
  const x = objectValue(value), operation = objectValue(x.operation);
  if (operation.id !== operationId || !Array.isArray(x.changed) || !Object.prototype.hasOwnProperty.call(x, 'result')) {
    return fail('INVALID_RESPONSE', 'Expected a receipt for the original operation');
  }
  return {
    operation: { id: operationId, action: stringValue(operation.action), target: recordKey(operation.target) },
    committedAtMs: numberValue(x.committedAtMs), changed: x.changed.map(versionRef), result: parse(x.result),
  };
}
function configuredUrl(value: string): string {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error();
    return url.href.replace(/\/+$/, '');
  } catch {
    return fail('CONFIGURATION_REQUIRED', 'A trusted function URL is required before online operations');
  }
}
function hasControl(value: string, includeSpace = false): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= (includeSpace ? 32 : 31) || code === 127;
  });
}
function safePath(path: string): string {
  // Both `rooms/get` and `/api/rooms/get` stay inside this function's /api.
  // Preserve the caller's spelling for the durable command recovery route.
  try {
    const pathname = path.split('?')[0];
    const route = pathname.startsWith('/api/') ? pathname.slice('/api/'.length) : pathname;
    if (!route || (pathname.startsWith('/') && !pathname.startsWith('/api/')) || path.includes('#') || /[:\\]/.test(pathname) || hasControl(pathname, true)) throw Error();
    for (const segment of route.split('/')) {
      const decoded = decodeURIComponent(segment);
      if (!decoded || decoded === '.' || decoded === '..' || /[/\\?#]/.test(decoded) || hasControl(decoded, true)) throw Error();
    }
    return path;
  } catch {
    return fail('INVALID_ROUTE', 'Use a relative route or /api/ route under the configured function');
  }
}
function textId(value: string): string {
  if (typeof value !== 'string' || !value.length || value.length > 128 || hasControl(value)) return fail('INVALID_OPERATION', 'A valid operation id is required');
  return value;
}
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function createDockClient(options: DockClientOptions) {
  const functionUrl = configuredUrl(options.functionUrl), projectId = options.projectId;
  if (!projectId?.trim()) fail('CONFIGURATION_REQUIRED', 'A project id is required');
  const { storage } = options, fetcher = options.fetch ?? globalThis.fetch;
  const region = options.region?.trim();
  const execution = options.execution ? Object.freeze({ ...options.execution }) : undefined;
  if (execution && (execution.kind !== 'preview' || !execution.contextId || !execution.version)) fail('CONFIGURATION_REQUIRED', 'Preview scope is incomplete');
  const executionKey = (value?: DockExecution) => value ? JSON.stringify([value.kind, value.version, value.contextId]) : '';
  const scopePrefix = `dock.commands.v1:${encodeURIComponent(projectId)}:${encodeURIComponent(functionUrl)}:${execution ? `preview:${encodeURIComponent(executionKey(execution))}:` : ''}`;
  const actorPrefix = (actorUid: string) => `${scopePrefix}${encodeURIComponent(actorUid)}:`;
  const key = (saved: Pick<SavedCommand, 'actorUid' | 'operationId'>) => `${actorPrefix(saved.actorUid)}${encodeURIComponent(saved.operationId)}`;
  async function auth() {
    const value = await options.getAuth();
    if (executionKey(value?.preview) !== executionKey(execution) || !!execution !== !!value?.token?.startsWith('dp1.')) {
      return fail('SCOPE_CHANGED', 'Credential does not belong to this execution context');
    }
    // Numeric IDs are accepted only when lossless. The App should pass decimal UID strings.
    const uid = typeof value?.userId === 'number' && !Number.isSafeInteger(value.userId) ? '' : String(value?.userId ?? '');
    if (!/^[1-9][0-9]{0,19}$/.test(uid) || BigInt(uid) > 18446744073709551615n || typeof value?.token !== 'string' || !value.token || /\s/.test(value.token)) {
      return fail('AUTH_REQUIRED', 'A current App identity and token are required');
    }
    return { actorUid: uid, token: value.token };
  }
  function read(storageKey: string): SavedCommand | undefined {
    const raw = storage.getItem(storageKey);
    if (!raw) return undefined;
    try {
      const x = objectValue(JSON.parse(raw));
      const saved: SavedCommand = {
        projectId: stringValue(x.projectId), functionUrl: stringValue(x.functionUrl), actorUid: stringValue(x.actorUid),
        operationId: textId(stringValue(x.operationId)), path: safePath(stringValue(x.path)), input: jsonValue(x.input),
        status: x.status === 'confirmed' ? 'confirmed' : 'pending',
        ...(x.execution ? { execution: x.execution as DockExecution } : {}),
        ...(x.status === 'confirmed' ? { receipt: decodeReceipt(x.receipt, String(x.operationId), jsonValue) } : {}),
      };
      if (saved.projectId !== projectId || saved.functionUrl !== functionUrl || executionKey(saved.execution) !== executionKey(execution) || key(saved) !== storageKey) throw Error();
      return saved;
    } catch {
      return fail('INVALID_SAVED_COMMAND', 'Stored recovery data is invalid; it has not been replayed');
    }
  }
  function save(saved: SavedCommand) { storage.setItem(key(saved), JSON.stringify(saved)); }
  // Preview only: the Host marks replies after too many notification sends.
  // Report the same text at most once per 10 seconds; never fail the request.
  let lastWarning = '', lastWarningAt = 0;
  function notificationWarning(response: Response) {
    const value = typeof response.headers?.get === 'function' ? response.headers.get(NOTIFICATION_WARNING_HEADER) : null;
    if (!value) return;
    const warning = value.slice(0, 256), now = Date.now();
    if (warning === lastWarning && now - lastWarningAt < 10000) return;
    lastWarning = warning; lastWarningAt = now;
    console.warn(`Dock notification warning: ${warning}`);
    try { options.onNotificationWarning?.(warning); } catch { /* Host UI only. */ }
  }
  function sameActor(saved: Pick<SavedCommand, 'projectId' | 'functionUrl' | 'execution' | 'actorUid'>, actorUid: string) {
    if (saved.projectId !== projectId || saved.functionUrl !== functionUrl || executionKey(saved.execution) !== executionKey(execution)) fail('SCOPE_CHANGED', 'Restore this command in its original project, version and preview round');
    if (saved.actorUid !== actorUid) fail('ACTOR_CHANGED', 'Switch back to the account that started this command');
  }
  async function request(path: string, identity: Awaited<ReturnType<typeof auth>>, saved?: SavedCommand): Promise<unknown> {
    const route = safePath(path).replace(/^\/api\//, '');
    const response = await fetcher(`${functionUrl}/api/${route}`, {
      method: saved ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: {
        Authorization: `Bearer ${identity.token}`,
        ...(region ? { 'x-region': region } : {}),
        ...(options.sandbox ? { 'x-loopit-mode': 'sandbox' } : {}),
        ...(saved ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(saved ? { body: JSON.stringify({ operationId: saved.operationId, input: saved.input }) } : {}),
    });
    notificationWarning(response);
    // The Edge gateway may return non-JSON for 401. Notify the host before
    // decoding so an external visitor still sees the official Open Loopit UI.
    // A private-room 403 is a business permission result, not an App-login gate.
    if (!execution && response.status === 401) {
      try { options.onAuthRequired?.(); } catch { /* preserve the HTTP error */ }
    }
    let value: unknown;
    try { value = await response.json(); } catch { fail('INVALID_RESPONSE', 'The function did not return JSON; keep the original command'); }
    if (!response.ok) {
      const envelope = objectValue(value), error = objectValue(envelope.error);
      const code = stringValue(error.code), message = typeof error.message === 'string' ? error.message : code;
      // Authentication, conflicts, throttling and ambiguous delivery remain recoverable.
      if (saved && isRejectedCommandStatus(response.status, code)) storage.removeItem(key(saved));
      throw new DockClientError(code, message, response.status);
    }
    return value;
  }
  async function send<R>(saved: SavedCommand, route: Query<R>, identity: Awaited<ReturnType<typeof auth>>): Promise<Receipt<R>> {
    sameActor(saved, identity.actorUid);
    if (safePath(route.path) !== saved.path) fail('OPERATION_CONFLICT', 'Recovery must use the original route');
    let status = saved.status;
    try {
      if (status === 'confirmed') return decodeReceipt(saved.receipt, saved.operationId, route.parse);
      const raw = await request(saved.path, identity, saved);
      // Confirm the wire receipt before business decoding or delivery can fail.
      const receipt = decodeReceipt(raw, saved.operationId, jsonValue);
      status = 'confirmed';
      save({ ...saved, status, receipt });
      sameActor(saved, (await auth()).actorUid);
      return { ...receipt, result: route.parse(receipt.result) };
    } catch (error) { throw operationError(error, { operationId: saved.operationId, status }); }
  }
  function commerceBinding() {
    if (options.commerce?.schema_version !== 2 || !/^[a-f0-9]{64}$/.test(options.commerce.manifest_hash)) {
      return fail('COMMERCE_BINDING_REQUIRED', 'The host must bind this product configuration before purchases');
    }
    return options.commerce;
  }
  async function purchaseRequest(method: 'purchaseProduct' | 'getPurchase', input: Record<string, Json>, identity: Awaited<ReturnType<typeof auth>>): Promise<DockPurchaseResult> {
    let raw: unknown;
    if (execution) {
      if (!options.sandbox) fail('SANDBOX_CONTEXT_REQUIRED', 'Product testing requires the author sandbox entry');
      const response = await fetcher(`${functionUrl}/__dock/preview/purchase${method === 'getPurchase' ? '/receipt' : ''}`, {
        method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
        headers: { Authorization: `Bearer ${identity.token}`, 'content-type': 'application/json', 'x-loopit-mode': 'sandbox', ...(region ? { 'x-region': region } : {}) },
        body: JSON.stringify(input),
      });
      notificationWarning(response);
      try { raw = await response.json(); } catch { return fail('INVALID_RESPONSE', 'Purchase result is unknown; keep the original request'); }
      if (!response.ok) {
        const error = objectValue(objectValue(raw).error);
        throw new DockClientError(stringValue(error.code), typeof error.message === 'string' ? error.message : 'Purchase failed', response.status);
      }
    } else {
      if (options.sandbox) return fail('SANDBOX_CONTEXT_REQUIRED', 'Product testing requires a bound author sandbox');
      if (method !== 'purchaseProduct') return fail('COMMERCE_LOOKUP_UNAVAILABLE', 'The App owns formal order lookup; refresh authoritative game assets');
      const runtime = (globalThis as typeof globalThis & { __LoopitRuntime__?: { exports?: {
        requestDockPurchase?: (input: { productId: string; productVersion: string }) => Promise<unknown>;
      } } }).__LoopitRuntime__;
      const purchase = runtime?.exports?.requestDockPurchase;
      if (!purchase) return fail('COMMERCE_UNAVAILABLE', 'This App has not connected purchases');
      raw = await purchase({ productId: String(input.product_id), productVersion: String(input.product_version) });
    }
    const value = objectValue(raw);
    const valid = execution
      ? value.request_id === input.request_id && ['delivered', 'pending', 'cancelled', 'failed'].includes(String(value.status)) &&
        (value.code === undefined || (typeof value.code === 'string' && !!value.code))
      : ['delivered', 'pending', 'closed', 'rejected', 'refunded', 'needs_repair'].includes(String(value.status)) &&
        (value.requestId === undefined || (typeof value.requestId === 'string' && !!value.requestId));
    if (!valid) fail('INVALID_RESPONSE', 'Invalid purchase result');
    sameActor({ projectId, functionUrl, execution, actorUid: identity.actorUid }, (await auth()).actorUid);
    return value as DockPurchaseResult;
  }
  async function sendPurchase(saved: SavedCommand, identity: Awaited<ReturnType<typeof auth>>) {
    sameActor(saved, identity.actorUid);
    if (saved.path !== PURCHASE_PATH) fail('OPERATION_CONFLICT', 'Purchase recovery requires the original request');
    // A purchase retry may refer to an earlier commit. A rejected response does
    // not erase its saved intent or establish that the original never applied.
    try {
      const result = await purchaseRequest('purchaseProduct', objectValue(saved.input) as Record<string, Json>, identity);
      if (result.status !== 'pending') storage.removeItem(key(saved));
      return result;
    } catch (error) { throw operationError(error, { operationId: saved.operationId, status: 'pending' }, true); }
  }
  const client = {
    /** Same business call in App and author sandbox. Never pass price, reward or environment. */
    async purchaseProduct(input: DockPurchaseInput, purchaseOptions: { assertRecoverable?: (saved: SavedCommand) => void } = {}): Promise<DockPurchaseResult> {
      const binding = commerceBinding(), requestId = purchaseId(input.request_id);
      const { product_id, product_version } = input;
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(product_id) || !Number.isInteger(product_version) || product_version < 1 || product_version > 2147483647) fail('INVALID_INPUT', 'Invalid product reference');
      // Keep the clicked offer fixed while login or confirmation is awaiting.
      const snapshot = jsonValue({ request_id: requestId, product_id, product_version, manifest_hash: binding.manifest_hash });
      const identity = await auth();
      const saved: SavedCommand = { projectId, functionUrl, ...(execution ? { execution } : {}), actorUid: identity.actorUid,
        operationId: requestId, path: PURCHASE_PATH, input: snapshot, status: 'pending' };
      purchaseOptions.assertRecoverable?.(saved);
      // App owns formal orders. Persisting this call would let generic recovery
      // reopen confirmation without another explicit purchase action.
      if (!execution) return purchaseRequest('purchaseProduct', snapshot as Record<string, Json>, identity);
      if (!options.sandbox) fail('SANDBOX_CONTEXT_REQUIRED', 'Product testing requires the author sandbox entry');
      const originalPurchase = () => {
        const original = read(key(saved));
        if (original && (original.path !== PURCHASE_PATH || canonical(original.input) !== canonical(snapshot))) fail('OPERATION_CONFLICT', 'Recover the original purchase before starting a changed request');
        return original;
      };
      let original = originalPurchase();
      let currentIdentity = identity;
      if (!original) {
        const runtime = (globalThis as typeof globalThis & { __LoopitRuntime__?: { exports?: {
          confirmDockSandboxPurchase?: (input: { requestId: string; productId: string; productVersion: string }) => Promise<unknown>;
        } } }).__LoopitRuntime__;
        const confirm = runtime?.exports?.confirmDockSandboxPurchase;
        let decision: Record<string, unknown>;
        try {
          if (!confirm) return fail('COMMERCE_UNAVAILABLE', 'This host has not connected simulated purchase confirmation');
          decision = objectValue(await confirm({ requestId, productId: product_id, productVersion: String(product_version) }));
          if (decision.status !== 'confirmed' && decision.status !== 'cancelled' && decision.status !== 'not_required') fail('INVALID_RESPONSE', 'Invalid simulated purchase confirmation');
        } catch (error) {
          // Another connection may have submitted this intent while the host
          // was awaiting confirmation. Preserve that purchase for recovery.
          original = originalPurchase();
          if (original) throw operationError(error, { operationId: requestId, status: 'pending' }, true);
          const failure = new DockClientError('PURCHASE_NOT_SUBMITTED', error instanceof Error ? error.message : String(error));
          failure.cause = error;
          throw failure;
        }
        // The author may switch accounts, leave the game or restart the preview
        // while the host dialog is open. Recheck before persisting any intent.
        currentIdentity = await auth();
        sameActor(saved, currentIdentity.actorUid);
        purchaseOptions.assertRecoverable?.(saved);
        original = originalPurchase();
        // Another connection may have submitted this same intent while the
        // dialog was open. Closing this dialog cannot cancel that purchase.
        if (decision.status === 'cancelled') return { request_id: requestId, status: original ? 'pending' : 'cancelled' };
        if (!original) save(saved);
      }
      return sendPurchase(original ?? saved, currentIdentity);
    },
    async getPurchase(input: { request_id: string }): Promise<DockPurchaseResult> {
      commerceBinding();
      const identity = await auth(), requestId = purchaseId(input.request_id);
      const result = await purchaseRequest('getPurchase', { request_id: requestId }, identity);
      const original = read(key({ actorUid: identity.actorUid, operationId: requestId }));
      if (result.status !== 'pending' && original?.path === PURCHASE_PATH) storage.removeItem(key(original));
      return result;
    },
    /** Use this UID for UI comparisons; server /me remains authoritative. Never persist token. */
    async currentActor(): Promise<string> { return (await auth()).actorUid; },
    async query<T>(route: Query<T>): Promise<T> {
      safePath(route.path);
      const identity = await auth();
      const value = await request(route.path, identity);
      if ((await auth()).actorUid !== identity.actorUid) fail('ACTOR_CHANGED', 'The response belongs to the previous player');
      return route.parse(value);
    },
    async command<I, R>(route: Command<I, R>, input: NoInfer<I>, commandOptions: { operationId?: string; assertRecoverable?: (saved: SavedCommand) => void } = {}): Promise<Receipt<R>> {
      const path = safePath(route.path);
      if (path === PURCHASE_PATH) fail('INVALID_ROUTE', 'Use purchaseProduct for platform products');
      const snapshot = jsonValue(input), identity = await auth();
      const operationId = textId(commandOptions.operationId ?? crypto.randomUUID());
      const saved: SavedCommand = { projectId, functionUrl, ...(execution ? { execution } : {}), actorUid: identity.actorUid, operationId, path, input: snapshot, status: 'pending' };
      // A session must know how to consume the receipt before this write can
      // reach the server. Otherwise a successful commit strands the journal.
      commandOptions.assertRecoverable?.(saved);
      const existing = read(key(saved));
      if (existing && (existing.path !== path || canonical(existing.input) !== canonical(snapshot))) fail('OPERATION_CONFLICT', 'Reuse the original operation id only with its original input and route');
      if (!existing) save(saved); // A storage failure must stop dispatch.
      return send(existing ?? saved, route, identity);
    },
    /** Includes confirmed receipts until the UI durably consumes them. Does not send requests. */
    async pending(): Promise<SavedCommand[]> {
      const { actorUid } = await auth(), prefix = actorPrefix(actorUid), result: SavedCommand[] = [];
      for (let i = 0; i < storage.length; i++) {
        const storageKey = storage.key(i);
        if (storageKey?.startsWith(prefix)) { const saved = read(storageKey); if (saved) result.push(saved); }
      }
      return result;
    },
    async retry<R>(saved: SavedCommand, route: Query<R>): Promise<Receipt<R>> {
      const identity = await auth();
      sameActor(saved, identity.actorUid);
      const original = read(key(saved));
      if (!original) return fail('COMMAND_NOT_FOUND', 'No saved command exists for this operation');
      return send(original, route, identity);
    },
    /** Call only after saving the resulting resource/run ID in actor-scoped UI state. */
    async acknowledge(saved: SavedCommand): Promise<void> {
      sameActor(saved, (await auth()).actorUid);
      const original = read(key(saved));
      if (original && original.status !== 'confirmed') fail('COMMAND_UNCONFIRMED', 'Resolve the original command before acknowledging it');
      storage.removeItem(key(saved));
    },
    /** Explicit user resolution of a conflict. Unknown outcomes should be reconciled first. */
    async discard(saved: SavedCommand): Promise<void> {
      sameActor(saved, (await auth()).actorUid);
      storage.removeItem(key(saved));
    },
  };
  return Object.assign(client, {
    /** Recover before loading current state. Every write route must register a
     * decoder and durably consume its result (e.g. new room ID) before ack.
     * Errors retain the command and propagate for a visible Retry action.
     */
    async recover<R>(resolve: (saved: SavedCommand) => {
      route: Query<R>;
      consume(receipt: Receipt<R>, saved: SavedCommand): void | Promise<void>;
    } | undefined): Promise<void> {
      for (const saved of await client.pending()) {
        if (saved.path === PURCHASE_PATH) {
          // Retire legacy formal H5 journals without replaying payment. The
          // App retains the order; the session next reloads authoritative assets.
          if (!execution) { storage.removeItem(key(saved)); continue; }
          const result = await sendPurchase(saved, await auth());
          if (result.status === 'pending') fail('PURCHASE_PENDING', 'The original purchase is still pending; retry before playing');
          continue;
        }
        const handler = resolve(saved);
        if (!handler) return fail('RECOVERY_ROUTE_REQUIRED', `RECOVERY_ROUTE_REQUIRED: ${saved.path}`);
        const receipt = await client.retry(saved, handler.route);
        try {
          await handler.consume(receipt, saved);
          await client.acknowledge(saved);
        } catch (error) { throw operationError(error, { operationId: saved.operationId, status: 'confirmed' }); }
      }
    },
  });
}
export type DockClient = ReturnType<typeof createDockClient>;
