import { useEffect, useRef } from 'react'
import type { Session } from './useSession'
import type { Pose } from '../server/shared/pose'

// 可运行的接入示例。正式角色游戏在原场景中用同样的循环驱动自己的模型与镜头。
const spawn = (seat: number): Pose => ({
  x: .14 + .24 * (seat % 4), y: .4 + .2 * Math.floor(seat / 4), z: 0, yaw: 0,
})

export function SharedScene({ game }: { game: Session }) {
  const local = useRef<Pose>()
  const actors = useRef(new Map<string, HTMLDivElement>())
  const { latest, presence, publishPose, showPlayers } = game
  useEffect(() => {
    if (!showPlayers) return
    const displayed = new Map<string, Pose>()
    let lastTime = performance.now()
    let frame: number
    function update(now: number) {
      frame = requestAnimationFrame(update)
      const snap = latest()
      if (!snap?.room.me) return
      const { room, poses } = snap
      const me = room.me
      // 新座位不沿用上一间房的位置。原座恢复时优先读回服务器最后一次收到的位置。
      const own = local.current ??= poses?.get(me.sessionId) ?? spawn(me.seat)
      publishPose(own)
      const ease = 1 - Math.exp(-Math.max(0, now - lastTime) / 65)
      lastTime = now
      for (const id of displayed.keys()) if (!actors.current.has(id)) displayed.delete(id)
      const heads = room.players.map(p => {
        const target = p.sessionId === me.sessionId ? own : poses?.get(p.sessionId) ?? spawn(p.seat)
        const prior = displayed.get(p.sessionId)
        const smooth = prior && p.sessionId !== me.sessionId &&
          Math.abs(target.x - prior.x) + Math.abs(target.y - prior.y) > .0001
        const pose = smooth ? {
          ...target, x: prior.x + (target.x - prior.x) * ease, y: prior.y + (target.y - prior.y) * ease,
        } : target
        const { x, y } = pose
        const actor = actors.current.get(p.sessionId)
        if (actor && (prior?.x !== x || prior?.y !== y)) {
          actor.style.left = x * 100 + '%'
          actor.style.top = y * 100 + '%'
          displayed.set(p.sessionId, pose)
        }
        return { sessionId: p.sessionId, x, y }
      })
      presence.draw(room, heads)
    }
    update(lastTime)
    return () => {
      cancelAnimationFrame(frame)
      local.current = undefined
      presence.draw(undefined, [])
    }
  }, [latest, presence, publishPose, showPlayers, game.room.me?.sessionId, game.room.round])
  return <div style={{position:'absolute',inset:0}} onPointerDown={e => {
    if (!game.canAct || game.playState.practice) return
    const r = e.currentTarget.getBoundingClientRect()
    local.current = {
      x: Math.max(18, Math.min(r.width - 18, e.clientX-r.left)) / r.width,
      y: Math.max(24, Math.min(r.height - 46, e.clientY-r.top)) / r.height, z:0, yaw:0,
    }
  }}>
    {showPlayers && game.room.players.map(({sessionId}) => {
      return <div key={sessionId} data-actor={sessionId} ref={node => {
        if (node) actors.current.set(sessionId, node)
        else actors.current.delete(sessionId)
      }}
        style={{position:'absolute', transform:'translateX(-50%)',pointerEvents:'none'}}>
        <svg width="36" height="46" viewBox="0 0 36 46" fill={sessionId === game.room.me?.sessionId ? '#ffb842' : '#41cabc'} stroke="#132841" strokeWidth="2">
          <rect x="7" y="22" width="22" height="22" rx="8"/>
          <rect x="2" y="1" width="32" height="27" rx="12"/>
          <path d="M12 11v4m12-4v4m-10 4q4 4 8 0" fill="none" strokeLinecap="round"/>
        </svg>
      </div>
    })}
  </div>
}
