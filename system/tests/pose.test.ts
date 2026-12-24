import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPoseSampler, createPoseTrack, validPose, type PoseInput } from '../../method/foundation/1214/server/shared/pose.ts'

const FRAME = 1000 / 60, CLOCK = 5e6 // 双方时钟起点不同
type Net = { base:number; jitter:number; spike:number }
function random(seed:number) {
  return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
}
// 发送方逐帧移动，经上行、每 50 毫秒一次的房间打包和下行到达对方，先后顺序不变。
function arrivals(path:(ms:number)=>number, net:Net, seed:number, end:number) {
  const r = random(seed), lag = () => net.base + r() * net.jitter + (r() < .03 ? r() * net.spike : 0)
  const sampler = createPoseSampler(), sent:{at:number; pose:PoseInput}[] = []
  let up = 0
  for (let now = 0; now < end; now += FRAME) {
    const pose = sampler.sample({ x:path(now), y:0, z:0, yaw:0 }, CLOCK + now)
    if (pose) sent.push({ at:up = Math.max(up, now + lag()), pose })
  }
  const out:typeof sent = []
  let i = 0, down = 0
  for (let patch = r() * 50; patch < end; patch += 47 + r() * 6) {
    let pose:PoseInput | undefined
    while (i < sent.length && sent[i].at <= patch) pose = sent[i++].pose
    if (pose) out.push({ at:down = Math.max(down, patch + lag()), pose })
  }
  return out
}
function watch(path:(ms:number)=>number, net:Net, seed:number, end:number) {
  const track = createPoseTrack(), queue = arrivals(path, net, seed, end)
  const seen:{now:number; x:number}[] = []
  for (let now = 0, i = 0; now < end; now += FRAME) {
    while (i < queue.length && queue[i].at <= now) track.push(queue[i].pose, queue[i].pose.t!, queue[i++].at)
    const pose = track.at(now)
    if (pose) seen.push({ now, x:pose.x })
  }
  return seen
}

test('另一名玩家匀速移动时逐帧均匀，延迟不随网络抖动失控', () => {
  const walk = (ms:number) => ms / 1000
  for (const [net, error, late] of [[{base:15,jitter:15,spike:0},.1,170], [{base:30,jitter:30,spike:60},.2,240]] as const) {
    let sum = 0, count = 0, behind = 0
    for (let seed = 1; seed <= 20; seed++) {
      const seen = watch(walk, net, seed * 7919, 12000).filter(p => p.now > 2500)
      for (let i = 1; i < seen.length; i++) {
        const speed = (seen[i].x - seen[i-1].x) * 1000 / FRAME
        assert.ok(speed >= -1e-9, '画面里的角色往回走')
        sum += (speed - 1) ** 2
        behind += seen[i].now - seen[i].x * 1000
        count++
      }
    }
    assert.ok(Math.sqrt(sum / count) < error, '速度忽快忽慢 ' + Math.sqrt(sum / count).toFixed(3))
    assert.ok(behind / count < late, '落后过多 ' + (behind / count).toFixed(0) + ' 毫秒')
  }
})

test('停下时准确停在终点，再起步不慢慢挪也不冲过头', () => {
  const path = (ms:number) => ms < 3000 ? ms / 1000 : ms < 6000 ? 3 : 3 + (ms - 6000) / 1000
  const seen = watch(path, {base:20,jitter:20,spike:0}, 7, 9000)
  const rest = seen.filter(p => p.now > 3500 && p.now < 6000)
  assert.ok(rest.every(p => Math.abs(p.x - 3) < .001), JSON.stringify(rest[0]))
  const start = seen.find(p => p.x > rest[0].x + .001)!
  assert.ok(start.now > 6000 && start.now < 6300, '起步时刻 ' + start.now)
  assert.ok(seen.every(p => p.x <= path(p.now) + 1e-9))
})

test('切后台积压的位置一次到达后，很快恢复正常延迟', () => {
  const track = createPoseTrack()
  let latest = 0
  const lag = (now:number) => now - track.at(now)!.x
  for (let t = 0; t < 12000; t += 50) {
    const at = t < 2000 || t > 7000 ? t + 40 : 7040
    for (; latest < at; latest += FRAME) if (latest > 60) track.at(latest)
    track.push({ x:t, y:0, z:0, yaw:0 }, t, at)
    if (t === 7100) assert.ok(lag(7140) < 400, '回到前台后落后 ' + lag(7140))
  }
  assert.ok(lag(12000) < 150, '延迟没有恢复 ' + lag(12000))
})

test('朝向走较短的一侧，位置消息只接受合法的发送时刻', () => {
  const track = createPoseTrack()
  for (let t = 0, i = 0; t <= 400; t += 50, i++) track.push({ x:0, y:0, z:0, yaw:i % 2 ? -3.1 : 3.1 }, t, t + 30)
  for (let now = 100; now < 430; now += 7) assert.ok(Math.abs(track.at(now)!.yaw) > 3, '朝向绕了远路')
  const pose = { type:'__pose', x:0, y:0, z:0, yaw:0 }
  assert.ok(validPose(pose) && validPose({ ...pose, t:12 }))
  for (const t of [-1, 1.5, NaN, 2 ** 32, '1', null]) assert.ok(!validPose({ ...pose, t }), String(t))
})
