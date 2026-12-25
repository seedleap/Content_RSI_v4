import { useEffect, useRef, useState } from 'react'
import { createRoute } from '../server/shared/movement'
import type { Session } from './useSession'
import type { Pose } from '../server/shared/pose'

// 可运行的接入示例。正式角色游戏在原场景中用同样的循环驱动自己的模型与镜头。
const spawn = (seat: number): Pose => ({
  x: .14 + .24 * (seat % 4), y: .4 + .2 * Math.floor(seat / 4), z: 0, yaw: 0,
})

export function SharedScene({ game }: { game: Session }) {
  const local = useRef<Pose>()
  const scene = useRef<HTMLDivElement>(null)
  const [route] = useState(createRoute<Pose>)
  useEffect(() => game.onInputReset(route.cancel), [game.onInputReset, route])
  // 试玩站在哪，首次入座就从哪开始。随机错开，避免同时进来的人叠在一起。
  const [offline, setOffline] = useState(() => spawn(Math.floor(Math.random() * 8)))
  const trial = useRef<Pose | undefined>(offline)
  const actors = useRef(new Map<string, HTMLDivElement>())
  const { latest, presence, publishPose, showPlayers } = game
  useEffect(() => {
    if (!showPlayers) return
    const displayed = new Map<string, Pose>()
    let frame: number
    function update(now: number) {
      frame = requestAnimationFrame(update)
      const snap = latest(now)
      if (!snap?.room.me) return
      const { room, poses } = snap
      const me = room.me
      // 首次入座接着试玩的位置。之后换房的新座位从出生点开始，原座恢复时读回服务器最后一次收到的位置。
      const own = local.current ??= { ...(poses?.get(me.sessionId) ?? trial.current ?? spawn(me.seat)) }
      trial.current = undefined
      // Render local movement every frame, independently of server receipts.
      route.advance(now, (target, dt) => {
        const dx = target.x - own.x, dy = target.y - own.y
        const fraction = Math.min(1, 2.5 * dt / Math.hypot(dx, dy))
        own.x += dx * fraction
        own.y += dy * fraction
        return fraction === 1
      })
      publishPose(own)
      for (const id of displayed.keys()) if (!actors.current.has(id)) displayed.delete(id)
      const tall = 46 / (scene.current?.clientHeight || Infinity)
      const heads = room.players.map(p => {
        // 底座已按对方的节奏回放位置，直接画，不再叠加缓动。
        const pose = p.sessionId === me.sessionId ? own : poses?.get(p.sessionId) ?? spawn(p.seat)
        const prior = displayed.get(p.sessionId)
        const { x, y } = pose
        const actor = actors.current.get(p.sessionId)
        if (actor && (prior?.x !== x || prior?.y !== y)) {
          actor.style.left = x * 100 + '%'
          actor.style.top = y * 100 + '%'
          displayed.set(p.sessionId, { ...pose })
        }
        return { sessionId: p.sessionId, x, y, foot: y + tall }
      })
      presence.draw(room, heads)
    }
    update(performance.now())
    return () => {
      cancelAnimationFrame(frame)
      route.cancel()
      local.current = undefined
      presence.draw(undefined, [])
    }
  }, [latest, presence, publishPose, route, showPlayers, game.room.me?.sessionId, game.room.round])
  // 未入座时只画本地角色，后台预加载时也先画好。首次读档期间可继续移动，转正式后接着走。
  const preloading = game.preview && game.paused
  const players = showPlayers ? game.room.players : game.canMove || preloading ? [{sessionId: undefined}] : []
  return <div ref={scene} style={{position:'absolute',inset:0}} onPointerDown={e => {
    if (!game.canMove) return
    const r = e.currentTarget.getBoundingClientRect()
    const target = {
      x: Math.max(18, Math.min(r.width - 18, e.clientX-r.left)) / r.width,
      y: Math.max(24, Math.min(r.height - 46, e.clientY-r.top)) / r.height, z:0, yaw:0,
    }
    if (!showPlayers) {
      setOffline(target)
      if (trial.current) trial.current = target
    }
    if (showPlayers && (game.preview || (game.canAct && !game.playState?.practice)))
      route.start(target, performance.now())
  }}>
    {players.map(({sessionId}) => {
      return <div key={sessionId ?? 'local'} data-actor={sessionId} data-local-actor={!sessionId || undefined} ref={node => {
        if (!sessionId) return
        if (node) actors.current.set(sessionId, node)
        else actors.current.delete(sessionId)
      }}
        style={{position:'absolute', transform:'translateX(-50%)',pointerEvents:'none',
          ...(!sessionId && {left:offline.x * 100 + '%', top:offline.y * 100 + '%'})}}>
        <svg width="36" height="46" viewBox="0 0 36 46" fill={!sessionId || sessionId === game.room.me?.sessionId ? '#ffb842' : '#41cabc'} stroke="#132841" strokeWidth="2">
          <rect x="7" y="22" width="22" height="22" rx="8"/>
          <rect x="2" y="1" width="32" height="27" rx="12"/>
          <path d="M12 11v4m12-4v4m-10 4q4 4 8 0" fill="none" strokeLinecap="round"/>
        </svg>
      </div>
    })}
  </div>
}
