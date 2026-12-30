// 精简只读状态汇聚：读取 V4 队列、作品档案、封面与本地标题对照，口径与 system/cli.ts 一致。
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { defaultMax } from '../queue/ramp.ts'
import { openStore, unfinished, type Config, type Item, type Memory, type Pause, type Wait } from '../queue/store.ts'
import { videoKey, videoLink } from '../review/link.ts'
import type { Receipt } from '../release/index.ts'
import { validGame } from '../workshop/files.ts'
import type { Game } from '../workshop/ledger.ts'
import { writer } from '../workshop/progress.ts'

export type Bucket = 'live' | 'active' | 'queued' | 'issue' | 'other'

export type Row = {
  key: string
  itemId?: string
  gameId?: string
  batchId: string
  addedAt?: string
  updatedAt?: string
  bucket: Bucket
  stage: string
  title: string
  sourceTitle?: string
  sourceUrl?: string
  shareUrl?: string
  coverUrl?: string
  description?: string
  minutes?: number
  stale?: boolean
  nextAt?: string
  problem?: string
}

export type BatchSummary = {
  id: string
  name: string
  subName?: string
  at: number
  addedAt?: string
  recent: boolean
  total: number
  counts: Record<Bucket, number>
}

export type AlertItem = {
  level: 'warn' | 'error'
  lane: string
  text: string
  nextAt?: string
}

export type BoardSnapshot = {
  at: string
  queue: {
    running: boolean
    paused?: Pause
    makingCount: number
    waitingCount: number
    submittedToday: number
    alerts: AlertItem[]
  }
  totals: Record<Bucket, number> & { total: number }
  batches: BatchSummary[]
  rows: Row[]
}

const defaults = (): Config => ({
  max: defaultMax,
  publish: 5,
  draw: 6,
  daily: null,
  memory: 32,
  load: availableParallelism(),
})

const DIGEST_RE = /^[a-f0-9]{64}$/
const QUIET_MS = 3 * 3600 * 1000
const RECENT_MS = 3 * 86400 * 1000
const TROUBLE_ZH: Record<string, string> = {
  limit: '用量到顶或限流',
  network: '网络连接异常',
  overload: '上游服务异常',
  auth: '登录或授权失效',
}

function readJsonSafe<T>(file: string): T | undefined {
  for (let i = 0; i < 3; i++) {
    try {
      if (!existsSync(file)) return undefined
      return JSON.parse(readFileSync(file, 'utf8')) as T
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      if (i === 2) return undefined
    }
  }
  return undefined
}

function readJsonLines(file: string): Record<string, unknown>[] {
  try {
    if (!existsSync(file)) return []
    const out: Record<string, unknown>[] = []
    for (const line of readFileSync(file, 'utf8').split('\n').slice(0, -1)) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line) as Record<string, unknown>) } catch { /* ignore */ }
    }
    return out
  } catch {
    return []
  }
}

export function normalizeUrl(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return undefined
  const parsed = URL.parse(trimmed)
  return parsed ? (videoLink(parsed) ?? parsed.href) : undefined
}

export function keyOfUrl(raw?: string): string | undefined {
  return raw ? videoKey(raw.trim()) : undefined
}

export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++ }
        else inQuotes = false
      } else field += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\r') { if (clean[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = '' }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else field += ch
  }
  if (field.length || row.length) { row.push(field); rows.push(row) }
  return rows.filter(r => r.some(c => c.trim() !== ''))
}

type TitleMeta = { title: string; batchLabel?: string }

