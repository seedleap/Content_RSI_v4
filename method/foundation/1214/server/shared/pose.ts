// 纯展示坐标，不参与碰撞、奖励、存档或其他玩法判定。
export type Pose = { x: number; y: number; z: number; yaw: number }
export type PoseInput = Pose & { type: '__pose' }
export function validPose(raw: unknown): raw is PoseInput {
  const p = raw as PoseInput
  return p?.type === '__pose' && [p.x,p.y,p.z,p.yaw].every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)
}
