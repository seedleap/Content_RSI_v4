import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// 能拖着走的样例，用来核对 pace 自测分得清好坏。各种写法只差在位置怎么取。
// frame 每帧推进，mixed 固定步加插值，step 固定步直接画，camera 人物每帧推进而镜头按固定步跟，sent 画面插值而上报的没有。
export type Motion = 'frame'|'mixed'|'step'|'camera'|'sent'
export function writeMotion(cwd:string, kind:Motion) {
  writeFileSync(join(cwd,'src/Game.tsx'), `import { useEffect, useLayoutEffect, useRef } from 'react'
import { useGameReady } from '@seedleap/loopit-runtime'
import type { Session } from './useSession'

const STEP = 1 / 60, SPEED = 200, kind: string = '${kind}'
export function Game({ game }: { game: Session }) {
  useGameReady({ ready: true })
  const stage = useRef<HTMLDivElement>(null), dot = useRef<HTMLDivElement>(null), current = useRef(game)
  useLayoutEffect(() => { current.current = game })
  useEffect(() => {
    const el = stage.current!, me = { x: 0, y: 0 }, before = { x: 0, y: 0 }, camera = { x: 0, y: 0 }, held = { x: 0, y: 0 }
    let last = 0, left = 0, frame = 0, from: { x: number; y: number } | undefined
    const walk = (dt: number) => { me.x += held.x * SPEED * dt; me.y += held.y * SPEED * dt }
    const follow = (to: { x: number; y: number }, dt: number) => {
      const k = 1 - Math.exp(-5 * dt)
      camera.x += (to.x - camera.x) * k
      camera.y += (to.y - camera.y) * k
    }
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick)
      const dt = Math.min(.1, last ? (now - last) / 1000 : 0), g = current.current
      last = now
      left += dt
      if (kind === 'frame' || kind === 'camera') walk(dt)
      while (left >= STEP) {
        if (kind === 'camera') follow(me, STEP)
        else if (kind !== 'frame') { before.x = me.x; before.y = me.y; walk(STEP) }
        left -= STEP
      }
      const k = kind === 'mixed' || kind === 'sent' ? left / STEP : 1
      const shown = k === 1 ? me : { x: before.x + (me.x - before.x) * k, y: before.y + (me.y - before.y) * k }
      if (kind !== 'camera' && kind !== 'sent') follow(shown, dt)
      const x = .5 + (shown.x - camera.x) / el.clientWidth, y = .5 + (shown.y - camera.y) / el.clientHeight
      dot.current!.style.transform = 'translate(' + x * el.clientWidth + 'px,' + y * el.clientHeight + 'px)'
      el.style.backgroundPosition = -camera.x + 'px ' + -camera.y + 'px'
      if (!g.showPlayers) return
      const pose = kind === 'sent' ? me : shown, snap = g.latest(now), id = snap?.room.me?.sessionId
      g.publishPose({ x: pose.x, y: pose.y, z: 0, yaw: 0 })
      g.presence.draw(snap?.room, id ? [{ sessionId: id, x, y }] : [])
    }
    frame = requestAnimationFrame(tick)
    const press = (e: PointerEvent) => { from = { x: e.clientX, y: e.clientY }; el.setPointerCapture(e.pointerId) }
    const move = (e: PointerEvent) => {
      if (!from) return
      const dx = e.clientX - from.x, dy = e.clientY - from.y, l = Math.hypot(dx, dy) || 1
      held.x = dx / l
      held.y = dy / l
    }
    const end = () => { from = undefined; held.x = held.y = 0 }
    el.addEventListener('pointerdown', press)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', end)
    el.addEventListener('pointercancel', end)
    return () => cancelAnimationFrame(frame)
  }, [])
  return <div ref={stage} style={{ position: 'absolute', inset: 0, touchAction: 'none', background: 'repeating-linear-gradient(45deg, #234 0 20px, #345 20px 40px)' }}>
    <div ref={dot} style={{ position: 'absolute', width: 24, height: 24, margin: -12, borderRadius: 12, background: '#fc4' }} />
  </div>
}
`)
}

// run 只跑 pace，返回结论那一行。
export function checkMotion(project:string, run:() => {status:number|null, stdout:string, stderr:string}) {
  const game = join(project,'src/Game.tsx'), kept = readFileSync(game,'utf8')
  const line = (kind:Motion) => {
    writeMotion(project,kind)
    const result = run()
    // 不匀只提醒，套件照常通过。
    assert.equal(result.status,0,result.stdout+result.stderr)
    return result.stdout.split('\n')[0]
  }
  try {
    assert.match(line('mixed'),/^pace 通过（\d+ 秒） 30、45、60、90、120Hz 下移动均匀$/)
    const uneven = line('step')
    assert.match(uneven,/^pace 通过（\d+ 秒） 提醒：.*90Hz、120Hz 下人物或昵称移动忽快忽慢，误差约 1\d 毫秒的路程。固定步模拟要按剩余时间插值/)
  } finally { writeFileSync(game,kept) }
}
