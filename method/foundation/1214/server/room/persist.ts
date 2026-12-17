/**
 * Room-side cloud save throttler (`createSaver`), Dock adapter (`createDockSaveAdapter`),
 * and process-level single-flight read cache (`createReadCache`).
 * Zero external dependencies; injectable clock for deterministic unit tests.
 *
 * Write-rate discipline (no periodic full-save timers, never write per frame / per pickup):
 *   markDirty()  Continuous progress: marks dirty only; carried by next commit() or flush().
 *   commit()     Milestone save: writes immediately outside 60s cooldown, coalesces calls inside cooldown,
 *                and retries transient errors with 5s / 15s / 30s backoff (max 3 retries).
 *   flush()      Leave/dispose flush: freezes snapshot synchronously before room state is removed; skips
 *                if clean; caches its promise for concurrent callers; retries transient errors with 5s/15s/30s backoff.
 *
 * Stale-room protection:
 *   Each load receives a monotonic server-side `epoch` lease; every write carries monotonic `(epoch, seq)`.
 *   If the backend returns `{ stale: true }`, this session has been superseded and permanently stops writing.
 */

export const COMMIT_COOLDOWN_MS = 60_000;
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000];

export type SaveReason = 'commit' | 'flush';
export type SaveLoadStatus = 'idle' | 'loading' | 'loaded' | 'failed';
export interface SaveMeta { epoch: number; seq: number; reason: SaveReason }
export interface SaveVersion { epoch: number; seq: number }

export interface SaverClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SaverOptions<T> {
  /** Load existing save (`data: null` when none exists) plus the Dock-minted monotonic session lease `epoch`. */
  load(): Promise<{ data: T | null | undefined; epoch: number }>;
  /**
   * Persist one snapshot tagged with monotonic `(epoch, seq)`. Returning `{ stale: true }` means a newer
   * session holds the lease: the saver permanently stops writing without retrying.
   */
  save(snapshot: T, meta: SaveMeta): Promise<{ stale?: boolean } | void>;
  /** Synchronously capture an isolated plain-data copy of this player's current progress. */
  snapshot(): T;
  /** Synchronously apply loaded save to room state (must not return a Promise). `keep = true` means progress occurred while loading (fill gaps only). */
  restore(saved: T | null, keep: boolean): void;
  /** Optional merge used if player leaves before `load()` finishes; omitted protects cloud save over partial fresh state. */
  merge?(saved: T, fresh: T): T;
  /** Optional readiness predicate (e.g. avatar spawned). Stashes loaded save until `settle()` when false. */
  ready?(): boolean;
  clock?: SaverClock;
  onError?(error: unknown, phase: 'load' | 'save'): void;
}

export interface Saver {
  load(): Promise<boolean>;
  settle(): void;
  markDirty(): void;
  commit(): void;
  /** Returns true when persisted or already clean; false when retries exhausted, aborted to protect cloud data, or superseded. */
  flush(): Promise<boolean>;
  isDirty(): boolean;
  isLoaded(): boolean;
  /** Optional on hand-written mocks; always implemented on `createSaver()` instances. */
  loadStatus?(): SaveLoadStatus;
  isSuperseded(): boolean;
}

export interface ManagedSaver extends Saver {
  /** Settled cloud-load lifecycle for conservative novice/returning gating (`'loaded'` only after `restore()` succeeds). */
  loadStatus(): SaveLoadStatus;
}

/**
 * General monotonic `(epoch, seq)` comparator for ordering two save snapshots.
 * For backend write authorization, use `isAuthorizedSaveWrite` (which also rejects unminted higher epochs).
 */
export function isNewerSaveVersion(next: SaveVersion, held: SaveVersion): boolean {
  return next.epoch > held.epoch
    || (next.epoch === held.epoch && (next.seq > held.seq || next.epoch === 0));
}

/**
 * Authoritative lease write check matching `backend/versionedSaveHandler.ts`:
 * - Active lease (`held.epoch > 0`): caller MUST hold the exact minted `held.epoch` with `next.seq > held.seq`.
 * - Unleased / legacy record (`!held` or `held.epoch === 0`): only `next.epoch === 0` is allowed until `/save/load` mints a lease.
 */
export function isAuthorizedSaveWrite(next: SaveVersion, held: SaveVersion | null | undefined): boolean {
  const heldEpoch = held ? held.epoch : 0;
  if (heldEpoch > 0) {
    return next.epoch === heldEpoch && next.seq > held!.seq;
  }
  return next.epoch === 0;
}

/**
 * Mints a strictly increasing server lease epoch even when two sessions load within the exact same millisecond.
 */
