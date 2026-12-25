/**
 * Paid content on the Dock side, shared by every game that sells something. Inert until the game's
 * extend.ts calls createCommerce(declaration, { consume }).
 *
 * Two kinds of assets, told apart by `consume`:
 * - permanent (default): owned while its protected balance is above zero. Never spent.
 * - consumable: every delivered unit is spent once under a fixed operation ID and counted in
 *   `granted`, a running total that only grows. The room pays out `granted` minus what the
 *   player's save already claimed, inside the save itself, so a retry, a crash or a reconnect
 *   can neither lose a unit nor pay it twice.
 *
 * Only the player's own session may touch protected balances. The room reads the stored record.
 *
 *   GET  /api/commerce/state    Stored record. For the player also `stale`: balances moved on.
 *   POST /api/commerce/refresh  Player only. Spends delivered units and stores a new snapshot.
 */
import {
  type Codec,
  type Json,
  type PlayerSession,
  fail,
  integer,
  isServerCall,
  json,
  jsonObjectCodec,
  playerUid,
  requireSdk,
  shapeCodec,
  textId,
} from '../../_shared/project_runtime.ts';
import type { Extension } from './extend.ts';

type Counts = Record<string, number>;
type Texts = Record<string, string>;
type PurchaseRecord = {
  /** Grows whenever owned or granted change, so readers can order two snapshots. */
  rev: number;
  owned: Counts;
  granted: Counts;
  /** Decimal balance version behind each owned count: an older read never overwrites a newer one. */
  versions: Texts;
  /** Assets being spent, by the operation that started. Survives a crash between spend and record. */
  open: Texts;
};
type Snapshot = Pick<PurchaseRecord, 'rev' | 'owned' | 'granted'> & { consume: string[] };
type Refreshed = Snapshot & { more: boolean };
type Balance = { count: number; version: string };

const ASSET = /^[a-z][a-z0-9_]{0,63}$/;
/** Units spent per request. A larger delivery continues in the next one. */
const LIMIT = 20;
const EMPTY: PurchaseRecord = { rev: 0, owned: {}, granted: {}, versions: {}, open: {} };

function entries<T>(value: Json | undefined, read: (entry: Json) => T): Record<string, T> {
  const result: Record<string, T> = {};
  for (const [asset, entry] of Object.entries(jsonObjectCodec.parse(value ?? {}))) {
    if (!ASSET.test(asset)) fail('SAVE_INVALID', 'Purchase record could not be read', 503);
    result[asset] = read(entry);
  }
  return result;
}
const count = (value: Json) => integer(value, 0, Number.MAX_SAFE_INTEGER);
const recordCodec: Codec<PurchaseRecord> = shapeCodec(value => ({
  rev: count(value.rev),
  owned: entries(value.owned, count),
  granted: entries(value.granted, count),
  versions: entries(value.versions, entry => textId(entry, 32)),
  open: entries(value.open, entry => textId(entry, 128)),
}));
const refreshedCodec: Codec<Refreshed> = shapeCodec(value => ({
  rev: count(value.rev),
  owned: entries(value.owned, count),
  granted: entries(value.granted, count),
  consume: (value.consume as string[]).map(asset => textId(asset, 64)),
  more: value.more === true,
}));

const same = (a: Record<string, unknown>, b: Record<string, unknown>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
};
const older = (version: string, than: string | undefined) =>
  than !== undefined && /^\d+$/.test(version) && /^\d+$/.test(than) && BigInt(version) < BigInt(than);

async function recordId(project: string, uid: string): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(['commerce', project, uid]));
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

async function readBalances(sdk: PlayerSession, assets: readonly string[]): Promise<Map<string, Balance>> {
  const result = new Map<string, Balance>();
  for (let from = 0; from < assets.length; from += 50) {
    const page = assets.slice(from, from + 50);
    const { balances } = await sdk.gameplay.getBalances(page);
    for (const asset of page) {
      const row = balances.find(entry => entry.asset_id === asset);
      const value = row?.balance ?? 0;
      result.set(asset, { count: Number.isSafeInteger(value) && value > 0 ? value : 0, version: String(row?.version ?? '') });
    }
  }
  return result;
}

/** Settle the player's n-th unit of an asset. The operation ID is fixed by n, so every retry and every
 * concurrent request meets the same operation. undefined: nothing was, or can be, spent under it. */
async function spend(sdk: PlayerSession, asset: string, n: number, available: boolean): Promise<'now' | 'before' | undefined> {
  const id = `commerce.${asset}.${n}`;
  let found = await sdk.gameplay.getReceipt(id);
  if (found.status === 'not_found') {
    if (!available) return undefined;
    found = await sdk.gameplay.prepare(id, { command_key: 'spend_balance', command_version: 1, asset_id: asset, amount: 1 });
  }
  if (found.status !== 'prepared' && found.status !== 'applied') return fail('OPERATION_CONFLICT', 'This purchase belongs to another action', 409);
  const { command } = found;
  if (command.command_key !== 'spend_balance' || command.asset_id !== asset || command.amount !== 1) {
    return fail('OPERATION_CONFLICT', 'This purchase belongs to another action', 409);
  }
  if (found.status === 'applied') return 'before';
  try { await sdk.gameplay.apply(id); } catch (error) {
    // Refunded in between. The prepared operation stays and settles the next purchased unit.
    if ((error as { code?: unknown })?.code === 'INSUFFICIENT_BALANCE') return undefined;
    throw error;
  }
  return 'now';
}

