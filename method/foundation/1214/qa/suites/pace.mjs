// 移动是否均匀。帧率高不等于动得匀：固定步模拟不插值时，90、120Hz 屏上有的帧画了却没走，看起来一顿一顿。
// 用模拟时钟逐档回放，本机快慢不影响结论。只看本人的位置，不看画面掉帧、发热和别的物体。
// 有问题只提醒。找不到持续移动时写明没有核对，不算未通过。
export const rates = [30, 45, 60, 90, 120]
// 位置误差超过这么多毫秒的路程算不匀。60Hz 的模拟不插值时约 17 毫秒，插值后接近 0。
const LIMIT_MS = 5
// 屏幕位置的误差。取整到像素的画法本身就有 1 像素，不算问题。
const LIMIT_PX = 1.2
// 屏幕位置里混着发动机抖动、快步走这类高频动作，低帧率下看着像不匀，只在这一档以上用它下结论。
const SCREEN_HZ = 90

// 页面脚本。平时照常走真实时间，run 期间每画一帧只前进 1/hz 秒。
function clock() {
  const nativeFrame = window.requestAnimationFrame.bind(window), nativeCancel = window.cancelAnimationFrame.bind(window)
  const real = performance.now.bind(performance), epoch = Date.now() - real()
  let offset = 0, last = 0, running = false, virtual = 0, began = 0, ids = 1 << 30
  let queue = new Map(), due = new Map()
  const waiting = new Map()
  // 帧内时间几乎不动，免得本机忙时混进误差。超过 0.4 秒后照常走，按时间切片的循环不会卡死。
  const now = () => {
    if (!running) return Math.max(last, real() - offset)
    const spent = real() - began
    return virtual + Math.min(spent, 400) / 100 + Math.max(0, spent - 400)
  }
  performance.now = now
  Date.now = () => Math.floor(epoch + now())
  window.requestAnimationFrame = callback => {
    const id = ++ids
    if (running) queue.set(id, callback)
    else waiting.set(id, nativeFrame(time => {
      waiting.delete(id)
      if (running) queue.set(id, callback)
      else callback(last = Math.max(last, time - offset))
    }))
    return id
  }
  window.cancelAnimationFrame = id => {
    queue.delete(id)
    due.delete(id)
    if (waiting.has(id)) nativeCancel(waiting.get(id))
    waiting.delete(id)
  }
  const seen = {}
  Object.defineProperty(window, '__lp_pace__', { value: {
    // 本作每帧交给底座的两项：世界坐标，和自己头顶在舞台上的比例。
    pose(p) { seen.pose = [p.x, p.y, p.z] },
    head(room, heads) {
      const own = heads.find(h => h.sessionId === room?.me?.sessionId)
      if (own) seen.head = [own.x, own.y]
    },
    run: (hz, seconds) => new Promise(done => {
      const stage = document.querySelector('[data-game-stage]').getBoundingClientRect(), frames = []
      const start = virtual = now(), from = real()
      began = from
      running = true
      // 每帧之间让出一次，界面更新和房间消息照常处理。每四帧等一次真正的绘制，免得显卡积压。
      const channel = new MessageChannel(), next = () => frames.length % 4 ? channel.port2.postMessage(0) : nativeFrame(tick)
      const tick = () => {
        // 不比真实时间走得快，房间和动画才跟得上。
        if (real() - from + 2 < frames.length * 1000 / hz) return nativeFrame(tick)
        // 浏览器给的帧时刻只精确到 0.1 毫秒，照样取整，卡在步长边界上的写法才会露出来。
        virtual = Math.round((start + (frames.length + 1) * 1000 / hz) * 10) / 10
        began = real()
        due = queue
        queue = new Map()
        seen.pose = seen.head = undefined
        for (const callback of due.values()) try { callback(virtual) } catch (error) { reportError(error) }
        frames.push({ world: seen.pose, screen: seen.head && [seen.head[0] * stage.width, seen.head[1] * stage.height] })
        if (frames.length < hz * seconds) return next()
        channel.port1.close()
        last = virtual
        offset = real() - virtual
        running = false
        const rest = queue
        queue = new Map()
        for (const [id, callback] of rest) waiting.set(id, nativeFrame(time => { waiting.delete(id); callback(last = Math.max(last, time - offset)) }))
        done(frames)
      }
      channel.port1.onmessage = tick
      nativeFrame(tick)
    }),
  } })
}
// 在开发服送出的模块里加两行读数。作品文件和成品都不变。
export const tapped = source => source
  .replace(/\bpublish\s*\((\w+), \w+\) \{/, (head, pose) => head + ' window.__lp_pace__?.pose(' + pose + ');')
  .replace(/\bdraw\s*\((\w+), (\w+)\) \{/, (head, room, heads) => head + ' window.__lp_pace__?.head(' + room + ', ' + heads + ');')

const length = v => Math.hypot(...v), minus = (a, b) => a.map((n, i) => n - b[i])
const mean = list => list.reduce((sum, n) => sum + n, 0) / list.length
const rank = (list, p) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))]