function loadLocalTitles(baseDir: string) {
  const byItem = new Map<string, TitleMeta>()
  const byPath = new Map<string, TitleMeta>()
  const byVideoKey = new Map<string, TitleMeta>()
  const topicsDir = join(baseDir, '选题')
  if (!existsSync(topicsDir)) return { byItem, byPath, byVideoKey }

  const parseFile = (file: string, batchLabel?: string) => {
    try {
      const table = parseCsv(readFileSync(file, 'utf8'))
      if (table.length < 2) return
      const head = table[0].map(h => h.trim())
      const get = (cols: string[], names: string[]) => {
        for (const n of names) {
          const i = head.indexOf(n)
          if (i >= 0 && cols[i]?.trim()) return cols[i].trim()
        }
        return undefined
      }
      for (const cols of table.slice(1)) {
        const title = get(cols, ['名称', '原作名称', '标题'])
        if (!title) continue
        const meta: TitleMeta = { title, batchLabel }
        const item = get(cols, ['队列编号', '队列条目'])
        if (item) byItem.set(item.padStart(4, '0'), meta)
        const vpath = get(cols, ['视频路径', '素材库原片'])
        if (vpath) byPath.set(vpath, meta)
        const vk = keyOfUrl(get(cols, ['视频链接', 'B站视频', '链接']))
        if (vk && !byVideoKey.has(vk)) byVideoKey.set(vk, meta)
      }
    } catch { /* ignore */ }
  }

  for (const dirent of readdirSync(topicsDir, { withFileTypes: true })) {
    if (!dirent.isDirectory() || !dirent.name.startsWith('飞书-')) continue
    const dir = join(topicsDir, dirent.name)
    const label = readJsonSafe<{ title?: string }>(join(dir, 'meta.json'))?.title
      ?? (dirent.name.includes('-P0') ? '飞书 · P0' : dirent.name.replace(/^飞书-/, '').slice(0, 16))
    for (const f of ['生产清单.csv', 'P0发布与回填.csv']) {
      if (existsSync(join(dir, f))) parseFile(join(dir, f), label)
    }
  }
  if (existsSync(join(topicsDir, '选题库.csv'))) parseFile(join(topicsDir, '选题库.csv'))

  return { byItem, byPath, byVideoKey }
}

function loadMaterialTitles(baseDir: string): Map<string, string> {
  const map = new Map<string, string>()
  const dir = join(baseDir, '.Content_RSI_v4', 'materials')
  if (!existsSync(dir)) return map
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const m = readJsonSafe<{ title?: string; input?: string }>(join(dir, entry.name, 'material.json'))
    if (m?.title) {
      map.set(entry.name, m.title)
      const vk = keyOfUrl(m.input)
      if (vk && !map.has(vk)) map.set(vk, m.title)
    }
  }
  return map
}

function latestReceipt(dir: string, target: 'staging' | 'prod'): Receipt | undefined {
  const r = readJsonSafe<Receipt>(join(dir, 'releases', target + '.json'))
  if (r) return r
  if (readJsonLines(join(dir, 'releases.jsonl')).some(e => e.target === target && e.status !== 'failed')) {
    return {
      gameId: basename(dir),
      releaseId: 'missing',
      target,
      profile: '',
      runId: '',
      methodId: '',
      digest: '',
      status: 'unknown',
      step: '缺少最新回执',
      checkedAt: '',
    }
  }
  return undefined
}

export function resolveCoverFile(library: string, gameId: string): string | undefined {
  if (!validGame.test(gameId)) return undefined
  const baseRoot = resolve(library)
  const dir = resolve(baseRoot, gameId)
  if (!dir.startsWith(baseRoot + sep) || !existsSync(dir)) return undefined
  const pin = readJsonSafe<{ digest?: string }>(join(dir, 'releases', 'cover.json'))
  const prod = readJsonSafe<Receipt>(join(dir, 'releases', 'prod.json'))
  const staging = readJsonSafe<Receipt>(join(dir, 'releases', 'staging.json'))
  const digest = pin?.digest ?? prod?.coverDigest ?? staging?.coverDigest
  if (!digest || !DIGEST_RE.test(digest)) return undefined
  const coversDir = resolve(dir, 'releases', 'covers')
  const png = resolve(coversDir, digest + '.png')
  if (png.startsWith(coversDir + sep) && lstatSync(png, { throwIfNoEntry: false })?.isFile()) return png
  const bare = resolve(coversDir, digest)
  if (bare.startsWith(coversDir + sep) && lstatSync(bare, { throwIfNoEntry: false })?.isFile()) return bare
  return undefined
}

type LoadedGame = {
  game: Game
  prod?: Receipt
  staging?: Receipt
  publication?: 'live' | 'staging-live' | 'incomplete' | 'local-only'
  shareUrl?: string
  coverDigest?: string
  hasCover: boolean
  listingTitle?: string
  listingDesc?: string
  refTitle?: string
  pid?: number
  lastAction?: string
  resumed: boolean
}

