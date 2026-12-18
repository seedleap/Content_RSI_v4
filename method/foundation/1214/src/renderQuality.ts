// 底座统一画面清晰度。入口 main.tsx 最先导入，作品代码运行前生效。
// 按设备原生像素比渲染，低于 2 按 2，高于 3 按 3，区间内保留原值。WebGL 一律开启抗锯齿。
// three.js（含 R3F、scene3d）和 Babylon 的像素比在引擎内固定为这个倍率，作品自己封顶、
// 降档或关闭抗锯齿都不生效。其他画布读取 window.devicePixelRatio，它已是这个倍率。

export const MIN_RENDER_SCALE = 2
export const MAX_RENDER_SCALE = 3

export function clampRenderScale(native: number) {
  const ratio = Number.isFinite(native) && native > 0 ? native : 1
  return Math.min(MAX_RENDER_SCALE, Math.max(MIN_RENDER_SCALE, ratio))
}

const installed = Symbol.for('loopit.renderScale')
type Host = typeof globalThis & { [installed]?: () => number }

type ThreeRenderer = {
  isWebGLRenderer?: boolean
  getPixelRatio(): number
  setPixelRatio(value?: number): void
  setSize(width: number, height: number, updateStyle?: boolean): void
  setDrawingBufferSize(width: number, height: number, pixelRatio: number): void
}

const webgl = new Set(['webgl', 'webgl2', 'experimental-webgl'])

// 引擎在构造函数里给实例赋值的字段，经 Object.prototype 上的同名设值器认领。
// 不是目标引擎的对象照常得到普通属性，读取未赋值的字段仍是 undefined。
function claim(name: string, own: (target: object, value: unknown) => PropertyDescriptor | undefined) {
  Object.defineProperty(Object.prototype, name, {
    configurable: true,
    get: () => undefined,
    set(this: object, value: unknown) {
      Object.defineProperty(this, name, own(this, value) ?? { value, writable: true, enumerable: true, configurable: true })
    },
  })
}

export function installRenderQuality(host: Host = globalThis): () => number {
  const existing = host[installed]
  if (existing) return existing
  const descriptor = Object.getOwnPropertyDescriptor(host, 'devicePixelRatio') ??
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(host) ?? {}, 'devicePixelRatio')
  const native = () => Number(descriptor?.get ? descriptor.get.call(host) : descriptor?.value)
  const scale = () => clampRenderScale(native())
  Object.defineProperty(host, installed, { value: scale })
  if (!descriptor) return scale

  // 2D 画布、Pixi、Phaser 和手写渲染都从这里取倍率。宿主不允许改写时，下面的引擎强制仍然生效。
  try {
    Object.defineProperty(host, 'devicePixelRatio', { configurable: true, enumerable: true, get: scale, set() {} })
  } catch {}

  // 抗锯齿只能在创建 WebGL 上下文时决定，这里统一打开。
  for (const Canvas of [host.HTMLCanvasElement, host.OffscreenCanvas]) {
    const proto = Canvas?.prototype as { getContext?: (...args: unknown[]) => unknown } | undefined
    const getContext = proto?.getContext
    if (!proto || typeof getContext !== 'function') continue
    proto.getContext = function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === 'string' && webgl.has(args[0])) {
        args[1] = { ...(args[1] && typeof args[1] === 'object' ? args[1] : {}), antialias: true }
      }
      return getContext.apply(this, args)
    }
  }

  // three.js 在构造函数里逐个赋值 setPixelRatio、setSize 等方法，用到的倍率只存在闭包里。
  // 认领 setPixelRatio 后，构造结束再包装尺寸方法并套用倍率，原生像素比变化时随下一次 setSize 更新。
  const later = typeof host.queueMicrotask === 'function'
    ? host.queueMicrotask.bind(host)
    : (task: () => void) => { void Promise.resolve().then(task) }
  claim('setPixelRatio', (target, value) => {
    const renderer = target as ThreeRenderer
    if (renderer.isWebGLRenderer !== true || typeof value !== 'function') return
    const setRatio = value as ThreeRenderer['setPixelRatio']
    const sync = (r: ThreeRenderer) => {
      const ratio = scale()
      if (r.getPixelRatio() !== ratio) setRatio.call(r, ratio)
    }
    later(() => {
      const { setSize, setDrawingBufferSize } = renderer
      if (typeof setSize !== 'function' || typeof setDrawingBufferSize !== 'function') return
      renderer.setSize = function (this: ThreeRenderer, width: number, height: number, updateStyle?: boolean) {
        sync(this)
        return setSize.call(this, width, height, updateStyle)
      }
      renderer.setDrawingBufferSize = function (this: ThreeRenderer, width: number, height: number) {
        return setDrawingBufferSize.call(this, width, height, scale())
      }
      sync(renderer)
    })
    return { value(this: ThreeRenderer) { sync(this) }, writable: true, enumerable: true, configurable: true }
  })

  // Babylon 的渲染尺寸、拾取和 GUI 都读 _hardwareScalingLevel（倍率的倒数）。改为实时读取，
  // adaptToDeviceRatio、setHardwareScalingLevel 和场景优化器的降档都不再改变它。
  claim('_hardwareScalingLevel', target => {
    const engine = target as { getHardwareScalingLevel?: unknown, setHardwareScalingLevel?: unknown }
    if (typeof engine.getHardwareScalingLevel !== 'function' || typeof engine.setHardwareScalingLevel !== 'function') return
    return { get: () => 1 / scale(), set() {}, enumerable: true, configurable: true }
  })
  return scale
}

// 当前渲染倍率。作品需要自行计算画布尺寸时用它或 window.devicePixelRatio。
export const renderScale = typeof window === 'undefined' ? () => MIN_RENDER_SCALE : installRenderQuality(window)