// 一段连续位置匀不匀。加速、转弯和起伏在相邻几帧里变化平缓，减掉邻近平均后几乎不剩，忽走忽停会整个留下来。
// 取第 70 百分位，偶尔一次碰撞、震屏或拾取不影响结论。moving 可以传入另一路位置算出的移动帧。
export function measure(points, hz, moving) {
  const step = points.slice(1).map((p, i) => minus(p, points[i])), size = step.map(length)
  const around = Math.max(2, Math.round(hz / 12))
  const speed = size.map((_, i) => mean(size.slice(Math.max(0, i - around), i + around + 1)))
  const typical = rank(speed, .9)
  moving ??= speed.map(v => typical > 1e-6 && v > typical * .4)
  const bend = step.slice(1).map((d, i) => minus(d, step[i]))
  const rough = [], pace = []
  for (let i = 3; i < bend.length - 3; i++) {
    if (!moving.slice(i - 2, i + 4).every(Boolean)) continue
    const near = bend.slice(i - 3, i + 4)
    rough.push(length(bend[i].map((n, axis) => n - mean(near.map(b => b[axis])))))
    pace.push(speed[i])
  }
  const travel = length(minus(points.at(-1), points[0])), path = size.reduce((sum, n) => sum + n, 0)
  if (rough.length < Math.max(12, hz * .4)) return { frames: rough.length, travel, path, moving }
  const error = rank(rough, .7), perMs = mean(pace) * hz / 1000
  return { frames: rough.length, travel, path, moving, error, perSecond: perMs * 1000, ms: perMs > 1e-9 ? error / perMs : 0 }
}

// 一档的结论。上报的位置和屏幕位置都不匀是 step，只有屏幕位置在抖是 screen，画面匀但上报的位置没插值是 sent。
// 上报的位置不匀、屏幕位置没怎么动时，可能是镜头和人物一起顿，也可能画面其实插值了，分不清，记作 either。
export function judge(frames, hz) {
  const track = key => {
    const list = frames.map(f => f[key])
    // 个别帧没报时沿用上一帧。大多数帧都没有就当作没接。
    if (list.filter(Boolean).length < list.length * .9) return
    let kept = list.find(Boolean)
    return list.map(p => kept = p ?? kept)
  }
  const world = track('world'), screen = track('screen')
  const w = world && measure(world, hz), s = screen && measure(screen, hz, w?.ms === undefined ? undefined : w.moving)
  const base = w?.ms === undefined ? s : w
  if (base?.ms === undefined) return { hz, checked: false }
  const result = { hz, checked: true, ms: base.ms, px: s?.error }
  const shaky = s?.error > LIMIT_PX
  if (base === s) return { ...result, ...(hz >= SCREEN_HZ && shaky && s.ms > LIMIT_MS && { issue: 'step' }) }
  if (w.ms > LIMIT_MS) return { ...result, issue: shaky ? 'step' : s?.perSecond > 40 && s.ms < LIMIT_MS ? 'sent' : 'either' }
  return { ...result, ...(hz >= SCREEN_HZ && shaky && { issue: 'screen' }) }
}