export function mintNextLeaseEpoch(heldEpoch: number | undefined, nowMs: number): number {
  const prev = typeof heldEpoch === 'number' && Number.isSafeInteger(heldEpoch) && heldEpoch > 0 ? heldEpoch : 0;
  const clockMs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : 1;
  return Math.max(clockMs, prev + 1);
}

/** Minimal Dock command client surface satisfied directly by `server/room/dock.ts` (`DockServer`). */
export interface DockSaveClient {
  command(path: string, input: unknown, options: { operationId: string; uid?: string }): Promise<unknown>;
}

export interface DockSavePayload<T> {
  score: number;
  name?: string;
  data: T;
}

export interface DockSaveAdapterOptions<T> {
  /** Authenticated player UID forwarded to `DockServer.command(..., { operationId, uid })`. */
  uid?: string;
  /** Stable per-player scope key (e.g. `${roomId}:${uid}`) used in deterministic operationIds. */
  scopeId: string;
  /** Convert snapshot `T` to Dock `/api/base/save` input fields (`score`, optional `name`, `data`). */
  encode: (snapshot: T) => DockSavePayload<Record<string, unknown>>;
  /** Decode loaded Dock `save` record back into room snapshot `T` (or `null` when absent). */
  decode: (save: { score: number; name: string; data: Record<string, unknown> } | null) => T | null;
  loadPath?: string;
  savePath?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function unwrapDockReceipt(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  if (obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)) {
    return obj.result as Record<string, unknown>;
  }
  return obj;
}

