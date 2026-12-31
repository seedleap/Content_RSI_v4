// 全球排行榜玩家资料批量读取：直连 Loopit 公开资料接口，不挂载 useSocial()，
// 避免在浏览器分享页或未登录场景触发平台全屏拦截遮罩。异常、本机或无权限时静默降级。
import { useEffect, useMemo, useState } from 'react'

export type BoardRow = { uid: string; score: number }
export type BoardProfile = { uid: string; nickname: string; avatarUrl: string }

export const PROFILE_BATCH_SIZE = 50
export const PROFILE_CACHE_MS = 10 * 60_000
const PROFILE_MISS_CACHE_MS = 60_000
export const PROFILE_TIMEOUT_MS = 12_000
const MAX_CACHE_ENTRIES = 500
const MAX_UINT64 = '18446744073709551615'
const UINT64_RE = /^[1-9]\d{0,19}$/
const EMPTY_PROFILES: ReadonlyMap<string, BoardProfile> = new Map()

type BridgeAuthInfo = { data?: { token?: unknown; domainname?: unknown; isAnonymous?: unknown } }
export type ProfileAuth = { getAuthInfo(): Promise<BridgeAuthInfo> }

export interface ReadUserProfilesOptions {
  auth?: ProfileAuth
  fetch?: typeof fetch
  signal?: AbortSignal
  projectId?: string
  timeoutMs?: number
  now?: () => number
}

type CacheEntry = { profile: BoardProfile | null; expiresAt: number }
const profileCache = new Map<string, CacheEntry>()

/** 清除资料内存缓存（供测试或切换场景使用）。 */
export function clearBoardProfileCache(): void {
  profileCache.clear()
}

/** 校验合法的非零 uint64 Loopit UID，避免单个非法值导致整批接口报 400。 */
export function isValidLoopitUid(uid: unknown): uid is string {
  if (typeof uid !== 'string') return false
  if (!UINT64_RE.test(uid)) return false
  return uid.length < MAX_UINT64.length || uid <= MAX_UINT64
}

function runtimeBridgeAuth(): ProfileAuth | undefined {
  return (globalThis as typeof globalThis & {
    __LoopitRuntime__?: { exports?: { leapBridgeAuth?: ProfileAuth } }
  }).__LoopitRuntime__?.exports?.leapBridgeAuth
}

function defaultProjectId(): string {
  const raw = (globalThis as typeof globalThis & {
    __ENV__?: { project_id?: unknown }
  }).__ENV__?.project_id
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'default'
}

