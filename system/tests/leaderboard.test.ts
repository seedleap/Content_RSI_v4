import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { pinnedFiles } from '../workshop/foundation.ts'
import { base, load } from './commerce-kit.ts'

const { createStore, createHost } = await load('server/localDock.mjs')
const { default: handler } = await load('backend/src/handler.ts')
const { dockServer } = await load('server/room/dock.ts')
const { createBoardReader, BOARD_CACHE_MS } = await load('server/board.ts')
const {
  clearBoardProfileCache,
  isValidLoopitUid,
  readUserProfiles,
  PROFILE_BATCH_SIZE,
  PROFILE_CACHE_MS,
} = await load('src/board.ts')

async function savePlayer(call: ReturnType<typeof createHost>, uid: string, score: number, op: string) {
  const loaded = await (await call('/api/base/save/load', { method: 'POST', uid, server: true, body: { operationId: 'lease-' + op, input: {} } })).json()
  const saved = await (await call('/api/base/save', {
    method: 'POST', uid, server: true,
    body: { operationId: 'save-' + op, input: { epoch: loaded.result.epoch, seq: 1, score, name: '', data: { score } } },
  })).json()
  assert.equal(saved.result.stale, false)
}

test('localDock indexes.top sorts base_saves descending, excludes unplayed lease placeholders and keeps score 0', async () => {
  const store = createStore()
  const call = createHost(handler, store)

  // 仅领取租约但从未写入真实存档的玩家，score 为 null，不应进入排行榜。
  const leaseOnly = await call('/api/base/save/load', { method: 'POST', uid: '1009', server: true, body: { operationId: 'lease-only', input: {} } })
  assert.equal(leaseOnly.status, 200)

  await savePlayer(call, '1001', 120, '1')
  await savePlayer(call, '1002', 500, '2')
  await savePlayer(call, '1003', 0, '3')
  await savePlayer(call, '1004', 500, '4')

  const topAll = await (await call('/api/base/board?limit=10')).json()
  assert.equal(topAll.rows.length, 4)
  assert.deepEqual(topAll.rows.map((r: { score: number }) => r.score), [500, 500, 120, 0])
  assert.deepEqual(new Set(topAll.rows.slice(0, 2).map((r: { uid: string }) => r.uid)), new Set(['1002', '1004']))
  assert.equal(topAll.rows[2].uid, '1001')
  assert.equal(topAll.rows[3].uid, '1003')

  // limit 生效，且返回原始 decimal 字符串 values。
  const topTwo = await (await call('/api/base/board?limit=2')).json()
  assert.equal(topTwo.rows.length, 2)
  const rawIndex = await store.session({ server: true }).indexes.top('base_score_v1', { limit: 2, excludePlayers: ['1002'] })
  assert.deepEqual(rawIndex.items.map((item: { userId: string; values: string[] }) => [item.userId, item.values]), [
    ['1004', ['500']],
    ['1001', ['120']],
  ])
})