const advice = {
  step: ['人物或昵称移动忽快忽慢', '固定步模拟要按剩余时间插值，人物、镜头、昵称和 publishPose 用同一个插值后的位置'],
  screen: ['人物走得匀，镜头或画面在抖', '镜头每帧跟随画出来的人物位置，不要按固定步更新'],
  either: ['交给 publishPose 的位置忽快忽慢', '先看画面：人物和镜头没插值就按剩余时间插值，已经插值就把画出来的位置交给 publishPose'],
  sent: ['自己画面是匀的，publishPose 收到的位置却没有插值，别人看会忽快忽慢', '把画出来的位置交给 publishPose'],
}
export function report(results) {
  const checked = results.filter(r => r.checked), missed = results.filter(r => !r.checked).map(r => r.hz)
  if (!checked.length) return ['没有核对移动是否均匀：角色没有持续移动。有连续移动的玩法请在 qa/game.mjs 写 move']
  const lines = Object.entries(advice).flatMap(([kind, [what, fix]]) => {
    const bad = checked.filter(r => r.issue === kind)
    return bad.length ? ['提醒：' + bad.map(r => r.hz + 'Hz').join('、') + ' 下' + what + '，误差约 ' +
      (kind === 'screen' ? Math.max(...bad.map(r => r.px)).toFixed(1) + ' 像素' : Math.round(Math.max(...bad.map(r => r.ms))) + ' 毫秒的路程') + '。' + fix] : []
  })
  if (!lines.length) lines.push(checked.map(r => r.hz).join('、') + 'Hz 下移动均匀')
  if (missed.length) lines.push(missed.join('、') + 'Hz 移动不够久，没有核对')
  return lines
}

export default async function pace(kit) {
  const page = await kit.phone()
  await page.addInitScript(clock)
  let taps = 0
  await page.route(url => url.pathname === '/src/presence.ts', async route => {
    const response = await route.fetch(), body = tapped(await response.text())
    taps = body.split('__lp_pace__').length - 1
    await route.fulfill({ response, body })
  })
  await kit.enter(page)
  if (taps < 2) return kit.note('没有核对移动是否均匀：底座的 src/presence.ts 缺失或改动过，读不到位置')
  await page.waitForTimeout(500)
  const run = (hz, seconds) => page.evaluate(([hz, seconds]) => window.__lp_pace__.run(hz, seconds), [hz, seconds])
  const far = frames => {
    const points = frames.map(f => f.world ?? f.screen).filter(Boolean)
    const found = points.length > frames.length * .9 && measure(points, 60)
    return found && found.ms !== undefined && found.travel > found.path * .5 ? found.travel : 0
  }

  // 让角色持续移动。turn 逐次加一，单双数方向相反，免得一直顶着墙。
  let hold = kit.hooks.move && (async turn => await kit.hooks.move(page, kit, turn) ?? (() => {}))
  if (!hold) {
    const { width, height } = page.viewportSize(), touch = await kit.fingers(page)
    const press = (x, y, dx, dy) => async turn => {
      const side = turn % 2 ? -1 : 1, clamp = (n, most) => Math.round(Math.max(2, Math.min(most - 2, n)))
      await touch.start({ id: 1, x: Math.round(x), y: Math.round(y) })
      for (const part of [.4, .7, 1]) await touch.move({ id: 1, x: clamp(x + dx * part * side, width), y: clamp(y + dy * part * side, height) })
      return () => touch.end()
    }
    const find = async () => {
      const mark = await page.locator('[data-lp-core^="drag"]').filter({ visible: true }).first().boundingBox({ timeout: 300 }).catch(() => null)
      const spots = [...(mark ? [[mark.x + mark.width / 2, mark.y + mark.height / 2]] : []), [width / 2, height * .68], [width * .22, height * .78]]
      const idle = far(await run(60, .6))
      for (const [x, y] of spots) for (const [dx, dy] of [[0, -64], [64, 0]]) {
        const move = press(x, y, dx, dy), release = await move(0)
        const went = far(await run(60, .6))
        await release()
        if (went > idle * 3 && went > 0) return move
      }
      // 不用按也一直往前走的，如跑酷。
      if (idle) return async () => () => {}
    }
    hold = await find()
    // 有的作品做完第一步才放开移动。
    if (!hold && await kit.firstAction(page, 3).then(() => true, () => false)) hold = await find()
  }

  // 先测最容易出问题的高刷新率。走进商店、掉下去之类走不动时重新进一次，最多两次。
  const results = []
  let again = 2
  for (const hz of hold ? [...rates].reverse() : []) {
    let result
    for (let turn = 0; turn < 4 && !result?.checked; turn++) {
      if (turn === 2) {
        if (!again) break
        again--
        await kit.enter(page)
        await page.waitForTimeout(500)
      }
      const release = await hold(results.length + turn)
      try { result = judge((await run(hz, 1.5)).slice(Math.round(hz * .3)), hz) } finally { await release() }
    }
    console.log(JSON.stringify(result))
    results.unshift(result)
  }
  await kit.shot(page, 'pace')
  for (const line of report(results)) kit.note(line)
}
