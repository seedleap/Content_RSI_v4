import { copyText, getCurrentProjectShareUrl, openGameSharePanel } from '@seedleap/loopit-runtime'

// 按需引用。没有文件引用它时不会进成品，也不会调用 App。其余 App 能力直接用 Runtime，见 guides/bridge.md。
const unsupported = new Set(['NOT_SUPPORTED', 'UNKNOWN_MODULE', 'UNKNOWN_ACTION', 'VERSION_MISMATCH', 'NO_BRIDGE_VERSION'])

/**
 * 在玩家点击时打开 App 的分享面板。旧 App 和浏览器没有面板，改为复制作品链接，确认和“已复制”提示由 Runtime 显示。
 * 不会抛错。opened 只表示面板已打开，不代表玩家分享了，不能据此发奖。
 */
export async function shareGame(): Promise<'opened' | 'copied' | 'none'> {
  try {
    await openGameSharePanel()
    return 'opened'
  } catch (error) {
    const { code = '', details } = (error ?? {}) as { code?: string; details?: { reason?: string } }
    // App 给出原因的不再补一次复制，如正在打开别的面板。游客由 App 弹出登录。
    if (!unsupported.has(code) && (code !== 'NOT_AVAILABLE' || details?.reason)) return 'none'
    const url = getCurrentProjectShareUrl()
    return url && await copyText(url) ? 'copied' : 'none'
  }
}
