import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { sha } from '../workshop/files.ts'
import { startBoardServer } from '../board/server.ts'
import { buildSnapshot, resolveCoverFile } from '../board/state.ts'
import { validateFeishuUrl } from '../board/feishu.ts'

const repo = resolve(import.meta.dirname, '../..')

function writeJson(file: string, data: unknown) {
  mkdirSync(resolve(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}

function makeSandbox(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'v4-board-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const library = join(root, 'games')
  mkdirSync(join(library, '.queue', 'items'), { recursive: true })
  return { root, library }
}

function seedFixture(library: string) {
  const now = new Date().toISOString()
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const coverDigest = sha(png)
  const snap = { runId: 'run-1', methodId: 'method-1', digest: 'a'.repeat(64) }

  // 1. 双号已上线：应优先展示正式号链接，并带封面
  const g1 = join(library, 'game_1229_0001')
  writeJson(join(g1, 'game.json'), {
    schemaVersion: 1, gameId: 'game_1229_0001', title: 'game_1229_0001',
    url: 'https://www.bilibili.com/video/BV1Q21JzrEJM/', createdAt: now, updatedAt: now,
    status: 'ready', run: { runId: 'run-1', methodId: 'method-1', phase: 'done', repairs: 0, inputTokens: null, outputTokens: null },
    current: snap, queue: '0001',
  })
  writeJson(join(g1, 'current', 'release.en.json'), { title: 'High Rinse', description: 'Clean windows with friends.' })
  writeJson(join(g1, 'releases', 'cover.json'), { schemaVersion: 1, gameId: 'game_1229_0001', digest: coverDigest, source: 'ai', pinnedAt: now })
  mkdirSync(join(g1, 'releases', 'covers'), { recursive: true })
  writeFileSync(join(g1, 'releases', 'covers', coverDigest + '.png'), png)
  writeJson(join(g1, 'releases', 'staging.json'), {
    ...snap, gameId: 'game_1229_0001', releaseId: 'r-s', target: 'staging', profile: 'st', projectId: 'pid-staging-1',
    coverDigest, status: 'live', step: 'release-status', checkedAt: now,
  })
  writeJson(join(g1, 'releases', 'prod.json'), {
    ...snap, gameId: 'game_1229_0001', releaseId: 'r-p', target: 'prod', profile: 'pr', projectId: 'pid-prod-1',
    coverDigest, status: 'live', step: 'release-status', checkedAt: now,
  })
  writeJson(join(library, '.queue', 'items', '0001.json'), {
    id: '0001', input: 'https://www.bilibili.com/video/BV1Q21JzrEJM/', options: {}, addedAt: now, state: 'live', gameId: 'game_1229_0001', retries: 0,
  })

  // 2. 仅测试号已上线：同样归入 live，不拆视图，取测试号分享链接
  const g2 = join(library, 'game_1229_0002')
  writeJson(join(g2, 'game.json'), {
    schemaVersion: 1, gameId: 'game_1229_0002', title: 'game_1229_0002',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', createdAt: now, updatedAt: now, stagingOnly: true,
    status: 'ready', run: { runId: 'run-1', methodId: 'method-1', phase: 'done', repairs: 0, inputTokens: null, outputTokens: null },
    current: snap, queue: '0002',
  })
  writeJson(join(g2, 'releases', 'staging.json'), {
    ...snap, gameId: 'game_1229_0002', releaseId: 'r-s2', target: 'staging', profile: 'st', projectId: 'pid-staging-2',
    status: 'live', step: 'release-status', checkedAt: now,
  })
  writeJson(join(library, '.queue', 'items', '0002.json'), {
    id: '0002', input: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', options: { stagingOnly: true }, addedAt: now, state: 'staged', gameId: 'game_1229_0002', retries: 0,
  })

  // 3. 在制返修中
  const g3 = join(library, 'game_1229_0003')
  writeJson(join(g3, 'game.json'), {
    schemaVersion: 1, gameId: 'game_1229_0003', title: 'game_1229_0003',
    url: 'https://www.bilibili.com/video/BV16xW36tEj5/', createdAt: now, updatedAt: now,
    status: 'integrating', run: { runId: 'run-3', methodId: 'method-1', phase: 'integrate', repairs: 1, inputTokens: null, outputTokens: null },
    queue: '0003',
  })
  writeJson(join(library, '.queue', 'items', '0003.json'), {
    id: '0003', input: 'https://www.bilibili.com/video/BV16xW36tEj5/', options: {}, addedAt: now, state: 'making', gameId: 'game_1229_0003', retries: 0, startedAt: Date.now() - 600_000,
  })

  // 4. 素材失败
  writeJson(join(library, '.queue', 'items', '0004.json'), {
    id: '0004', input: 'https://www.douyin.com/video/7687360008640355428', options: {}, addedAt: now, state: 'failed', retries: 0, problem: '测评无法观看：页面无视频',
  })

  // 槽位冷却提示
  writeJson(join(library, '.queue', 'state.json'), {
    ramp: { level: 15, history: [] },
    fails: { make: 0 },
    slots: { '3': { nextAt: Date.now() + 3600_000 } },
  })
  return { coverDigest, png }
}

test('board snapshot classifies unified live/active/issue buckets, prefers prod share link, and resolves cover', (t) => {
  const { library } = makeSandbox(t)
  const { png } = seedFixture(library)

  const snap = buildSnapshot(library)
  assert.deepEqual(snap.totals, { live: 2, active: 1, queued: 0, issue: 1, other: 0, total: 4 })
  assert.equal(snap.batches.length, 1)
  assert.equal(snap.queue.alerts.some(a => a.lane === '槽位冷却'), true)

  const r1 = snap.rows.find(r => r.itemId === '0001')!
  assert.equal(r1.bucket, 'live')
  assert.equal(r1.title, 'High Rinse')
  assert.equal(r1.shareUrl, 'https://share.loopit.me/game/pid-prod-1')
  assert.ok(r1.coverUrl?.startsWith('/api/cover/game_1229_0001?v='))

  const r2 = snap.rows.find(r => r.itemId === '0002')!
  assert.equal(r2.bucket, 'live')
  assert.equal(r2.shareUrl, 'https://share.loopit.me/game/pid-staging-2')

  const r3 = snap.rows.find(r => r.itemId === '0003')!
  assert.equal(r3.bucket, 'active')
  assert.equal(r3.stage, '返修中 #1')

  const r4 = snap.rows.find(r => r.itemId === '0004')!
  assert.equal(r4.bucket, 'issue')
  assert.equal(r4.stage, '素材失败')

  const cov = resolveCoverFile(library, 'game_1229_0001')
  assert.ok(cov && readFileSync(cov).equals(png))
  assert.equal(resolveCoverFile(library, '../etc/passwd'), undefined)
})

test('board validates Feishu domains strictly and serves HTTP snapshot & covers', async (t) => {
  assert.throws(() => validateFeishuUrl('http://demo.feishu.cn/sheets/abc'), /有效的飞书链接/)
  assert.throws(() => validateFeishuUrl('https://evil.example.com/base/abc'), /有效的飞书链接/)
  assert.equal(validateFeishuUrl('https://team.feishu.cn/base/app123?table=tbl1').hostname, 'team.feishu.cn')

  const { library } = makeSandbox(t)
  const { png } = seedFixture(library)
  const srv = await startBoardServer({ library, host: '127.0.0.1', port: 0 })
  t.after(() => srv.close())
  const base = `http://127.0.0.1:${srv.port}`

  const health = await fetch(`${base}/api/health`)
  assert.equal(health.status, 200)

  const page = await fetch(`${base}/`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /V4 产线看板/)

  const snapRes = await fetch(`${base}/api/snapshot`)
  const snap = await snapRes.json() as { totals: { live: number; total: number } }
  assert.equal(snap.totals.live, 2)
  assert.equal(snap.totals.total, 4)

  const coverRes = await fetch(`${base}/api/cover/game_1229_0001`)
  assert.equal(coverRes.status, 200)
  assert.deepEqual(Buffer.from(await coverRes.arrayBuffer()), png)

  const badCover = await fetch(`${base}/api/cover/not-exist`)
  assert.equal(badCover.status, 404)

  const methodNotAllowed = await fetch(`${base}/api/snapshot`, { method: 'DELETE' })
  assert.equal(methodNotAllowed.status, 405)
})

test('board previews Feishu sheet hyperlinks with dedup and enqueues bitable video attachments via v4 queue', async (t) => {
  const { root, library } = makeSandbox(t)
  seedFixture(library)

  const v4Log = join(root, 'v4-calls.jsonl')
  const fakeLark = join(root, 'fake-lark.mjs')
  const fakeV4 = join(root, 'fake-v4.mjs')

  writeFileSync(fakeLark, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const arg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined }
const out = (obj) => process.stdout.write(JSON.stringify({ ok: true, data: obj }) + '\\n')

if (args[0] === 'drive' && args[1] === '+inspect') {
  const url = arg('--url') || ''
  if (url.includes('/sheets/')) {
    out({ type: 'sheet', token: 'shtToken1', title: '测试选题表' })
  } else {
    out({ type: 'bitable', token: 'appBase1', title: '附件视频表' })
  }
} else if (args[0] === 'sheets' && args[1] === '+workbook-info') {
  out({ title: '测试选题表', sheets: [{ sheet_id: 'sh1', sheet_name: '视频清单', row_count: 10, column_count: 6 }] })
} else if (args[0] === 'sheets' && args[1] === '+cells-get') {
  const outPath = arg('--output-path')
  const payload = {
    ranges: [{
      cells: [
        [{ value: '顶栏合并说明' }],
        [{ value: '序号' }, { value: '原作名称' }, { value: '视频' }, { value: '试玩' }],
        [{ value: '1' }, { value: '已做过的老游戏' }, { value: '看视频', rich_text: [{ link: 'https://www.bilibili.com/video/BV1Q21JzrEJM/?spm_id_from=1', text: '看视频' }] }, { value: '试玩', rich_text: [{ link: 'https://www.bilibili.com/toy/demo/index.html', text: '试玩' }] }],
        [{ value: '2' }, { value: '队列在制游戏' }, { value: '看视频', rich_text: [{ link: 'https://www.bilibili.com/video/BV16xW36tEj5/', text: '看视频' }] }, {}],
        [{ value: '3' }, { value: '新游戏视频' }, { value: '看视频', rich_text: [{ link: 'https://www.youtube.com/watch?v=abcDEF12345', text: '看视频' }] }, {}],
      ],
    }],
  }
  writeFileSync(join(process.cwd(), outPath), JSON.stringify(payload))
  out({ complete: true })
} else if (args[0] === 'base' && args[1] === '+table-list') {
  out({ items: [{ table_id: 'tblOne', name: '第一批' }] })
} else if (args[0] === 'base' && args[1] === '+view-list') {
  out({ items: [{ view_id: 'vewOne', view_name: '待制作' }] })
} else if (args[0] === 'base' && args[1] === '+record-list') {
  const outPath = arg('--output')
  const rec = {
    record_id: 'rec001',
    fields: {
      '名称': '太空切水果',
      '视频': [{ file_token: 'ftok999', name: '01_space_cut.mp4', size: 2048000 }],
      '参考链接': 'https://apps.apple.com/us/app/id123456',
    },
  }
  writeFileSync(join(process.cwd(), outPath), JSON.stringify(rec) + '\\n')
  out({ has_more: false })
} else if (args[0] === 'base' && args[1] === '+record-download-attachment') {
  const outPath = arg('--output')
  writeFileSync(join(process.cwd(), outPath), Buffer.from('fake-mp4-video-content'))
  out({ saved: outPath })
} else {
  process.exit(1)
}
`)
  chmodSync(fakeLark, 0o755)

  writeFileSync(fakeV4, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const lib = process.env.CONTENT_RSI_V4_GAMES_DIR
const record = { args }
if (args[0] === 'queue' && args[1] === 'add') {
  const file = args[args.indexOf('--file') + 1]
  const lines = readFileSync(file, 'utf8').trim().split('\\n').filter(Boolean)
  record.lines = lines
  appendFileSync(${JSON.stringify(v4Log)}, JSON.stringify(record) + '\\n')
  const now = new Date().toISOString()
  lines.forEach((input, idx) => {
    const id = String(5 + idx).padStart(4, '0')
    writeFileSync(join(lib, '.queue', 'items', id + '.json'), JSON.stringify({ id, input, options: {}, addedAt: now, state: 'waiting', retries: 0 }))
  })
  process.stdout.write(JSON.stringify({ added: lines.length, items: lines.map((_, i) => String(5 + i).padStart(4, '0')), skipped: [], rejected: [], running: false }) + '\\n')
} else if (args[0] === 'queue' && args[1] === 'run') {
  appendFileSync(${JSON.stringify(v4Log)}, JSON.stringify(record) + '\\n')
  process.stdout.write(JSON.stringify({ running: true, pid: process.pid }) + '\\n')
}
`)
  chmodSync(fakeV4, 0o755)

  const prevLark = process.env.CONTENT_RSI_V4_LARK_BIN
  const prevV4 = process.env.CONTENT_RSI_V4_BOARD_V4_BIN
  process.env.CONTENT_RSI_V4_LARK_BIN = fakeLark
  process.env.CONTENT_RSI_V4_BOARD_V4_BIN = fakeV4
  t.after(() => {
    if (prevLark === undefined) delete process.env.CONTENT_RSI_V4_LARK_BIN
    else process.env.CONTENT_RSI_V4_LARK_BIN = prevLark
    if (prevV4 === undefined) delete process.env.CONTENT_RSI_V4_BOARD_V4_BIN
    else process.env.CONTENT_RSI_V4_BOARD_V4_BIN = prevV4
  })

  const srv = await startBoardServer({ library, host: '127.0.0.1', port: 0 })
  t.after(() => srv.close())
  const base = `http://127.0.0.1:${srv.port}`

  // 1. 测试飞书电子表格超链接解析：过滤非视频试玩链接，识别「已制作过」与「已在制作队列中」
  const sheetRes = await fetch(`${base}/api/feishu/preview?url=${encodeURIComponent('https://demo.feishu.cn/sheets/shtToken1?sheet=sh1')}`)
  assert.equal(sheetRes.status, 200)
  const sheetPreview = await sheetRes.json() as {
    title: string
    readyCount: number
    duplicateCount: number
    items: Array<{ title: string; value: string; duplicate: boolean; dupReason?: string }>
  }
  assert.equal(sheetPreview.title, '测试选题表')
  assert.equal(sheetPreview.items.length, 3) // 试玩链接不混入
  assert.equal(sheetPreview.readyCount, 1)
  assert.equal(sheetPreview.duplicateCount, 2)
  assert.equal(sheetPreview.items[0].dupReason, '已制作过')
  assert.equal(sheetPreview.items[1].dupReason, '已在制作队列中')
  assert.equal(sheetPreview.items[2].duplicate, false)
  assert.equal(sheetPreview.items[2].value, 'https://www.youtube.com/watch?v=abcDEF12345')

  // 2. 测试多维表格视频附件预览 + 确认下载入队 + 自动启动队列
  const baseRes = await fetch(`${base}/api/feishu/preview?url=${encodeURIComponent('https://demo.feishu.cn/base/appBase1?table=tblOne&view=vewOne')}`)
  assert.equal(baseRes.status, 200)
  const basePreview = await baseRes.json() as {
    previewId: string
    readyCount: number
    items: Array<{ id: string; kind: string; title: string; value: string }>
  }
  assert.equal(basePreview.readyCount, 1)
  assert.equal(basePreview.items[0].kind, 'attachment')
  assert.equal(basePreview.items[0].title, '太空切水果')

  const enqRes = await fetch(`${base}/api/feishu/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ previewId: basePreview.previewId, selectedIds: [basePreview.items[0].id] }),
  })
  const enqText = await enqRes.text()
  assert.equal(enqRes.status, 200, enqText)
  const enq = JSON.parse(enqText) as { added: number; downloaded: number; startedQueue: boolean; items: string[] }
  assert.equal(enq.added, 1)
  assert.equal(enq.downloaded, 1)
  assert.equal(enq.startedQueue, true)
  assert.deepEqual(enq.items, ['0005'])

  const calls = readFileSync(v4Log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { args: string[]; lines?: string[] })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].args[0], 'queue')
  assert.equal(calls[0].args[1], 'add')
  assert.ok(calls[0].lines?.[0] && existsSync(calls[0].lines[0]))
  assert.deepEqual(calls[1].args, ['queue', 'run', '--detach'])

  // 验证看板立即刷新出中文名「太空切水果」
  const afterSnap = await (await fetch(`${base}/api/snapshot?refresh=1`)).json() as { rows: Array<{ itemId?: string; title: string }> }
  const addedRow = afterSnap.rows.find(r => r.itemId === '0005')
  assert.equal(addedRow?.title, '太空切水果')
})

test('board CLI --detach, --status, and --stop manage background server cleanly', { skip: process.platform === 'win32' }, async (t) => {
  const { library } = makeSandbox(t)
  const env = { ...process.env, CONTENT_RSI_V4_GAMES_DIR: library }
  const runCli = (...args: string[]) => JSON.parse(execFileSync(
    process.execPath,
    ['--experimental-strip-types', join(repo, 'system', 'v4.ts'), 'board', ...args],
    { cwd: repo, env, encoding: 'utf8', timeout: 15_000 },
  )) as Record<string, unknown>

  t.after(() => { try { runCli('--stop') } catch { /* ignore */ } })

  const started = runCli('--host', '127.0.0.1', '--port', '0', '--detach')
  assert.equal(started.running, true)
  assert.ok(typeof started.port === 'number' && started.port > 0)

  const status = runCli('--status')
  assert.equal(status.running, true)
  assert.equal(status.pid, started.pid)

  const health = await fetch(`http://127.0.0.1:${started.port}/api/health`)
  assert.equal(health.status, 200)

  const stopped = runCli('--stop')
  assert.equal(stopped.stopped, true)
  assert.equal(runCli('--status').running, false)
})
