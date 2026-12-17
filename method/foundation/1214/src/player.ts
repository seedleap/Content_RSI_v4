import { useEffect, useState } from 'react'
import { ensureUserId, useSocial, useSocialCurrentUserProfileQuery } from '@seedleap/loopit-runtime'
import { isNativeRoomHost } from './room/managedSession'

// 仅用于展示。保留 emoji 内的连接符，限制长度与 RoomKit 一致。
function displayName(value: unknown) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff\s]+/gu, ' ').trim()
  return Array.from(text).slice(0, 24).join('').trim()
}

// 身份与房间并行准备。账号查询失败时仍可使用房间分配的会话和名字。
export function usePlayer(active: boolean) {
  const social = useSocial()
  const [account, setAccount] = useState<string>()
  const profile = useSocialCurrentUserProfileQuery(social, {
    enabled: active && social.isReady,
    refetchOnWindowFocus: false,
    // 已登录但平台暂时只返回用户 ID 时，最多再读两次。网络失败由 SDK 处理。
    refetchInterval: ({ state }) => {
      if (state.status !== 'success' || !state.data?.user_id || displayName(state.data.nickname)) return false
      return state.dataUpdateCount === 1 ? 1500 : state.dataUpdateCount === 2 ? 4000 : false
    },
  })

  useEffect(() => {
    if (!active || !isNativeRoomHost()) return
    let current = true
    void ensureUserId().then(id => {
      if (current) setAccount(id || undefined)
    }).catch(() => {}) // 资料接口本身也会返回当前用户 ID。
    return () => { current = false }
  }, [active])

  const data = profile.data
  const mismatch = account && data?.user_id && data.user_id !== account
  return { userId: account || data?.user_id, nickname: mismatch ? '' : displayName(data?.nickname) }
}