test('createBoardReader caches per room, coalesces concurrent reads, times out safely and falls back on errors', async t => {
  const store = createStore()
  const call = createHost(handler, store)
  await savePlayer(call, '2001', 90, 'a')
  await savePlayer(call, '2002', 310, 'b')

  let queries = 0
  let failNext = false
  let hangNext = false
  let nowMs = 1_000_000
  const services = {
    projectData: {
      async load(req: { path: string; uid?: string; query?: Record<string, string> }) {
        queries++
        assert.equal(req.uid, undefined, '公开榜查询不应绑定单个玩家 uid')
        if (hangNext) return new Promise(() => {})
        if (failNext) throw new Error('dock temporarily down')
        const qs = req.query ? '?' + new URLSearchParams(req.query) : ''
        const res = await call(req.path + qs, { server: true })
        return await res.json()
      },
      async save() { throw new Error('unused') },
    },
  }
  const dock = dockServer(services)
  const errors: unknown[] = []
  const reader = createBoardReader({ now: () => nowMs, timeoutMs: 200, onError: (err: unknown) => errors.push(err) })

  // 并发读榜只发一次单飞查询，并正确排序。
  const [first, second] = await Promise.all([reader.read(dock, 20), reader.read(dock, 20)])
  assert.equal(queries, 1)
  assert.deepEqual(first, [{ uid: '2002', score: 310 }, { uid: '2001', score: 90 }])
  assert.deepEqual(second, first)
  // 返回副本，调用方改动不影响缓存。
  first[0].score = 9999
  assert.deepEqual(reader.latest(20), [{ uid: '2002', score: 310 }, { uid: '2001', score: 90 }])

  // 60 秒 TTL 内直接命中缓存。
  nowMs += BOARD_CACHE_MS - 1
  await reader.read(dock, 20)
  assert.equal(queries, 1)

  // TTL 过期后如果 Dock 临时报错，不抛错且保留最近一次成功结果。
  nowMs += 2
  failNext = true
  const fallback = await reader.read(dock, 20)
  assert.equal(queries, 2)
  assert.equal(errors.length, 1)
  assert.deepEqual(fallback, [{ uid: '2002', score: 310 }, { uid: '2001', score: 90 }])

  // 卡住的请求在 timeoutMs 后兜底返回，不挂死。
  t.mock.timers.enable({ apis: ['setTimeout'] })
  failNext = false
  hangNext = true
  const stalled = reader.read(dock, 20)
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(200)
  assert.deepEqual(await stalled, [{ uid: '2002', score: 310 }, { uid: '2001', score: 90 }])
  assert.equal(errors.length, 2)
  t.mock.timers.reset()

  // 跨 realm 对象也能安全解析；无 Dock 时返回最近缓存或空数组。
  const crossRealmDock = {
    available: true,
    async query() { return runInNewContext('({ rows: [{ uid: "3001", score: 42 }, { uid: "", score: 9 }] })') },
    async command() { throw new Error('unused') },
  }
  const freshReader = createBoardReader()
  assert.deepEqual(await freshReader.read(undefined), [])
  assert.deepEqual(await freshReader.read(crossRealmDock, 10), [{ uid: '3001', score: 42 }])
})

test('isValidLoopitUid accepts non-zero uint64 strings and rejects invalid or overflowing IDs', () => {
  for (const valid of ['1', '42', '1000000001', '18446744073709551615']) {
    assert.equal(isValidLoopitUid(valid), true, valid)
  }
  for (const invalid of ['', '0', '01', '-1', 'guest-1', '12.3', '18446744073709551616', '99999999999999999999', '184467440737095516150', 123, null, undefined]) {
    assert.equal(isValidLoopitUid(invalid), false, String(invalid))
  }
})