function resolveProfileEndpoint(domain: string): URL | undefined {
  let base: URL
  try {
    base = new URL(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`)
  } catch {
    return undefined
  }
  const host = base.hostname.toLowerCase()
  if (
    base.protocol !== 'https:'
    || base.username || base.password || base.search || base.hash
    || host === 'invalid' || host.endsWith('.invalid')
    || host === 'localhost' || host.endsWith('.localhost')
  ) {
    return undefined
  }
  return new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}/api/v1/game_state/profiles`)
}

function pruneCache(at: number): void {
  for (const [uid, entry] of profileCache) {
    if (entry.expiresAt <= at) profileCache.delete(uid)
  }
}

function remember(uid: string, profile: BoardProfile | null, expiresAt: number): void {
  if (profileCache.has(uid)) profileCache.delete(uid)
  else if (profileCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = profileCache.keys().next().value
    if (oldest !== undefined) profileCache.delete(oldest)
  }
  profileCache.set(uid, { profile, expiresAt })
}

function snapshotCached(uids: readonly string[], at: number): { found: Map<string, BoardProfile>; missing: string[] } {
  pruneCache(at)
  const found = new Map<string, BoardProfile>()
  const missing: string[] = []
  const seen = new Set<string>()
  for (const raw of uids) {
    if (!isValidLoopitUid(raw) || seen.has(raw)) continue
    seen.add(raw)
    const entry = profileCache.get(raw)
    if (entry && entry.expiresAt > at) {
      if (entry.profile) found.set(raw, entry.profile)
    } else {
      missing.push(raw)
    }
  }
  return { found, missing }
}

/**
 * 批量读取 Loopit 玩家昵称和头像。
 * 自动过滤非法 UID、按 50 个/批拆分、复用 10 分钟内存缓存；
 * 允许分享页匿名游客调用，在 App 外、本机、非 HTTPS 或异常时静默返回已有结果，不抛错、不弹窗。
 */
export async function readUserProfiles(
  uids: readonly string[],
  options: ReadUserProfilesOptions = {},
): Promise<Map<string, BoardProfile>> {
  const now = options.now ?? Date.now
  const { found, missing } = snapshotCached(uids, now())
  if (!missing.length || options.signal?.aborted) return found

  const auth = options.auth ?? runtimeBridgeAuth()
  if (typeof auth?.getAuthInfo !== 'function') return found
  const fetcher = options.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!fetcher) return found

  const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? PROFILE_TIMEOUT_MS))
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(onAbort, timeoutMs)

  try {
    const authInfo = await new Promise<BridgeAuthInfo | undefined>((resolve, reject) => {
      if (controller.signal.aborted) return resolve(undefined)
      const stop = () => resolve(undefined)
      controller.signal.addEventListener('abort', stop, { once: true })
      Promise.resolve().then(() => auth.getAuthInfo()).then(
        value => { controller.signal.removeEventListener('abort', stop); resolve(value) },
        error => { controller.signal.removeEventListener('abort', stop); reject(error) },
      )
    })
    if (controller.signal.aborted) return found
    const data = authInfo?.data
    // 保留匿名游客（isAnonymous === true）：线上分享页游客票据也可读公开榜单资料。
    const token = typeof data?.token === 'string' ? data.token.trim() : ''
    const domain = typeof data?.domainname === 'string' ? data.domainname.trim() : ''
    if (!token || !domain) return found
    const url = resolveProfileEndpoint(domain)
    if (!url) return found

    const projectId = options.projectId?.trim() || defaultProjectId()
    for (let i = 0; i < missing.length; i += PROFILE_BATCH_SIZE) {
      if (controller.signal.aborted) break
      const chunk = missing.slice(i, i + PROFILE_BATCH_SIZE)
      try {
        const response = await fetcher(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Game-ID': projectId,
            'X-Scene': 'Loopit-Sdk',
          },
          body: JSON.stringify({ user_ids: chunk, include_self: false }),
          signal: controller.signal,
        })
        if (!response.ok) continue
        const payload = await response.json() as unknown
        const inner = payload && typeof payload === 'object' && 'data' in payload
          ? (payload as { data?: unknown }).data
          : payload
        const list = inner && typeof inner === 'object'
          ? (inner as { profiles?: unknown }).profiles
          : undefined
        if (!Array.isArray(list)) continue

        const at = now()
        const returned = new Set<string>()
        for (const item of list) {
          if (!item || typeof item !== 'object') continue
          const record = item as { user_id?: unknown; nickname?: unknown; avatar_url?: unknown }
          const rawUid = typeof record.user_id === 'string'
            ? record.user_id.trim()
            : typeof record.user_id === 'number' && Number.isSafeInteger(record.user_id)
              ? String(record.user_id)
              : ''
          if (!isValidLoopitUid(rawUid)) continue
          const nickname = typeof record.nickname === 'string' ? record.nickname.trim() : ''
          const avatarUrl = typeof record.avatar_url === 'string' ? record.avatar_url.trim() : ''
          const profile: BoardProfile = { uid: rawUid, nickname, avatarUrl }
          returned.add(rawUid)
          found.set(rawUid, profile)
          remember(rawUid, profile, at + PROFILE_CACHE_MS)
        }
        for (const uid of chunk) {
          if (!returned.has(uid)) remember(uid, null, at + PROFILE_MISS_CACHE_MS)
        }
      } catch {
        // 单批异常静默跳过，保留其余批次与缓存结果。
      }
    }
    return found
  } catch {
    return found
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 榜单组件使用的 React Hook：按需静默加载玩家昵称和头像，不会弹出登录遮罩。
 * 建议配合榜单弹窗的打开状态传 `{ enabled: open }`，关闭时不发请求。
 */
export function useBoardProfiles(
  uids: readonly string[],
  options?: { enabled?: boolean },
): ReadonlyMap<string, BoardProfile> {
  const enabled = options?.enabled !== false
  const key = useMemo(() => {
    const unique = new Set<string>()
    for (const uid of uids) if (isValidLoopitUid(uid)) unique.add(uid)
    return [...unique].sort().join(',')
  }, [uids])

  const [profiles, setProfiles] = useState<ReadonlyMap<string, BoardProfile>>(() => {
    if (!enabled || !key) return EMPTY_PROFILES
    return snapshotCached(key.split(','), Date.now()).found
  })

  useEffect(() => {
    if (!enabled || !key) {
      setProfiles(prev => (prev.size === 0 ? prev : EMPTY_PROFILES))
      return
    }
    const list = key.split(',')
    const { found, missing } = snapshotCached(list, Date.now())
    if (found.size > 0) setProfiles(found)
    else setProfiles(prev => (prev.size === 0 ? prev : EMPTY_PROFILES))
    if (!missing.length) return
    const controller = new AbortController()
    void readUserProfiles(list, { signal: controller.signal }).then(loaded => {
      if (!controller.signal.aborted) setProfiles(loaded)
    })
    return () => controller.abort()
  }, [enabled, key])

  return profiles
}
