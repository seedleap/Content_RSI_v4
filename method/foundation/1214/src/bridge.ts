import { copyText, getCurrentProjectShareUrl, openGameSharePanel } from '@seedleap/loopit-runtime'

// 底座只在浏览器分享页的邀请按钮里用它，App 里不会自动调用。其余 App 能力直接用 Runtime，见 guides/bridge.md。
const unsupported = new Set(['NOT_SUPPORTED', 'UNKNOWN_MODULE', 'UNKNOWN_ACTION', 'VERSION_MISMATCH', 'NO_BRIDGE_VERSION'])

// 作品的分享页会把网址参数原样交给游戏，所以房间参数接在作品链接上，好友打开就进同一间。
// 不能直接分享 game.shareUrl：浏览器里它是 iframe 自己的地址，不是分享页。
export function shareLink(room?: string) {
  const link = getCurrentProjectShareUrl()
  if (!link || !room) return link
  const from = new URL(room, location.href).searchParams, url = new URL(link)
  const endpoint = from.get('endpoint'), roomId = from.get('roomId')
  if (!endpoint || !roomId) return link
  url.searchParams.set('endpoint', endpoint)
  url.searchParams.set('roomId', roomId)
  return url.href
}

/**
 * 在玩家点击时打开 App 的分享面板。旧 App 和浏览器没有面板，改为复制作品链接，确认和“已复制”提示由 Runtime 显示。
 * 不传参数是普通作品链接，打开后随机匹配。传 game.shareUrl 时复制的链接带上当前房间，好友直接同房。
 * 不会抛错。opened 只表示面板已打开，不代表玩家分享了，不能据此发奖。
 */
export async function shareGame(room?: string): Promise<'opened' | 'copied' | 'none'> {
  try {
    await openGameSharePanel()
    return 'opened'
  } catch (error) {
    const { code = '', details } = (error ?? {}) as { code?: string; details?: { reason?: string } }
    // App 给出原因的不再补一次复制，如正在打开别的面板。游客由 App 弹出登录。
    if (!unsupported.has(code) && (code !== 'NOT_AVAILABLE' || details?.reason)) return 'none'
    const url = shareLink(room)
    return url && await copyText(url) ? 'copied' : 'none'
  }
}
