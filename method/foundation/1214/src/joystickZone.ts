type Bounds = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>
type Point = Pick<PointerEvent, 'clientX' | 'clientY'>
export type JoystickZone = (start: Point & Pick<PointerEvent, 'button'>) => Point | null

// 只在按下时检测。使用可见底盘的视口坐标，Canvas 游戏可以提供同一坐标系的绘制区域。
export function createJoystickZone(
  base: Element | (() => Bounds),
  { padding = 8 }: { padding?: number } = {},
): JoystickZone {
  const extra = Number.isFinite(padding) ? Math.max(0, padding) : 0
  return start => {
    if (start.button !== 0) return null
    const b = typeof base === 'function' ? base() : base.getBoundingClientRect()
    const radius = Math.min(b.width, b.height) / 2
    if (!(radius > 0)) return null
    const clientX = b.left + b.width / 2
    const clientY = b.top + b.height / 2
    return Math.hypot(start.clientX - clientX, start.clientY - clientY) <= radius + extra
      ? { clientX, clientY } : null
  }
}
