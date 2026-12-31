// 全球排行榜服务端读取：复用底座自带的 /api/base/board（Dock base_score_v1 排序索引），
// 按房间独立做 60 秒单飞缓存、8 秒超时和失败兜底。不在 tick()/step() 或定时器里调用。
import type { DockServer } from './room/dock.js'
import { createReadCache } from './room/persist.js'

export type BoardRow = { uid: string; score: number }

export const BOARD_CACHE_MS = 60_000
export const BOARD_REQUEST_MS = 8_000
const MIN_CACHE_MS = 15_000
const MAX_LIMIT = 50
const DEFAULT_LIMIT = 20

export interface BoardReaderOptions {
  /** Dock 读榜路由，默认 /api/base/board。 */
  path?: string
  /** 单飞缓存时长（毫秒），默认 60 秒，下限 15 秒。 */
  ttlMs?: number
  /** 单次读榜超时（毫秒），默认 8 秒。 */
  timeoutMs?: number
  /** 测试注入时钟。 */
  now?: () => number
  /** 读取失败时的可选回调；read() 本身不抛错。 */
  onError?: (error: unknown) => void
}

export interface BoardReader {
  /** 读前 limit 条（1~50，默认 20）。不抛错，异常时返回最近一次成功结果。 */
  read(dock: DockServer | undefined, limit?: number): Promise<BoardRow[]>
  /** 同步取最近一次成功读到的榜，不触发任何网络请求。 */
  latest(limit?: number): BoardRow[]
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)))
}

function parseRows(raw: unknown, limit: number): BoardRow[] {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid leaderboard payload')
  const list = (raw as { rows?: unknown }).rows
  if (!Array.isArray(list)) throw new Error('Missing leaderboard rows')
  const rows: BoardRow[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const uid = typeof (item as { uid?: unknown }).uid === 'string' ? (item as { uid: string }).uid.trim() : ''
    const score = Number((item as { score?: unknown }).score)
    if (!uid || !Number.isFinite(score)) continue
    rows.push({ uid, score })
    if (rows.length >= limit) break
  }
  return rows
}

const cloneRows = (rows: readonly BoardRow[]): BoardRow[] => rows.map(row => ({ uid: row.uid, score: row.score }))

/** 每间房创建一个实例，避免生产与预览沙箱共用缓存。 */
export function createBoardReader(options: BoardReaderOptions = {}): BoardReader {
  const path = options.path ?? '/api/base/board'
  const ttlMs = Math.max(MIN_CACHE_MS, Math.floor(options.ttlMs ?? BOARD_CACHE_MS))
  const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? BOARD_REQUEST_MS))
  const cache = createReadCache<BoardRow[]>(ttlMs, options.now)
  const last = new Map<number, BoardRow[]>()

  async function fetchOnce(dock: DockServer, limit: number): Promise<BoardRow[]> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // 不传 uid，以房间身份读取公开榜：正式房、游客房和预览沙箱都可用。
      const raw = await Promise.race([
        dock.query(path, { query: { limit: String(limit) } }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Leaderboard request timed out')), timeoutMs)
        }),
      ])
      const rows = parseRows(raw, limit)
      last.set(limit, rows)
      return rows
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async read(dock, limit) {
      const size = clampLimit(limit)
      if (!dock?.available) return cloneRows(last.get(size) ?? [])
      try {
        return cloneRows(await cache.get(String(size), () => fetchOnce(dock, size)))
      } catch (error) {
        try { options.onError?.(error) } catch { /* 回调异常不影响兜底 */ }
        return cloneRows(last.get(size) ?? [])
      }
    },
    latest(limit) {
      return cloneRows(last.get(clampLimit(limit)) ?? [])
    },
  }
}
