// Injected only in this headless QA page. No counters enter player builds.
function instrument() {
  const stats = window.__v4Perf = { tasks: [], draws: 0, triangles: 0, frames: [] }
  stats.longTasks = PerformanceObserver.supportedEntryTypes.includes('longtask')
  if (stats.longTasks) new PerformanceObserver(list => {
    for (const task of list.getEntries()) stats.tasks.push({ at: task.startTime, ms: task.duration })
  }).observe({ type: 'longtask', buffered: true })
  for (const proto of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
    if (!proto) continue
    for (const key of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
      const original = proto[key]
      if (!original) continue
      proto[key] = function (...args) {
        const n = args[key.startsWith('drawArrays') ? 2 : 1]
        const faces = args[0] === 4 ? Math.floor(n / 3) : [5, 6].includes(args[0]) ? Math.max(0, n - 2) : 0
        stats.draws++
        stats.triangles += faces * (key.endsWith('Instanced') ? args.at(-1) : 1)
        return original.apply(this, args)
      }
    }
  }
  let last
  function frame(now) {
    if (last !== undefined && stats.sampling) {
      stats.frames.push({ ms: now - last, draws: stats.draws, triangles: stats.triangles })
    }
    if (!stats.ready && window[Symbol.for('seedleap.loopit.game-ready.v1')]?.get(document)?.ready) stats.ready = now
    last = now
    stats.draws = stats.triangles = 0
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

async function sample(page, kit) {
  const before = await kit.stage(page)
  const metrics = await page.evaluate(async () => {
    const stats = window.__v4Perf
    const start = performance.now()
    stats.frames = []
    stats.sampling = true
    await new Promise(resolve => setTimeout(resolve, 3000))
    stats.sampling = false
    const samples = stats.frames.slice(1)
    const values = key => samples.map(f => f[key]).sort((a, b) => a - b)
    const at = (field, p) => values(field)[Math.ceil(samples.length * p) - 1] ?? null
    const gl = samples.some(f => f.draws)
    return {
      samples: samples.length, p50Ms: at('ms', .5), p95Ms: at('ms', .95),
      longTasks: stats.longTasks ? stats.tasks.filter(t => t.at >= start).length : null,
      webglDrawsP95: gl ? at('draws', .95) : null, trianglesP95: gl ? at('triangles', .95) : null,
    }
  })
  const after = await kit.stage(page)
  return { players: [before.players, after.players], visibleNames: after.heads.filter(h => h.shown).length, ...metrics }
}

export default async function perf(kit) {
  const page = await kit.phone()
  await page.addInitScript(instrument)
  await kit.enter(page)
  // Chrome can publish the paint entry several frames after the ready marker.
  await page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint').length > 0,
    undefined, { timeout: 1500 }).catch(() => {})
  const startup = await page.evaluate(() => ({
    fcpMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
    readyMs: window.__v4Perf.ready ?? null,
    longTasks: window.__v4Perf.longTasks ? window.__v4Perf.tasks.length : null,
  }))
  const solo = await sample(page, kit)
  const room = (await kit.stage(page)).room
  const others = []
  try {
    while (others.length < 7) {
      const peer = await kit.client('QA ' + (others.length + 2))
      if (peer.roomId !== room) break
      others.push(peer)
    }
  } catch { kit.note('未凑满目标人数，按实际房间人数报告') }
  const timer = setInterval(() => {
    const t = Math.round(performance.now())
    others.forEach((peer, i) => peer.send('input', { type: '__pose', t, x: .14 + .24 * (i % 4),
      y: .4 + .2 * Math.floor(i / 4) + .08 * Math.sin(t / 400 + i), z: 0, yaw: 0 }))
  }, 60)
  try {
    await page.waitForTimeout(700)
    const group = await sample(page, kit)
    kit.note('本机开发服，单位 ms。' + JSON.stringify({ startup, solo, group },
      (_, n) => typeof n === 'number' ? Math.round(n * 10) / 10 : n))
  } finally { clearInterval(timer) }
}
