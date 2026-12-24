// 纯展示坐标，不参与碰撞、奖励、存档或其他玩法判定。
export type Pose = { x: number; y: number; z: number; yaw: number }
// t 是发送方自己时钟的毫秒数，只供对方按原节奏回放。
export type PoseInput = Pose & { type: '__pose'; t?: number }
// Positions can be normalized to the screen. Keep subpixel precision there.
export function createPoseSampler() {
  let last: PoseInput | undefined
  let sent = -Infinity
  return {
    reset() { last = undefined; sent = -Infinity },
    sample(pose: Pose, now: number): PoseInput | undefined {
      if (!Number.isFinite(now) || now - sent < 45) return
      const {x, y, z, yaw} = pose
      const next = {type: '__pose' as const, x, y, z, yaw, t: Math.round(now)}
      if (!validPose(next)) return
      if (last && Math.abs(last.x-x)<.0005 && Math.abs(last.y-y)<.0005 &&
        Math.abs(last.z-z)<.0005 && Math.abs(last.yaw-yaw)<.005) return
      last = next
      sent = now
      return next
    },
  }
}

// 网络和房间打包会打乱位置到达的间隔。按发送时刻回放，让对方在已收到的两点之间匀速移动。
// 回放延迟取最近约两秒里刚好够用的量，网络越稳越短。没有新位置时停在最后一点，不向前猜。
const KEEP = 40, GAP = 50, MAX_SPREAD = 250
export function createPoseTrack() {
  const points: { t: number; pose: Pose }[] = []
  const needs: number[] = []
  let delay: number | undefined
  let read = 0
  return {
    push({ x, y, z, yaw }: Pose, t: number, now: number) {
      const last = points[points.length - 1]
      if (last && t <= last.t) points.length = needs.length = 0
      // 静止时不发位置。重新起步从停留点出发，不把停留时间算进这一步。
      const resumed = !!points.length && t - last.t > 4 * GAP
      if (resumed) points.push({ t: t - GAP, pose: last.pose })
      // 这一点到达之前，回放只能用到前一点。
      needs.push(now - (points.length ? points[points.length - 1].t : t - GAP))
      points.push({ t, pose: { x, y, z, yaw } })
      if (points.length > KEEP) points.splice(0, points.length - KEEP)
      if (needs.length > KEEP) needs.shift()
    },
    at(now: number): Pose | undefined {
      if (!points.length) return
      // 切回前台时会一次收到积压的位置，封顶后不会长时间落后。
      const target = Math.min(Math.max(...needs), Math.min(...needs) + MAX_SPREAD)
      const step = Math.max(0, now - read) / 10
      read = Math.max(read, now)
      delay = delay === undefined || Math.abs(target - delay) > MAX_SPREAD ? target
        : delay + Math.max(-step, Math.min(step, target - delay))
      const time = now - delay
      let i = points.length - 1
      while (i > 0 && points[i].t > time) i--
      const from = points[i], to = points[i + 1]
      if (!to || time <= from.t) return from.pose
      const k = (time - from.t) / (to.t - from.t)
      const mix = (a: number, b: number) => a + (b - a) * k
      const a = from.pose, b = to.pose
      // 朝向走较短的一侧。
      const turn = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw))
      return { x: mix(a.x, b.x), y: mix(a.y, b.y), z: mix(a.z, b.z), yaw: a.yaw + turn * k }
    },
  }
}

export function validPose(raw: unknown): raw is PoseInput {
  const p = raw as PoseInput
  return p?.type === '__pose' && [p.x,p.y,p.z,p.yaw].every(n => Number.isFinite(n) && Math.abs(n) <= 1e6) &&
    (p.t === undefined || (Number.isInteger(p.t) && p.t >= 0 && p.t <= 0xffffffff))
}
