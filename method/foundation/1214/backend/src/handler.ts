/**
 * Reference Carmack Dock backend routes for lease-fenced cloud saves paired with `server/room/persist.ts`
 * and `dock.indexes.json` (copy `dock.indexes.json` to `backend/dock.indexes.json` before `deploy_dock`).
 *
 * Routes:
 *   GET  /api/base/board?limit=20  Public leaderboard from `base_score_v1` sorting index (0 N+1 reads).
 *   GET  /api/base/save            Read-only snapshot for the authenticated player (never mutates lease).
 *   POST /api/base/save/load       Server-only atomic lease claim: mints monotonic `epoch = max(nowMs, held.epoch + 1)`
 *                                  and persists `{ epoch, seq: 0 }` immediately (with `score: null` when no real save
 *                                  exists yet so unplayed placeholder rows stay out of `base_score_v1`), fencing off
 *                                  delayed writes from any previous room BEFORE the new room writes.
 *   POST /api/base/save            Server-only atomic save: accepts ONLY writes holding the exact active server lease
 *                                  (`next.epoch === held.epoch && next.seq > held.seq`), rejecting both stale lower
 *                                  epochs AND unminted higher epochs with `{ stale: true }`, while retaining legacy
 *                                  `epoch === 0` compatibility until first leased load.
 */
import {
  type Codec,
  type ProjectHandler,
  fail,
  integer,
  json,
  jsonObjectCodec,
  playerUid,
  requireSdk,
  requireServerCall,
  shapeCodec,
  textId,
} from '../../_shared/project_runtime.ts';
import { extend } from './extend.ts';

type SaveRecord = {
  /** Null on initial lease placeholder rows (`hasData: false`) so `base_score_v1` ignores unplayed rows. */
  score: number | null;
  name: string;
  data: Record<string, unknown>;
  hasData: boolean;
  savedAtMs: number;
  epoch: number;
  seq: number;
};

type PublicSave = {
  score: number;
  name: string;
  data: Record<string, unknown>;
  savedAtMs: number;
  epoch: number;
  seq: number;
};

type LoadReceipt = {
  save: PublicSave | null;
  epoch: number;
};

type WriteReceipt = {
  stale: boolean;
  epoch: number;
  seq: number;
  savedAtMs: number;
};

const MAX_SCORE = 1_000_000_000_000;
const INDEX = 'base_score_v1';
const sanitizeName = (value: unknown) => (typeof value === 'string' ? Array.from(value.trim()).slice(0, 24).join('') : '');
const stamp = (value: unknown) => integer(value ?? 0, 0, Number.MAX_SAFE_INTEGER);

const saveCodec: Codec<SaveRecord> = shapeCodec(value => {
  const hasData = value.hasData === undefined ? true : value.hasData === true;
  const score = value.score === null || value.score === undefined
    ? (hasData ? 0 : null)
    : integer(value.score, 0, MAX_SCORE);
  return {
    score,
    name: sanitizeName(value.name),
    data: jsonObjectCodec.parse(value.data ?? {}),
    hasData,
    savedAtMs: stamp(value.savedAtMs),
    epoch: stamp(value.epoch),
    seq: stamp(value.seq),
  };
});

const loadReceiptCodec: Codec<LoadReceipt> = shapeCodec(value => ({
  save: value.save === null || value.save === undefined
    ? null
    : {
        score: integer((value.save as Record<string, unknown>).score ?? 0, 0, MAX_SCORE),
        name: sanitizeName((value.save as Record<string, unknown>).name),
        data: jsonObjectCodec.parse((value.save as Record<string, unknown>).data ?? {}),
        savedAtMs: stamp((value.save as Record<string, unknown>).savedAtMs),
        epoch: stamp((value.save as Record<string, unknown>).epoch),
        seq: stamp((value.save as Record<string, unknown>).seq),
      },
  epoch: stamp(value.epoch),
}));

const writeReceiptCodec: Codec<WriteReceipt> = shapeCodec(value => ({
  stale: value.stale === true,
  epoch: stamp(value.epoch),
  seq: stamp(value.seq),
  savedAtMs: stamp(value.savedAtMs),
}));

/**
 * Strict server-lease write check:
 * - Active lease (`held.epoch > 0`): caller MUST hold the exact minted `held.epoch` with strictly increasing `seq`.
 *   Neither an older room (`next.epoch < held.epoch`) nor an unminted/forged epoch (`next.epoch > held.epoch`) can write.
 * - Unleased / legacy record (`!held` or `held.epoch === 0`): only `next.epoch === 0` is allowed until `/save/load` mints a lease.
 */
export function isAuthorizedSaveWrite(
  next: { epoch: number; seq: number },
  held: { epoch: number; seq: number } | null | undefined,
): boolean {
  const heldEpoch = held ? held.epoch : 0;
  if (heldEpoch > 0) {
    return next.epoch === heldEpoch && next.seq > held!.seq;
  }
  return next.epoch === 0;
}