let leaseNonceSeq = 0;
function mintLeaseOperationId(safeScope: string): string {
  const randomId = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '')
    : `${Date.now().toString(36)}_${(++leaseNonceSeq).toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  // Keep well within Dock's 128-char textId limit (`lease:` + <=64 + `:` + 32 = <=103 chars).
  return `lease:${safeScope}:${randomId}`;
}

/**
 * Bridges `server/room/dock.ts` (`ctx.dock.command(path, input, { operationId, uid })`) and
 * `versionedSaveHandler.ts` with `createSaver(...)`:
 * - Passes `operationId` and `uid` in the 3rd options argument expected by `DockServer.command`.
 * - Mints one unique `leaseOpId` per adapter instance so re-joining the same room claims a fresh lease
 *   and reads the latest save, while retrying `load()` within the same session replays the same receipt.
 * - Unwraps Dock `Receipt` `{ result: { save, epoch } }` / `{ result: { stale } }` envelopes cleanly.
 * - Derives deterministic `operationId = save:<scope>:<epoch>:<seq>` so `flush()` retries on dropped
 *   responses replay Dock's idempotent atomic receipt instead of being falsely rejected as stale.
 */
export function createDockSaveAdapter<T>(
  dock: DockSaveClient,
  options: DockSaveAdapterOptions<T>,
): Pick<SaverOptions<T>, 'load' | 'save'> {
  const loadPath = options.loadPath ?? '/api/base/save/load';
  const savePath = options.savePath ?? '/api/base/save';
  const safeScope = options.scopeId.replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 64) || 'room';
  const leaseOpId = mintLeaseOperationId(safeScope);
  const uidOpt = options.uid !== undefined ? { uid: options.uid } : {};

  return {
    async load() {
      const raw = await dock.command(loadPath, {}, { operationId: leaseOpId, ...uidOpt });
      if (!isPlainRecord(raw)) {
        throw new Error('Malformed Dock save load receipt: expected object');
      }
      const receipt = Object.prototype.hasOwnProperty.call(raw, 'result') ? raw.result : raw;
      if (!isPlainRecord(receipt) || !Object.prototype.hasOwnProperty.call(receipt, 'save')) {
        throw new Error('Malformed Dock save load receipt: missing save field');
      }
      const rawSave = receipt.save;
      if (rawSave !== null && !isPlainRecord(rawSave)) {
        throw new Error('Malformed Dock save load receipt: invalid save record');
      }
      const epoch = typeof receipt.epoch === 'number' && Number.isSafeInteger(receipt.epoch) && receipt.epoch >= 0
        ? receipt.epoch
        : 0;
      const saveObj = rawSave as { score: number; name: string; data: Record<string, unknown> } | null;
      const decoded = options.decode(saveObj);
      if (saveObj !== null && (decoded === null || decoded === undefined)) {
        throw new Error('Dock save decode returned empty snapshot for non-null save record');
      }
      return { data: decoded, epoch };
    },
    async save(snapshot, meta) {
      const encoded = options.encode(snapshot);
      // Deterministic per-(epoch, seq) idempotency key: retrying the same flush replays Dock's committed receipt.
      const opId = `save:${safeScope}:${meta.epoch}:${meta.seq}`;
      const raw = await dock.command(
        savePath,
        {
          score: encoded.score,
          name: encoded.name ?? '',
          data: encoded.data,
          epoch: meta.epoch,
          seq: meta.seq,
        },
        { operationId: opId, ...uidOpt },
      );
      const receipt = unwrapDockReceipt(raw);
      return { stale: receipt.stale === true };
    },
  };
}

const systemClock: SaverClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
const isStale = (outcome: unknown) => (outcome as { stale?: unknown } | null | undefined)?.stale === true;
class SyncRestoreContractError extends Error {}

export function createSaver<T>(options: SaverOptions<T>): ManagedSaver {
  const clock = options.clock ?? systemClock;
  const sleep = (ms: number) => new Promise<void>(resolve => { clock.setTimeout(resolve, ms); });
  const report = (error: unknown, phase: 'load' | 'save') => {
    try { options.onError?.(error, phase); } catch { /* error reporting must never fail saves */ }
  };

  let dirty = false;
  let closed = false;
  let epoch = 0;
  let seq = 0;
  let superseded = false;
  let saved: T | null | undefined;
  let restored = false;
  let restoreFailed = false;
  let loadFailed = false;
  let loading: Promise<boolean> | undefined;
  let flushing: Promise<boolean> | undefined;
  let lastWriteAt = Number.NEGATIVE_INFINITY;
  let writing: Promise<void> | undefined;
  let commitTimer: unknown;
  let retryTimer: unknown;
  let loadRetryTimer: unknown;
  let cancelLoadSleep: (() => void) | undefined;
  let retryAttempt = 0;
  let commitWanted = false;
  let stash: { value: T | null } | undefined;

  const ready = () => options.ready?.() !== false;
  // Writes are allowed only after `restore()` succeeded (no pending stash) and the room is ready.
  const canWrite = () => restored && stash === undefined && ready();

  const invokeRestore = (value: T | null, keep: boolean) => {
    const out: unknown = options.restore(value, keep);
    if (out && (typeof out === 'object' || typeof out === 'function') && typeof (out as { then?: unknown }).then === 'function') {
      // Absorb rejection from an accidental async restore while refusing to mark room state restored.
      void Promise.resolve(out).catch(() => {});
      throw new SyncRestoreContractError('createSaver restore() must be synchronous and must not return a Promise');
    }
  };

  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const clearLoadSleep = () => {
    if (loadRetryTimer !== undefined) {
      clock.clearTimeout(loadRetryTimer);
      loadRetryTimer = undefined;
    }
    const wake = cancelLoadSleep;
    cancelLoadSleep = undefined;
    wake?.();
  };

  const sleepLoad = (ms: number) => new Promise<void>(resolve => {
    cancelLoadSleep = resolve;
    loadRetryTimer = clock.setTimeout(() => {
      loadRetryTimer = undefined;
      cancelLoadSleep = undefined;
      resolve();
    }, ms);
  });

  const supersede = () => {
    superseded = true;
    dirty = false;
    commitWanted = false;
    clock.clearTimeout(commitTimer);
    commitTimer = undefined;
    clearRetry();
    report(new Error('superseded by a newer session'), 'save');
  };

  function write(): Promise<void> {
    if (writing) return writing;
    if (!dirty || closed || superseded || !canWrite()) return Promise.resolve();
    clearRetry();
    commitWanted = false;
    const snapshot = options.snapshot();
    dirty = false;
    lastWriteAt = clock.now();
    const meta: SaveMeta = { epoch, seq: ++seq, reason: 'commit' };
    let writeSucceeded = false;
    const task = Promise.resolve().then(() => options.save(snapshot, meta)).then(
      outcome => {
        writeSucceeded = true;
        retryAttempt = 0;
        if (isStale(outcome)) supersede();
      },
      (error: unknown) => {
        dirty = true;
        report(error, 'save');
        if (!closed && retryAttempt < RETRY_DELAYS_MS.length) {
          const delay = RETRY_DELAYS_MS[retryAttempt++];
          retryTimer = clock.setTimeout(() => {
            retryTimer = undefined;
            if (!closed && !superseded && dirty) {
              if (canWrite()) void write();
              else commitWanted = true;
            }
          }, delay);
        }
      },
    );
    writing = task;
    void task.then(() => {
      if (writing === task) writing = undefined;
      // Only re-enter cooldown-gated commit after a confirmed write success (never after retry exhaustion or failure).
      if (writeSucceeded && !closed && !superseded && retryTimer === undefined && commitWanted && commitTimer === undefined) {
        runCommit();
      }
    });
    return task;
  }

  function runCommit() {
    commitTimer = undefined;
    if (closed || superseded || !commitWanted) return;
    if (!canWrite() || retryTimer !== undefined || writing) return;
    const wait = lastWriteAt + COMMIT_COOLDOWN_MS - clock.now();
    if (wait > 0) {
      commitTimer = clock.setTimeout(runCommit, wait);
      return;
    }
    commitWanted = false;
    void write();
  }

  async function loadOnce(): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await options.load();
        const value = result.data ?? null;
        epoch = result.epoch;
        saved = value;
        if (closed) return true;
        if (ready()) {
          invokeRestore(value, dirty);
          restored = true;
          restoreFailed = false;
        } else {
          stash = { value };
          restoreFailed = false;
        }
        if (canWrite() && commitWanted && commitTimer === undefined && retryTimer === undefined && !writing) {
          runCommit();
        }
        return true;
      } catch (error) {
        if (saved !== undefined && !restored) restoreFailed = true;
        report(error, 'load');
        if (error instanceof SyncRestoreContractError || closed || attempt >= RETRY_DELAYS_MS.length) { loadFailed = true; return false; }
        await sleepLoad(RETRY_DELAYS_MS[attempt]);
        if (closed) { loadFailed = true; return false; }
      }
    }
  }

  async function doFlush(): Promise<boolean> {
    closed = true;
    clock.clearTimeout(commitTimer);
    commitTimer = undefined;
    clearRetry();
    clearLoadSleep();
    const pending = writing;
    const frozen = (dirty || pending) && !superseded && ready() ? options.snapshot() : undefined;
    const wasDirty = dirty;
    dirty = false;
    stash = undefined;
    if (pending) await pending;
    if (superseded) return false;
    if (!(wasDirty || dirty)) return true;
    dirty = true;
    if (frozen === undefined) return false;
    let final: T = frozen;
    if (!restored) {
      if (loading && !loadFailed) await loading;
      if (!restored) {
        if (saved === undefined) return false;
        if (saved !== null) {
          if (!options.merge) return false;
          final = options.merge(saved as T, frozen);
        } else if (restoreFailed) {
          return false;
        }
      }
    }
    const meta: SaveMeta = { epoch, seq: ++seq, reason: 'flush' };
    for (let attempt = 0; ; attempt++) {
      try {
        const outcome = await options.save(final, meta);
        dirty = false;
        if (!isStale(outcome)) return true;
        supersede();
        return false;
      } catch (error) {
        report(error, 'save');
        if (attempt >= RETRY_DELAYS_MS.length) return false;
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  return {
    load: () => (loading ??= loadOnce()),
    settle() {
      if (closed || !ready()) return;
      if (stash) {
        const { value } = stash;
        try {
          invokeRestore(value, dirty);
        } catch (error) {
          restoreFailed = true;
          throw error;
        }
        stash = undefined;
        restored = true;
        restoreFailed = false;
      }
      if (canWrite() && commitWanted && commitTimer === undefined && retryTimer === undefined && !writing) {
        runCommit();
      }
    },
    markDirty() { if (!closed && !superseded) dirty = true; },
    commit() {
      if (closed || superseded) return;
      dirty = true;
      if (retryTimer !== undefined) return;
      commitWanted = true;
      if (canWrite() && !writing && commitTimer === undefined) runCommit();
    },
    flush() {
      return (flushing ??= doFlush());
    },
    isDirty: () => dirty,
    isLoaded: () => restored,
    loadStatus(): SaveLoadStatus {
      if (restored) return 'loaded';
      if (loadFailed || closed || (restoreFailed && stash !== undefined)) return 'failed';
      return loading !== undefined ? 'loading' : 'idle';
    },
    isSuperseded: () => superseded,
  };
}

/**
 * Process-level single-flight read cache (e.g., 60s production leaderboard reads).
 * Never share a cache key across production and sandbox storage scopes.
 */
export function createReadCache<T>(ttlMs: number, now: () => number = () => Date.now()) {
  const entries = new Map<string, { until: number; value: Promise<T> }>();
  return {
    get(key: string, read: () => Promise<T>): Promise<T> {
      const at = now();
      for (const [name, entry] of entries) if (entry.until <= at) entries.delete(name);
      const hit = entries.get(key);
      if (hit) return hit.value;
      const entry = { until: Number.POSITIVE_INFINITY, value: Promise.resolve().then(read) };
      entries.set(key, entry);
      entry.value.then(
        () => { entry.until = now() + ttlMs; },
        () => { if (entries.get(key) === entry) entries.delete(key); },
      );
      return entry.value;
    },
  };
}
