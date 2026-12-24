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

export type Head = { sessionId: string; x: number; y: number }

// One instance per scene. Coordinates are fractions of the full stage.
export function createPresence() {
  let layer: HTMLDivElement | null = null
  const sampler = createPoseSampler()
  const steering = createSteering()
  return {
    mount(node: HTMLDivElement | null) { layer = node },
    steering,
    reset() { sampler.reset(); steering.reset() },
    publish(pose: Pose, send: (input: PoseInput) => void) {
      const input = sampler.sample(pose, performance.now())
      if (input) send(input)
    },
    draw(room: RoomView | undefined, heads: readonly Head[]) {
      if (!layer) return
      const visible: Array<{ tag: HTMLElement; point: Head }> = []
      for (const tag of layer.children as HTMLCollectionOf<HTMLElement>) {
        const id = tag.dataset.lpHead
        const point = heads.find(p => p.sessionId === id)
        const player = room?.players.find(p => p.sessionId === id)
        if (!player || !point || !(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1)) {
          if (!tag.hidden) tag.hidden = true
          continue
        }
        if (tag.hidden) tag.hidden = false
        visible.push({tag, point})
      }
      if (!visible.length) return
      // Batch measurements before writes. Keep labels readable at edges and stagger overlapping heads.
      const width = layer.clientWidth, height = layer.clientHeight
      const boxes = visible.map(({tag, point}) => {
        const half = tag.offsetWidth / 2
        return { tag, half, x: Math.max(half, Math.min(width-half, point.x*width)),
          y: Math.max(24, point.y*height) }
      })
      for (const [i, box] of boxes.entries()) {
        const overlaps = (y: number) => boxes.some((b,j) => j<i && Math.abs(b.x-box.x)<b.half+box.half+2 && Math.abs(b.y-y)<22)
        const start = box.y
        while (overlaps(box.y) && box.y >= 46) box.y -= 22
        if (overlaps(box.y)) {
          box.y = start
          while (overlaps(box.y) && box.y+22 <= height) box.y += 22
        }
        box.tag.style.transform = 'translate(' + box.x + 'px,' + box.y + 'px) translate(-50%,calc(-100% - 4px))'
      }
    },
  }
}
