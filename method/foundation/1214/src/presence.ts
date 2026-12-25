import type { Room } from '@colyseus/sdk'
import { createSteering } from '../server/shared/movement'
import { createPoseSampler, createPoseTrack, type Pose, type PoseInput } from '../server/shared/pose'
import type { RoomView } from './room/gameRoom'

// Each adapter belongs to exactly one RoomKit seat. Copy the initial snapshot as well
// as later patches, including the full state sent on reconnect before anyone moves.
export function bindPresence(room: Room) {
  type Avatar = Pose & { t: number }
  type Track = { avatar: Avatar; t: number; play: ReturnType<typeof createPoseTrack> }
  const tracks = new Map<string, Track>()
  let poses = new Map<string, Pose>()
  function update() {
    const state: { poses?: Map<string, Avatar> } | undefined = room.state
    const source = state?.poses
    const now = performance.now()
    // Most patches update only scores or personal state. A new Avatar means a new
    // round or a full state after reconnect, so playback starts from its position.
    source?.forEach((avatar, id) => {
      let track = tracks.get(id)
      if (track?.avatar === avatar && track.t === avatar.t) return
      if (track?.avatar !== avatar) tracks.set(id, track = { avatar, t: 0, play: createPoseTrack() })
      track.t = avatar.t
      track.play.push(avatar, avatar.t, now)
    })
    for (const id of tracks.keys()) if (!source?.has(id)) tracks.delete(id)
  }
  // Copy plain values, never the mutable Schema itself, and keep the last map
  // while nobody moves. The own seat reads back the exact confirmed position.
  function frame(now = performance.now()) {
    let next = poses
    for (const [id, { avatar, play }] of tracks) {
      const { x, y, z, yaw } = id === room.sessionId ? avatar : play.at(now) ?? avatar
      const p = poses.get(id)
      if (p && p.x===x && p.y===y && p.z===z && p.yaw===yaw) continue
      if (next===poses) next = new Map(poses)
      next.set(id, { x, y, z, yaw })
    }
    if (next.size !== tracks.size) {
      if (next===poses) next = new Map(poses)
      for (const id of next.keys()) if (!tracks.has(id)) next.delete(id)
    }
    return poses = next
  }
  update()
  room.onStateChange(update)
  return {
    frame,
    dispose: () => room.onStateChange.remove(update),
  }
}

// x、y 是头顶，foot 是脚底的纵向比例。头顶上方放不下昵称时，有 foot 才能改放到脚下。
export type Head = { sessionId: string; x: number; y: number; foot?: number }

const edge = 4, gap = 4
// 昵称从脚下回到头顶要多让出的距离。角色上下起伏或贴着胶囊边缘走动时，昵称不来回跳。
const slack = 12
const onStage = ({ x, y, foot = y }: Head) => x >= 0 && x <= 1 && y <= 1 && (y >= 0 || foot > 0)
const px = (value: string, fallback = 0) => {
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : fallback
}

// One instance per scene. Coordinates are fractions of the full stage.
export function createPresence() {
  let layer: HTMLDivElement | null = null
  let css: CSSStyleDeclaration | undefined
  const low = new WeakSet<HTMLElement>()
  const sampler = createPoseSampler()
  const steering = createSteering()
  return {
    mount(node: HTMLDivElement | null) {
      layer = node
      if (!node) return
      // 内边距只用来把刘海高度和胶囊右侧留边换算成像素。昵称是绝对定位，不受它影响。
      node.style.padding = 'var(--safe-top, 0px) calc(var(--lp-hud-right, 8px) - 8px) 0 0'
      css = getComputedStyle(node)
    },
    steering,
    reset() { sampler.reset(); steering.reset() },
    publish(pose: Pose, send: (input: PoseInput) => void) {
      const input = sampler.sample(pose, performance.now())
      if (input) send(input)
    },
    draw(room: RoomView | undefined, heads: readonly Head[]) {
      if (!layer || !css) return
      const visible: Array<{ tag: HTMLElement; point: Head }> = []
      for (const tag of layer.children as HTMLCollectionOf<HTMLElement>) {
        const id = tag.dataset.lpHead
        const point = heads.find(p => p.sessionId === id)
        const player = room?.players.find(p => p.sessionId === id)
        if (!player || !point || !onStage(point)) {
          if (!tag.hidden) tag.hidden = true
          low.delete(tag)
          continue
        }
        if (tag.hidden) tag.hidden = false
        visible.push({tag, point})
      }
      if (!visible.length) return
      // Batch measurements before writes.
      const width = layer.clientWidth, height = layer.clientHeight
      const notch = px(css.paddingTop)
      const capsuleLeft = width - px(css.paddingRight) - px(css.getPropertyValue('--lp-capsule-width'), 200)
      const capsuleBottom = notch + px(css.getPropertyValue('--lp-capsule-height'), 68)
      const boxes = visible.map(({tag, point}) => ({ tag, point, half: tag.offsetWidth / 2, high: tag.offsetHeight }))
      const placed: Array<{ x: number; top: number; half: number; high: number }> = []
      for (const {tag, point, half, high} of boxes) {
        // 左右贴边时向内收，顶部让开刘海，右上让开胶囊。
        const x = Math.max(edge + half, Math.min(width - edge - half, point.x * width))
        const hold = low.has(tag) ? slack : 0
        const ceiling = edge + (x + half + edge + hold > capsuleLeft ? capsuleBottom : notch)
        const floor = height - edge - high
        const above = point.y * height - gap - high
        // 头顶放不下就放到脚下。没有 foot 或脚下也放不下时，停在刘海或胶囊下缘。
        const under = Math.max(ceiling, point.foot! > point.y ? point.foot! * height + gap : Infinity)
        const below = above < ceiling + hold && under <= floor
        if (below) low.add(tag)
        else low.delete(tag)
        const start = below ? under : Math.min(floor, Math.max(ceiling, above))
        // 相邻昵称错开。在头顶时先向上找空位，不越过上缘，再向下找。
        const taken = (top: number) => placed.some(b =>
          Math.abs(b.x - x) < b.half + half + 2 && top < b.top + b.high + 2 && b.top < top + high + 2)
        const step = high + 2
        let top = start
        if (!below) while (taken(top) && top - step >= ceiling) top -= step
        if (taken(top)) {
          top = start
          while (taken(top) && top + step <= floor) top += step
        }
        placed.push({ x, top, half, high })
        tag.style.transform = 'translate(' + x + 'px,' + top + 'px) translateX(-50%)'
      }
    },
  }
}