export function mintNextLeaseEpoch(heldEpoch: number | undefined, nowMs: number): number {
  const prev = typeof heldEpoch === 'number' && Number.isSafeInteger(heldEpoch) && heldEpoch > 0 ? heldEpoch : 0;
  const clockMs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : 1;
  return Math.max(clockMs, prev + 1);
}

async function saveId(project: string, uid: string): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(['base-save', project, uid]));
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function publicSave(row: SaveRecord | undefined): PublicSave | null {
  if (!row || !row.hasData) return null;
  return {
    score: row.score ?? 0,
    name: row.name,
    data: row.data,
    savedAtMs: row.savedAtMs,
    epoch: row.epoch,
    seq: row.seq,
  };
}

export const handleVersionedBaseRoutes: ProjectHandler = async (request, context) => {
  // The game's own routes. They never see /api/base/, so saves and the board stay as they are here.
  if (extend && !context.path.startsWith('/api/base/')) {
    const reply = await extend(request, context);
    if (reply) return reply;
  }
  const { scope, state, atomic, indexes } = await requireSdk(context);
  const saves = state.collection('base_saves', {
    table: 'user_objects',
    schemaVersion: 1,
    codec: saveCodec,
    query: jsonObjectCodec,
    filter: query => query,
  });

  if (context.path === '/api/base/board' && request.method === 'GET') {
    const limit = integer(Number(new URL(request.url).searchParams.get('limit') ?? 20), 1, 50);
    const top = await indexes.top(INDEX, { limit });
    return json({
      rows: top.items.flatMap(item => (item.userId ? [{ uid: item.userId, score: Number(item.values[0]) }] : [])),
    });
  }

  const uid = playerUid(scope);
  const id = await saveId(scope.projectId, uid);

  if (context.path === '/api/base/save' && request.method === 'GET') {
    const row = await saves.get(id);
    if (row && row.columns?.user_id !== uid) return fail('NOT_FOUND', 'Save not found', 404);
    return json({ save: publicSave(row?.value), epoch: row?.value.epoch ?? 0 });
  }

  if (context.path === '/api/base/save/load' && request.method === 'POST') {
    requireServerCall(scope);
    const body = jsonObjectCodec.parse(await request.json());
    const operationId = textId(body.operationId, 128);
    const key = { id: operationId, action: 'base.save.lease', target: saves.key(id) };
    return json(await atomic.run({ key, payload: { operationId } }, loadReceiptCodec, async view => {
      const row = await view.get(saves, id);
      if (row && row.columns?.user_id !== uid) return fail('NOT_FOUND', 'Save not found', 404);
      const held = row?.value;
      const nextEpoch = mintNextLeaseEpoch(held?.epoch, view.nowMs);
      const leased: SaveRecord = {
        // Keep `score: null` until real progress is saved so `base_score_v1` excludes unplayed rows.
        score: held && held.hasData ? (held.score ?? 0) : null,
        name: held?.name ?? '',
        data: held?.data ?? {},
        hasData: held ? held.hasData : false,
        savedAtMs: held?.savedAtMs ?? 0,
        epoch: nextEpoch,
        seq: 0,
      };
      const result: LoadReceipt = { save: publicSave(held), epoch: nextEpoch };
      return {
        result,
        writes: [row ? saves.replace(row, leased) : saves.create(id, leased, { user_id: uid })],
      };
    }));
  }

  if (context.path === '/api/base/save' && request.method === 'POST') {
    requireServerCall(scope);
    const body = jsonObjectCodec.parse(await request.json());
    const operationId = textId(body.operationId, 128);
    const input = jsonObjectCodec.parse(body.input);
    const next = {
      score: integer(input.score ?? 0, 0, MAX_SCORE),
      name: sanitizeName(input.name),
      data: jsonObjectCodec.parse(input.data ?? {}),
      epoch: stamp(input.epoch),
      seq: stamp(input.seq),
    };
    const key = { id: operationId, action: 'base.save', target: saves.key(id) };
    return json(await atomic.run({ key, payload: input }, writeReceiptCodec, async view => {
      const row = await view.get(saves, id);
      if (row && row.columns?.user_id !== uid) return fail('NOT_FOUND', 'Save not found', 404);
      const held = row?.value;
      if (!isAuthorizedSaveWrite(next, held)) {
        return {
          result: {
            stale: true,
            epoch: held?.epoch ?? 0,
            seq: held?.seq ?? 0,
            savedAtMs: held?.savedAtMs ?? 0,
          },
          writes: [],
        };
      }
      const value: SaveRecord = { ...next, hasData: true, savedAtMs: view.nowMs };
      const result: WriteReceipt = { stale: false, epoch: next.epoch, seq: next.seq, savedAtMs: view.nowMs };
      return {
        result,
        writes: [row ? saves.replace(row, value) : saves.create(id, value, { user_id: uid })],
      };
    }));
  }

  return fail('NOT_FOUND', 'Route not found', 404);
};

export default handleVersionedBaseRoutes;