type Declaration = { schema_version?: unknown; assets?: readonly { asset_id: string }[] };
export function createCommerce(declaration: Declaration, options: { consume?: readonly string[] } = {}): Extension {
  const consume = [...new Set(options.consume ?? [])];
  const assets = (declaration.assets ?? []).map(asset => asset.asset_id);
  if (declaration.schema_version !== 2) throw new Error('commerce.json must use schema_version 2');
  for (const asset of consume) if (!assets.includes(asset)) throw new Error(`commerce.json does not declare the consumable ${asset}`);
  const permanent = assets.filter(asset => !consume.includes(asset));

  /** Permanent assets as the balances have them now. Assets no longer declared keep their last count. */
  function ownership(record: PurchaseRecord, balances: Map<string, Balance>) {
    const owned = { ...record.owned }, versions = { ...record.versions };
    for (const asset of permanent) {
      const now = balances.get(asset)!;
      if (older(now.version, versions[asset])) continue;
      if (now.count > 0) owned[asset] = now.count; else delete owned[asset];
      // Never bought: nothing to order yet, so opening the game writes no record.
      if (now.version && (now.count > 0 || versions[asset] !== undefined)) versions[asset] = now.version;
    }
    return { owned, versions };
  }

  return async (request, context) => {
    if (!context.path.startsWith('/api/commerce/')) return undefined;
    const sdk = await requireSdk(context);
    const { scope, state, atomic } = sdk;
    const uid = playerUid(scope);
    const id = await recordId(scope.projectId, uid);
    const records = state.collection('commerce', {
      table: 'user_objects', schemaVersion: 1, codec: recordCodec, query: jsonObjectCodec, filter: query => query,
    });
    const own = (row: Awaited<ReturnType<typeof records.get>>) => {
      if (row && row.columns?.user_id !== uid) fail('NOT_FOUND', 'Purchase record not found', 404);
      return row;
    };

    if (context.path === '/api/commerce/state' && request.method === 'GET') {
      const record = own(await records.get(id))?.value ?? EMPTY;
      const snapshot: Snapshot = { rev: record.rev, owned: record.owned, granted: record.granted, consume };
      if (isServerCall(scope)) return json(snapshot);
      const balances = await readBalances(sdk, assets);
      const stale = consume.some(asset => balances.get(asset)!.count > 0 || record.open[asset] !== undefined)
        || !same(ownership(record, balances).owned, record.owned);
      return json({ ...snapshot, stale });
    }

    if (context.path === '/api/commerce/refresh' && request.method === 'POST') {
      if (isServerCall(scope)) return fail('FORBIDDEN', 'Purchases are settled in the player session', 403);
      const operationId = textId(jsonObjectCodec.parse(await request.json()).operationId, 100);
      const key = { id: operationId, action: 'commerce.refresh', target: records.key(id) };
      const done = await atomic.getOperation(key, refreshedCodec);
      if (done) return json(done);

      const before = own(await records.get(id))?.value ?? EMPTY;
      const balances = await readBalances(sdk, assets);
      const due = consume.filter(asset => balances.get(asset)!.count > 0 || before.open[asset] !== undefined);
      if (due.length) {
        await atomic.run({ key: { ...key, id: operationId + ':open', action: 'commerce.open' }, payload: { due } }, async view => {
          const row = own(await view.get(records, id));
          const record = row?.value ?? EMPTY;
          const next = { ...record, open: { ...record.open, ...Object.fromEntries(due.map(asset => [asset, operationId])) } };
          return { result: null, writes: [row ? records.replace(row, next) : records.create(id, next, { user_id: uid })] };
        });
      }
      const settled: Counts = {}, unfinished = new Set<string>();
      let budget = LIMIT;
      for (const asset of due) {
        let n = before.granted[asset] ?? 0, left = balances.get(asset)!.count;
        for (;;) {
          if (!budget) { unfinished.add(asset); break; }
          const outcome = await spend(sdk, asset, n + 1, left > 0);
          if (!outcome) break;
          budget--; n++;
          if (outcome === 'now') left--;
        }
        settled[asset] = n;
      }
      return json(await atomic.run({ key, payload: {} }, refreshedCodec, async view => {
        const row = own(await view.get(records, id));
        const record = row?.value ?? EMPTY;
        const granted = { ...record.granted }, open = { ...record.open };
        for (const asset of due) {
          const total = Math.max(granted[asset] ?? 0, settled[asset]);
          if (total) granted[asset] = total;
          // Another request may have started spending since. Only its own mark is cleared.
          if (open[asset] === operationId && !unfinished.has(asset)) delete open[asset];
        }
        const { owned, versions } = ownership(record, balances);
        const visible = !same(owned, record.owned) || !same(granted, record.granted);
        const next: PurchaseRecord = { rev: record.rev + (visible ? 1 : 0), owned, granted, versions, open };
        const changed = visible || !same(open, record.open) || !same(versions, record.versions);
        return {
          result: { rev: next.rev, owned, granted, consume, more: unfinished.size > 0 },
          writes: changed ? [row ? records.replace(row, next) : records.create(id, next, { user_id: uid })] : [],
        };
      }));
    }
    return fail('NOT_FOUND', 'Route not found', 404);
  };
}
