import type { Progress } from './continuity'

// RoomKit 为每个座位传入本人的 sessionId。无持久进度的游戏可以直接 ready。
// 有云档时在这里映射本人快照。旧档已载入或明确空档已初始化后才返回 ready。
export function toView(_state: unknown, _sessionId: string): { progress: Progress } {
  return { progress: 'ready' }
}