function loadGame(library: string, gameId: string): LoadedGame | undefined {
  const dir = join(library, gameId)
  const g = readJsonSafe<Game>(join(dir, 'game.json'))
  if (!g) return undefined
  const staging = latestReceipt(dir, 'staging')
  const prod = latestReceipt(dir, 'prod')
  const pin = readJsonSafe<{ digest?: string }>(join(dir, 'releases', 'cover.json'))
  const coverDigest = pin?.digest ?? staging?.coverDigest ?? prod?.coverDigest

  const current = g.current
  let publication: LoadedGame['publication']
  if (!staging && !prod) publication = current ? 'local-only' : undefined
  else {
    const testOnly = g.stagingOnly === true && !prod
    const active = prod && !staging ? [prod] : testOnly ? [staging] : [staging, prod]
    const same = !!current && active.every(r =>
      r && r.status === 'live' && r.step === 'release-status'
      && (r.coverDigest ?? undefined) === coverDigest
      && r.digest === current.digest && r.runId === current.runId && r.methodId === current.methodId
    )
    publication = same ? (testOnly ? 'staging-live' : 'live') : 'incomplete'
  }

  // 不拆分测试号和正式号：优先取正式号公开链接，否则回退测试号公开链接
  const chosen = (prod?.status === 'live' && prod.projectId ? prod : undefined)
    ?? (staging?.status === 'live' && staging.projectId ? staging : undefined)
  const shareUrl = chosen ? 'https://share.loopit.me/game/' + encodeURIComponent(chosen.projectId!) : undefined

  const listing = readJsonSafe<{ title?: string; description?: string }>(join(dir, 'current', 'release.en.json'))
  const ref = readJsonSafe<{ title?: string }>(join(dir, 'reference.json'))
  const coversDir = join(dir, 'releases', 'covers')
  const hasCover = !!coverDigest && DIGEST_RE.test(coverDigest)
    && (existsSync(join(coversDir, coverDigest + '.png')) || existsSync(join(coversDir, coverDigest)))
  const runs = readJsonLines(join(dir, 'runs.jsonl'))

  return {
    game: g,
    prod,
    staging,
    publication,
    shareUrl,
    coverDigest,
    hasCover,
    listingTitle: listing?.title,
    listingDesc: listing?.description,
    refTitle: ref?.title,
    pid: writer(dir),
    lastAction: runs.at(-1)?.action as string | undefined,
    resumed: runs.some(r => r.action === 'resumed'),
  }
}

function classify(item: Item | undefined, loaded: LoadedGame | undefined): { bucket: Bucket; stage: string } {
  const g = loaded?.game
  const st = item?.state
  if (loaded && (loaded.publication === 'live' || loaded.publication === 'staging-live')) return { bucket: 'live', stage: '已上线' }
  if (st === 'live' || st === 'staged') return { bucket: 'issue', stage: '回执不一致' }
  if (st === 'dropped') return { bucket: 'other', stage: '已移出' }
  if (st === 'done') return { bucket: 'other', stage: '仅本地' }
  if (st === 'preparing') return { bucket: 'active', stage: '备素材' }
  if (st === 'covering') return { bucket: 'active', stage: '画封面' }
  if (st === 'publishing') return item?.publish?.stuck || item?.publish?.fails ? { bucket: 'issue', stage: '发布异常' } : { bucket: 'active', stage: '发布中' }
  if (st === 'signed') return item?.publish?.stuck || item?.publish?.fails || item?.publish?.tries ? { bucket: 'issue', stage: '发布异常' } : { bucket: 'active', stage: '待发布' }
  if (st === 'waiting') return { bucket: 'queued', stage: g ? '待续办' : '排队中' }
  if (st === 'retry') return { bucket: 'queued', stage: '待续办' }
  if (st === 'held') return { bucket: 'issue', stage: item?.publish ? '发布异常' : '待人工' }
  if (st === 'failed') return { bucket: 'issue', stage: !g && String(item?.problem ?? '').startsWith('测评无法观看') ? '素材失败' : '制作失败' }

  if (st === 'starting' || st === 'making' || (!item && loaded?.pid !== undefined)) {
    if (!g) return { bucket: 'active', stage: '建档中' }
    const rep = g.run.repairs ?? 0
    if (g.status === 'checking') return { bucket: 'active', stage: rep > 0 ? `复验中 #${rep}` : '验收中' }
    if (g.status === 'integrating') return { bucket: 'active', stage: loaded?.lastAction === 'blind' ? '盲玩中' : rep > 0 ? `返修中 #${rep}` : '接入底座' }
    if (g.status === 'prototype') return { bucket: 'active', stage: '原型完成' }
    if (g.status === 'creating') return { bucket: 'active', stage: '首轮制作' }
    if (g.status === 'ready') return { bucket: 'active', stage: '待发布' }
    return { bucket: 'active', stage: loaded?.resumed ? '续办中' : '制作中' }
  }

  if (!item && loaded && g) {
    if (loaded.publication === 'incomplete') return { bucket: 'issue', stage: '发布异常' }
    if (loaded.publication === 'local-only') return g.localOnly !== false ? { bucket: 'other', stage: '仅本地' } : { bucket: 'issue', stage: '待人工' }
    return g.status === 'failed' ? { bucket: 'issue', stage: '制作失败' } : { bucket: 'queued', stage: '待续办' }
  }
  return { bucket: 'issue', stage: '未知' }
}

