import { useEffect } from 'react'
import { gameRendering, setGameMenu } from '@seedleap/loopit-runtime'

export function useLoopitLayout() {
  useEffect(() => {
    const root = document.documentElement
    // 只请求原生入口。确认是否全屏，以 Runtime 的视口快照为准。
    if (typeof setGameMenu === 'function') {
      void setGameMenu({ items: [{ type: 'fullscreen' }] }).catch(() => {})
    }
    const stop = gameRendering.observeViewport(window, viewport => {
      const { feed, width, height } = viewport
      const feedHeight = Math.round(viewport.getFeedFrame(width, height)?.height ?? height)
      root.toggleAttribute('data-lp-fullscreen', !!feed)
      root.toggleAttribute('data-lp-compact-tools', feedHeight < 740)
      root.style.setProperty('--_lp-feed-height', feedHeight + 'px')
      // 切换过程中确认事件与 resize 可能颠倒。保留原尺寸供 CSS 重新计算。
      for (const side of ['left', 'right', 'bottom'] as const) {
        const property = '--_lp-feed-' + side
        if (!feed) root.style.removeProperty(property)
        else if ('width' in feed) {
          const size = side === 'bottom' ? feed.height : feed.width
          root.style.setProperty(property, 'max(0px, (100% - ' + size + 'px) / 2)')
        } else root.style.setProperty(property, feed[side] * 100 + '%')
      }
    })
    return () => {
      stop()
      root.removeAttribute('data-lp-fullscreen')
      root.removeAttribute('data-lp-compact-tools')
      root.style.removeProperty('--_lp-feed-height')
      for (const side of ['left', 'right', 'bottom']) root.style.removeProperty('--_lp-feed-' + side)
    }
  }, [])
}