test('readUserProfiles filters invalid UIDs, chunks by 50, caches hits/misses, supports anonymous share guests and rejects unsafe hosts', async () => {
  clearBoardProfileCache()
  const requests: Array<{ url: string; headers: Record<string, string>; body: { user_ids: string[]; include_self: boolean } }> = []
  let nowMs = 5_000_000

  const authAnonymous = {
    async getAuthInfo() {
      return { data: { token: 'guest-jwt-123', domainname: 'api.loopit.me', isAnonymous: true } }
    },
  }
  const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { user_ids: string[]; include_self: boolean }
    requests.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body })
    // 最后一个 UID 故意不返回，验证 miss 缓存。
    const profiles = body.user_ids.filter(id => id !== '1065').map(id => ({
      user_id: id,
      nickname: 'Nick ' + id,
      avatar_url: 'https://cdn.loopit.me/a/' + id + '.png',
    }))
    return new Response(JSON.stringify({ data: { profiles } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  // 65 个有效 UID + 重复 + 非法 UID -> 过滤去重后按 50 + 15 分两批请求。
  const uids = [
    '0', 'guest_x', '18446744073709551616',
    ...Array.from({ length: 65 }, (_, i) => String(1001 + i)),
    '1001',
  ]
  const loaded = await readUserProfiles(uids, {
    auth: authAnonymous,
    fetch: mockFetch as typeof fetch,
    projectId: 'proj-42',
    now: () => nowMs,
  })

  assert.equal(requests.length, 2)
  assert.equal(requests[0].url, 'https://api.loopit.me/api/v1/game_state/profiles')
  assert.equal(requests[0].headers.Authorization, 'Bearer guest-jwt-123')
  assert.equal(requests[0].headers['X-Game-ID'], 'proj-42')
  assert.equal(requests[0].body.include_self, false)
  assert.equal(requests[0].body.user_ids.length, PROFILE_BATCH_SIZE)
  assert.equal(requests[1].body.user_ids.length, 15)
  assert.equal(loaded.size, 64)
  assert.deepEqual(loaded.get('1001'), { uid: '1001', nickname: 'Nick 1001', avatarUrl: 'https://cdn.loopit.me/a/1001.png' })
  assert.equal(loaded.has('1065'), false)

  // 缓存有效期内再次查询（含已记录的 miss），零网络请求。
  const cached = await readUserProfiles(['1001', '1065'], {
    auth: authAnonymous,
    fetch: mockFetch as typeof fetch,
    now: () => nowMs + 10_000,
  })
  assert.equal(requests.length, 2)
  assert.equal(cached.get('1001')?.nickname, 'Nick 1001')

  // 10 分钟后缓存过期重新拉取。
  nowMs += PROFILE_CACHE_MS + 1
  await readUserProfiles(['1001'], { auth: authAnonymous, fetch: mockFetch as typeof fetch, now: () => nowMs })
  assert.equal(requests.length, 3)

  // 拒绝 .invalid（share-host 替身）、http 与带凭据域名，且不发任何 fetch。
  clearBoardProfileCache()
  let badFetches = 0
  const spyFetch = async () => { badFetches++; return new Response('{}', { status: 200 }) }
  for (const domainname of ['api.share-guest.invalid', 'http://api.loopit.me', 'https://user:pass@api.loopit.me', 'localhost:8080', '']) {
    const out = await readUserProfiles(['9001'], {
      auth: { async getAuthInfo() { return { data: { token: 't', domainname } } } },
      fetch: spyFetch as typeof fetch,
    })
    assert.equal(out.size, 0, domainname)
  }
  assert.equal(badFetches, 0)

  // 服务端 500 或网络异常静默降级且不把临时失败写进 miss 缓存。
  let attempts = 0
  const flakyFetch = async () => {
    attempts++
    if (attempts === 1) return new Response('err', { status: 500 })
    return new Response(JSON.stringify({ profiles: [{ user_id: '9002', nickname: 'Recovered', avatar_url: '' }] }), { status: 200 })
  }
  const firstTry = await readUserProfiles(['9002'], { auth: authAnonymous, fetch: flakyFetch as typeof fetch })
  assert.equal(firstTry.size, 0)
  const secondTry = await readUserProfiles(['9002'], { auth: authAnonymous, fetch: flakyFetch as typeof fetch })
  assert.equal(secondTry.get('9002')?.nickname, 'Recovered')
})

test('leaderboard helpers remain opt-in and never import useSocial or trigger CapabilityGate', () => {
  assert.ok(!pinnedFiles.includes('src/board.ts'))
  assert.ok(!pinnedFiles.includes('server/board.ts'))
  const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const clientSrc = stripComments(readFileSync(join(base, 'src/board.ts'), 'utf8'))
  const serverSrc = stripComments(readFileSync(join(base, 'server/board.ts'), 'utf8'))
  assert.doesNotMatch(clientSrc, /useSocial|@seedleap\/loopit-runtime|tripCapabilityGate/)
  assert.doesNotMatch(serverSrc, /setInterval/)
  const doc = readFileSync(join(base, 'INTEGRATION.md'), 'utf8')
  assert.ok(doc.includes('server/board.ts') && doc.includes('src/board.ts'))
})