function isoOf(v?: number | string) {
  if (v === undefined || v === null || v === '') return undefined
  return typeof v === 'number' ? new Date(v).toISOString() : v
}

function buildAlerts(running: boolean, paused: Pause | undefined, memory: Memory | undefined, pendingCount: number): AlertItem[] {
  const alerts: AlertItem[] = []
  if (!running && pendingCount > 0) alerts.push({ level: 'error', lane: '队列', text: `队列未运行，尚有 ${pendingCount} 款待处理` })
  if (paused) alerts.push({ level: paused.kind === 'user' ? 'warn' : 'error', lane: '暂停', text: paused.reason })
  if (memory?.waits) {
    for (const [k, w] of Object.entries(memory.waits) as [string, Wait][]) {
      alerts.push({ level: w.nextAt ? 'warn' : 'error', lane: '制作暂停', text: `${TROUBLE_ZH[k] ?? k}：${w.reason}`, nextAt: isoOf(w.nextAt) })
    }
  }
  if (memory?.slots) {
    const list = Object.entries(memory.slots)
    if (list.length) {
      alerts.push({ level: 'warn', lane: '槽位冷却', text: `${list.length} 个槽位限额冷却中`, nextAt: isoOf(Math.min(...list.map(([, v]) => v.nextAt))) })
    }
  }
  if (memory?.cover) alerts.push({ level: memory.cover.nextAt ? 'warn' : 'error', lane: '封面暂停', text: memory.cover.reason, nextAt: isoOf(memory.cover.nextAt) })
  if (memory?.outage) alerts.push({ level: memory.outage.login ? 'error' : 'warn', lane: '发布暂停', text: memory.outage.reason, nextAt: memory.outage.login ? undefined : isoOf(memory.outage.nextAt) })
  if (memory?.sites) {
    for (const [site, s] of Object.entries(memory.sites)) {
      alerts.push({ level: 'warn', lane: '素材暂缓', text: `${site}：${s.reason}`, nextAt: isoOf(s.nextAt) })
    }
  }
  return alerts
}

function beijingDay(ts: number) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function beijingShort(iso?: string) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms + 8 * 3600 * 1000)
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

const emptyCounts = (): Record<Bucket, number> => ({ live: 0, active: 0, queued: 0, issue: 0, other: 0 })

export function knownQueueInputs(library: string) {
  const active = { urls: new Set<string>(), keys: new Set<string>(), files: new Set<string>() }
  const done = { urls: new Set<string>(), keys: new Set<string>(), files: new Set<string>() }
  const record = (bucket: typeof active, raw?: string) => {
    if (!raw) return
    const norm = normalizeUrl(raw)
    if (norm) {
      bucket.urls.add(norm)
      const vk = keyOfUrl(norm)
      if (vk) bucket.keys.add(vk)
    } else {
      bucket.files.add(basename(raw).toLowerCase())
    }
  }
  const itemsDir = join(library, '.queue', 'items')
  if (existsSync(itemsDir)) {
    for (const name of readdirSync(itemsDir).filter(f => f.endsWith('.json'))) {
      const it = readJsonSafe<Item>(join(itemsDir, name))
      if (!it) continue
      if (unfinished(it)) record(active, it.input)
      else if (it.state === 'live' || it.state === 'staged' || it.state === 'done') record(done, it.input)
    }
  }
  if (existsSync(library)) {
    for (const dirent of readdirSync(library, { withFileTypes: true })) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
      const g = readJsonSafe<Game>(join(library, dirent.name, 'game.json'))
      if (!g || g.status !== 'ready') continue
      record(done, g.material?.url || g.url)
    }
  }
  return { active, done }
}

