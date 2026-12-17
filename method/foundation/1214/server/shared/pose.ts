// 纯展示坐标，不参与碰撞、奖励、存档或其他玩法判定。
export type Pose = { x: number; y: number; z: number; yaw: number }
export type PoseInput = Pose & { type: '__pose' }
// Positions can be normalized to the screen. Keep subpixel precision there.
export function createPoseSampler() {
  let last: PoseInput | undefined
  let sent = -Infinity
  return {
    reset() { last = undefined; sent = -Infinity },
    sample(pose: Pose, now: number): PoseInput | undefined {
      if (!Number.isFinite(now) || now - sent < 100) return
      const {x, y, z, yaw} = pose
      const next = {type: '__pose' as const, x, y, z, yaw}
      if (!validPose(next)) return
      if (last && Math.abs(last.x-x)<.0005 && Math.abs(last.y-y)<.0005 &&
        Math.abs(last.z-z)<.0005 && Math.abs(last.yaw-yaw)<.005) return
      last = next
      sent = now
      return next
    },
  }
}

export function validPose(raw: unknown): raw is PoseInput {
  const p = raw as PoseInput
  return p?.type === '__pose' && [p.x,p.y,p.z,p.yaw].every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)
}
