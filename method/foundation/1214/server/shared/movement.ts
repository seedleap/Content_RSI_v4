// One instance per actor. A goal has already been validated by the game.
// Timing only affects travel. This clock must never pay out missed training or combat.
export function createRoute<T extends {}>() {
  let goal: T | undefined
  let last = 0
  let generation = 0
  return {
    get active() { return goal !== undefined },
    start(target: T, nowMs: number) {
      if (!Number.isFinite(nowMs)) throw Error("Invalid movement clock")
      generation++
      goal = target
      last = nowMs
    },
    cancel() { generation++; goal = undefined },
    advance(nowMs: number, walk: (goal: T, dtSeconds: number) => boolean) {
      if (goal === undefined || !Number.isFinite(nowMs) || nowMs <= last) return
      const elapsed = Math.min(nowMs - last, 100)
      last = nowMs
      const count = Math.ceil(elapsed / (1000 / 60))
      const target = goal, current = generation
      for (let i = 0; i < count && current === generation; i++) {
        if (walk(target, elapsed / count / 1000)) {
          if (current === generation) goal = undefined
          break
        }
      }
    },
  }
}

// Sample only the latest held direction on the game clock. No timers, queued
// commands or action/receipt IDs. Releasing a control emits one explicit stop.
export function createSteering() {
  let last = -Infinity
  let moving = false
  function reset() { last = -Infinity; moving = false }
  return {
    reset,
    sample(nowMs: number, x: number, z: number, send: (x: number, z: number) => void) {
      if (!Number.isFinite(nowMs) || !Number.isFinite(x) || !Number.isFinite(z)) return
      const length = Math.hypot(x, z)
      const active = length > .02
      if (active === moving && (!active || nowMs - last < 100)) return
      moving = active
      last = nowMs
      const scale = Math.max(1, length)
      send(active ? x / scale : 0, active ? z / scale : 0)
    },
  }
}
