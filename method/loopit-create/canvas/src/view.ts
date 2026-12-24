import type { Progress } from './continuity'

export function toView(state:unknown, sessionId:string):{progress:Progress, receipt:number} {
  const room=state as { details?: Map<string,{ receipt:string }> }
  return { progress:'ready', receipt:Number(room.details?.get(sessionId)?.receipt ?? 0) }
}