export function buildSnapshot(library: string): BoardSnapshot {
  const baseDir = dirname(library)
  const store = openStore(library, defaults())
  const nowMs = Date.now()

  const items: Item[] = []
  const itemsDir = join(library, '.queue', 'items')
  if (existsSync(itemsDir)) {
    for (const name of readdirSync(itemsDir).filter(f => f.endsWith('.json')).sort()) {
      const it = readJsonSafe<Item>(join(itemsDir, name))
      if (it) items.push(it)
    }
  }

  const games = new Map<string, LoadedGame>()
  if (existsSync(library)) {
    for (const dirent of readdirSync(library, { withFileTypes: true })) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
      if (!existsSync(join(library, dirent.name, 'game.json'))) continue
      const loaded = loadGame(library, dirent.name)
      if (loaded) games.set(dirent.name, loaded)
    }
  }

  const localTitles = loadLocalTitles(baseDir)
  const matTitles = loadMaterialTitles(baseDir)

  const groupItems = new Map<string, Item[]>()
  for (const item of items) {
    const k = item.addedAt || 'unknown'
    const arr = groupItems.get(k) ?? []
    arr.push(item)
    groupItems.set(k, arr)
  }

  const usedGames = new Set<string>()
  const rows: Row[] = []
  const batches: BatchSummary[] = []

  for (const [addedAt, group] of [...groupItems.entries()].sort((a, b) => Date.parse(b[0]) - Date.parse(a[0]))) {
    group.sort((a, b) => a.id.localeCompare(b.id))
    const first = group[0].id
    const last = group[group.length - 1].id
    const batchId = `q-${first}-${last}`
    const counts = emptyCounts()
    const labelHits = new Map<string, number>()

    for (const item of group) {
      const rawGame = item.gameId ? games.get(item.gameId) : undefined
      const loaded = rawGame && (!rawGame.game.queue || rawGame.game.queue === item.id) ? rawGame : undefined
      if (loaded) usedGames.add(loaded.game.gameId)

      const { bucket, stage } = classify(item, loaded)
      counts[bucket]++

      const g = loaded?.game
      const vk = keyOfUrl(item.input)
      const meta = localTitles.byItem.get(item.id) ?? localTitles.byPath.get(item.input) ?? (vk ? localTitles.byVideoKey.get(vk) : undefined)
      if (meta?.batchLabel) labelHits.set(meta.batchLabel, (labelHits.get(meta.batchLabel) ?? 0) + 1)

      const sourceUrl = normalizeUrl(item.input) ?? normalizeUrl(g?.material?.url) ?? normalizeUrl(g?.url)
      const matTitle = (item.material ? matTitles.get(item.material) : undefined)
        ?? (g?.material?.id ? matTitles.get(g.material.id) : undefined)
        ?? (sourceUrl && keyOfUrl(sourceUrl) ? matTitles.get(keyOfUrl(sourceUrl)!) : undefined)
      const sourceTitle = meta?.title ?? loaded?.refTitle ?? matTitle
      const fallback = !sourceUrl && item.input ? basename(item.input) : undefined
      const title = loaded?.listingTitle || sourceTitle || fallback || g?.gameId || `条目 ${item.id}`

      const updatedAt = g?.updatedAt ?? item.addedAt
      const startedMs = item.startedAt ?? (g ? Date.parse(g.createdAt) : undefined)
      const isRunning = bucket === 'active' && (item.state === 'making' || item.state === 'starting' || item.state === 'preparing')
      const minutes = isRunning && startedMs ? Math.max(0, Math.round((nowMs - startedMs) / 60000)) : undefined
      const stale = isRunning && g ? nowMs - Date.parse(g.updatedAt) > QUIET_MS : false
      const problem = item.problem || g?.problem
        || (loaded?.prod?.status === 'unknown' ? loaded.prod.diagnostic?.detail : undefined)
        || (loaded?.staging?.status === 'unknown' ? loaded.staging.diagnostic?.detail : undefined)

      rows.push({
        key: `item:${item.id}`,
        itemId: item.id,
        gameId: g?.gameId,
        batchId,
        addedAt,
        updatedAt,
        bucket,
        stage,
        title,
        sourceTitle: sourceTitle && sourceTitle !== title ? sourceTitle : undefined,
        sourceUrl,
        shareUrl: loaded?.shareUrl,
        coverUrl: loaded?.hasCover && g ? `/api/cover/${encodeURIComponent(g.gameId)}?v=${loaded.coverDigest!.slice(0, 8)}` : undefined,
        description: loaded?.listingDesc,
        minutes,
        stale,
        nextAt: item.nextAt && item.nextAt > nowMs ? new Date(item.nextAt).toISOString() : undefined,
        problem,
      })
    }

    const bestLabel = [...labelHits.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    const atMs = Date.parse(addedAt) || 0
    batches.push({
      id: batchId,
      name: first === last ? `条目 ${first}` : `条目 ${first}-${last}`,
      subName: bestLabel ? `${bestLabel} · ${beijingShort(addedAt)}` : `${beijingShort(addedAt)} 入队`,
      at: atMs,
      addedAt,
      recent: nowMs - atMs < RECENT_MS || counts.active + counts.queued + counts.issue > 0,
      total: group.length,
      counts,
    })
  }

  const standalone = [...games.values()]
    .filter(l => !usedGames.has(l.game.gameId))
    .sort((a, b) => Date.parse(b.game.updatedAt) - Date.parse(a.game.updatedAt))
  if (standalone.length) {
    const counts = emptyCounts()
    for (const loaded of standalone) {
      const g = loaded.game
      const { bucket, stage } = classify(undefined, loaded)
      counts[bucket]++
      const sourceUrl = normalizeUrl(g.material?.url) ?? normalizeUrl(g.url)
      const vk = keyOfUrl(sourceUrl)
      const sourceTitle = (vk ? localTitles.byVideoKey.get(vk)?.title : undefined) ?? loaded.refTitle ?? (vk ? matTitles.get(vk) : undefined)
      const title = loaded.listingTitle || sourceTitle || g.gameId
      const isRunning = bucket === 'active'
      rows.push({
        key: `game:${g.gameId}`,
        gameId: g.gameId,
        batchId: 'standalone',
        addedAt: g.createdAt,
        updatedAt: g.updatedAt,
        bucket,
        stage,
        title,
        sourceTitle: sourceTitle && sourceTitle !== title ? sourceTitle : undefined,
        sourceUrl,
        shareUrl: loaded.shareUrl,
        coverUrl: loaded.hasCover ? `/api/cover/${encodeURIComponent(g.gameId)}?v=${loaded.coverDigest!.slice(0, 8)}` : undefined,
        description: loaded.listingDesc,
        minutes: isRunning ? Math.max(0, Math.round((nowMs - Date.parse(g.createdAt)) / 60000)) : undefined,
        stale: isRunning && nowMs - Date.parse(g.updatedAt) > QUIET_MS,
        problem: g.problem,
      })
    }
    batches.push({
      id: 'standalone',
      name: '非队列作品',
      subName: '手动单作与历史',
      at: 0,
      recent: false,
      total: standalone.length,
      counts,
    })
  }

  const totals = { ...emptyCounts(), total: rows.length }
  for (const r of rows) totals[r.bucket]++

  const qPid = writer(store.dir)
  const paused = store.paused()
  const memory = store.memory()
  const today = beijingDay(nowMs)
  const makingCount = items.filter(i => i.state === 'making' || i.state === 'starting').length
  const waitingCount = items.filter(i => i.state === 'waiting' || i.state === 'retry' || i.state === 'preparing').length
  const pendingCount = items.filter(unfinished).length
  const submittedToday = items.filter(i => i.publish?.day === today || (i.signedAt && beijingDay(i.signedAt) === today && i.state === 'live')).length

  return {
    at: new Date(nowMs).toISOString(),
    queue: {
      running: !!qPid,
      paused,
      makingCount,
      waitingCount,
      submittedToday,
      alerts: buildAlerts(!!qPid, paused, memory, pendingCount),
    },
    totals,
    batches,
    rows,
  }
}
