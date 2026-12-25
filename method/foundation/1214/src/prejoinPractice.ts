// Any hit test may be used, including the scaffold's createJoystickZone.
type JoystickZone = (start: PointerEvent) => unknown

// 本地预演与真实入座分开。底座不创建角色、摇杆或第二个动画循环。
export type ControlMode = 'practice' | 'live' | 'blocked'

type Direction = { x: number; z: number }

// 本地自由移动每帧推进，慢帧才拆分碰撞步。固定步重演另用自己的模拟时钟。
export function advanceLocal(dt: number, step: (seconds: number) => void) {
  if (!Number.isFinite(dt) || dt <= 0) return
  const elapsed = Math.min(0.1, dt)
  const count = Math.ceil(elapsed * 60)
  for (let i = 0; i < count; i++) step(elapsed / count)
}

type MotionOptions<Pose, Held, Frame> = {
  /** 返回本地临时状态，不能引用房间对象。 */
  spawn: () => Pose
  /** 复用游戏的移动与碰撞。dt 为秒，held 仅代表当前仍在持续的输入。 */
  advance: (pose: Pose, held: Held | null, dt: number) => void
  /**
   * 正式局的每一帧。首次转正式时 fromPractice 是试玩末位置，人物从这里接着走。
   * 断线练习后恢复时也会传一次，此时位置仍以房间为准。底座不代传坐标，见 INTEGRATION.md 的“试玩转正式”。
   */
  live: (nowMs: number, held: Held | null, fromPractice?: Pose) => Frame
}

type Attempt = {readonly practice: boolean; readonly pending: boolean}

export function createPrejoinPractice<Input>(
  send: (input: Input) => void,
  onInputReset: (clear: () => void) => () => void,
  play?: Attempt,
) {
  let mode: ControlMode = 'blocked'
  let seated = false
  let resets = 0
  const current = () => document.hidden ? 'blocked' : mode

  const canAct = () => !!play && current() === 'live' && !play.practice && !play.pending
  function submit(input: Input, localFeedback?: () => void) {
    if (canAct()) send(input)
    else if (current() !== 'blocked') localFeedback?.()
  }

  // 每个控件各自持有一根手指。副指不一定产生 click，不能用 isPrimary 过滤。
  function bindControl(
    element: HTMLElement, start: (event: PointerEvent) => void,
    finish: (cancelled: boolean) => void, move?: (event: PointerEvent) => void, zone?: JoystickZone,
  ) {
    let pointer: number | undefined
    const controller = new AbortController()
    const options = { signal: controller.signal }
    const reset = (cancelled = true) => {
      const id = pointer
      if (id === undefined) return
      pointer = undefined
      if (element.hasPointerCapture(id)) element.releasePointerCapture(id)
      finish(cancelled)
    }
    const off = onInputReset(reset)
    element.addEventListener('pointerdown', event => {
      if (pointer !== undefined || current() === 'blocked' || element.matches(':disabled')) return
      if (event.button !== 0 || (zone && !zone(event))) return
      element.setPointerCapture(event.pointerId)
      pointer = event.pointerId
      start(event)
    }, options)
    if (move) element.addEventListener('pointermove', event => {
      if (event.pointerId === pointer) move(event)
    }, options)
    const end = (event: PointerEvent) => {
      if (event.pointerId === pointer) reset(event.type !== 'pointerup')
    }
    element.addEventListener('pointerup', end, options)
    element.addEventListener('pointercancel', end, options)
    element.addEventListener('lostpointercapture', end, options)
    return () => { controller.abort(); off(); reset() }
  }

  function bindAction(button: HTMLButtonElement, press: () => void, end: (cancelled: boolean) => void = () => {}) {
    const unbind = bindControl(button, press, end)
    // 只有键盘、辅助功能等无指针点击在这里激活。普通点击已在按下时执行。
    const activate = (event: MouseEvent) => {
      if (event.detail !== 0 || current() === 'blocked' || button.matches(':disabled')) return
      press()
      end(false)
    }
    button.addEventListener('click', activate)
    return () => { button.removeEventListener('click', activate); unbind() }
  }

  // 在场景挂载时创建一次，后续每帧从同一对象采样，无需等待 React 更新手势。
  function createMotion<Pose, Held = Direction, Frame = Pose>(options: MotionOptions<Pose, Held, Frame>) {
    let preview: Pose | undefined
    let held: Held | null = null
    let lastTime: number | undefined
    let seen = resets

    function resetIfNeeded() {
      if (seen === resets) return
      seen = resets
      held = null
      lastTime = undefined
    }
    function hold(value: Held | null) {
      resetIfNeeded()
      held = current() === 'blocked' ? null : value
    }
    function release() { held = null }

    // 可选绑定，元素和坐标换算由游戏提供。点击、键盘等可直接调用 send 或 hold。
    function bindPointer(element: HTMLElement, read: (event: PointerEvent) => Held | null, zone?: JoystickZone) {
      const sample = (event: PointerEvent) => hold(read(event))
      return bindControl(element, sample, release, sample, zone)
    }

    function frame(nowMs: number) {
      resetIfNeeded()
      const state = current()
      if (state === 'blocked' || !Number.isFinite(nowMs)) {
        lastTime = undefined
        return undefined
      }
      if (state === 'live') {
        const fromPractice = preview
        preview = undefined
        lastTime = undefined
        return options.live(nowMs, held, fromPractice)
      }
      preview ??= options.spawn()
      // 暂停后重新计时，慢帧分小步执行碰撞，避免穿过障碍。
      const dt = lastTime === undefined ? 0 : (nowMs - lastTime) / 1000
      lastTime = nowMs
      const pose = preview
      advanceLocal(dt, seconds => options.advance(pose, held, seconds))
      return preview
    }
    return { hold, release, bindPointer, frame }
  }

  return {
    setMode(next: ControlMode, inRoom = next === 'live') { mode = next; seated = inRoom },
    // 只读登记可能是拿到本人存档的前提。不要把登记排队，也不能复用旧场景的登记。
    register(input: Input) {
      if (seated && current() !== 'blocked') send(input)
    },
    reset() { resets++ },
    // 转正式只换结算状态。控件绑定和按住的手指都留在同一个场景里。
    attach(next?: Attempt) { play = next },
    canAct,
    submit,
    createMotion,
    bindAction,
    advanceLocal,
  }
}
