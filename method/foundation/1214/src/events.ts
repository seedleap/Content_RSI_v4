import { useEffect, useState } from 'react'
import { reportCustomProjectEvent } from '@seedleap/loopit-runtime'

type GameEvent = 'enter_game' | 'room_joined' | 'first_core_action' | 'round_or_milestone'

function report(eventType: GameEvent, elementId: string, rid?: string) {
  try {
    reportCustomProjectEvent({ eventType, elementId, elementType: 'game', raw: rid ? { rid } : {} })
  } catch {
    // 浏览器预览可能没有宿主。上报不影响操作、入房和结算。
  }
}

// 一次挂载对应一次游玩。前后台、全屏和断线恢复共用记录。
function createEvents() {
  let entered = false
  let acted = false
  const rooms = new Set<string>()
  return {
    enter(roomId?: string) {
      if (!entered) {
        entered = true
        report('enter_game', 'game')
      }
      if (roomId && !rooms.has(roomId)) {
        rooms.add(roomId)
        report('room_joined', 'room', roomId)
      }
    },
    // 仅由玩法在有效动作或结算得到确认时调用，传固定业务标识。
    firstAction(id: string) {
      if (!entered || acted || !id) return
      acted = true
      report('first_core_action', id)
    },
    milestone(id: string) {
      if (entered && id) report('round_or_milestone', id)
    },
  }
}

export function useGameEvents(active: boolean, roomId?: string) {
  const [events] = useState(createEvents)
  useEffect(() => { if (active) events.enter(roomId) }, [events, active, roomId])
  return events
}
