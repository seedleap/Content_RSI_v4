// 本机自测入口：pnpm qa [套件…]，--list 列出套件。
// 每个套件用独立的本机房间和浏览器，这里只回一行结论，明细、截图和拼图在 .screenshots/qa/。
import { fork } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// 工坊用自己的套件核对作品副本时，LP_QA_ROOT 指向那份副本：钩子、房间和截图都用副本里的。
const root = process.env.LP_QA_ROOT ? resolve(process.env.LP_QA_ROOT) : dirname(here)
const out = join(root, '.screenshots', 'qa')
const order = ['core', 'room', 'share', 'full', 'offline', 'layout', 'pace', 'shop']
const load = async file => (await import(pathToFileURL(file).href)).default

// suites/ 是底座的通用套件，own/ 是本作自写的套件，两边共用 kit.mjs。
function suites() {
  const list = dir => existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.mjs')).map(f => f.slice(0, -4)).sort() : []
  // shop 只给开启内购的作品。
  const sells = existsSync(join(root, 'public/commerce.json'))
  const base = list(join(here, 'suites')).filter(name => name !== 'shop' || sells), own = list(join(root, 'qa/own'))
  const clash = own.find(name => base.includes(name))
  if (clash) throw new Error('qa/own/' + clash + '.mjs 与通用套件同名，请换个名字')
  return [...order.filter(name => base.includes(name)), ...base.filter(name => !order.includes(name))]
    .map(name => ({ name, file: join(here, 'suites', name + '.mjs') }))
    .concat(own.map(name => ({ name, file: join(root, 'qa/own', name + '.mjs') })))
}
const brief = error => String(error?.message ?? error).split('\n').map(s => s.trim()).filter(Boolean)[0]?.slice(0, 300) ?? '未知错误'

// 失败当时的事实：最近的事件和每帧用时。一秒内挤满 8 条普通事件是被限流，有连接变化是断过线，每帧用时很长是画面跟不上。
async function facts(kit, page) {
  const recent = (await kit.events(page)).slice(-24)
    .map(e => (e.at / 1000).toFixed(2) + ' 秒 ' + [e.event_type, e.element_id, e.data.outcome ?? e.data.state ?? e.data.mode].filter(Boolean).join(' '))
  const frame = await page.evaluate(() => new Promise(done => {
    const at = [], tick = time => { if (at.push(time) < 13) requestAnimationFrame(tick); else done(Math.round((at.at(-1) - at[0]) / 12)) }
    requestAnimationFrame(tick)
    setTimeout(() => done(), 3000)
  }))
  return '每帧 ' + (frame ? frame + ' 毫秒' : '超过 250 毫秒') + '，最近的事件：' + (recent.join('；') || '无')
}
// 子进程：跑一个套件。失败时给每台还开着的手机留一张截图、当时的通用状态和最近的事件。
async function one(name, file) {
  let kit
  try {
    // 早期作品没有 qa/，按没写钩子处理。
    const game = join(root, 'qa/game.mjs')
    const hooks = existsSync(game) ? await load(game).catch(error => { throw new Error('qa/game.mjs 无法加载：' + brief(error)) }) ?? {} : {}
    const reason = hooks.skip?.[name]
    if (reason) return process.send({ skip: String(reason) })
    const { default: run, env } = await import(pathToFileURL(file).href)
    if (typeof run !== 'function') throw new Error('套件需要默认导出一个 async 函数')
    const { open } = await import('./kit.mjs')
    kit = await open(name, hooks, env)
    await run(kit)
    const errors = kit.pages().reduce((sum, page) => sum + kit.errors(page).length, 0)
    if (errors) kit.note('页面报错 ' + errors + ' 条，见日志')
    process.send({ notes: kit.notes })
  } catch (error) {
    console.log(error)
    const shots = []
    for (const [i, page] of (kit?.pages() ?? []).entries()) {
      console.log('手机 ' + (i + 1), JSON.stringify(await kit.stage(page).catch(() => null)))
      console.log('手机 ' + (i + 1), await facts(kit, page).catch(cause => '没有取到事件：' + brief(cause)))
      const path = await kit.shot(page, name + '-fail-' + (i + 1)).catch(() => null)
      if (path) shots.push(path)
    }
    process.exitCode = 1
    process.send({ error: brief(error), shots })
  } finally { await kit?.close() }
}

async function supervise(suite, seconds) {
  const started = Date.now()
  const log = createWriteStream(join(out, suite.name + '.log'))
  // 独立进程组：超时后连同它启动的本机房间和浏览器一起结束。
  const child = fork(fileURLToPath(import.meta.url), [], {
    cwd: root, env: { ...process.env, LP_QA_SUITE: suite.name, LP_QA_FILE: suite.file }, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout.pipe(log, { end: false })
  child.stderr.pipe(log, { end: false })
  const stop = () => {
    try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL') } catch { /* 已全部退出 */ }
  }
  let verdict, late = false, lingered = false
  let timer = setTimeout(() => { late = true; stop() }, seconds * 1000)
  // 结论已经得出，只剩关浏览器和房间。偶尔会卡在这一步，到点直接结束，以结论为准，不算没跑完。
  child.on('message', message => {
    verdict = message
    clearTimeout(timer)
    timer = setTimeout(() => { lingered = true; stop() }, 10000)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop(); process.exit(130) })
  const closed = new Promise(resolve => child.once('close', resolve))
  const code = await new Promise(resolve => child.once('exit', resolve))
  clearTimeout(timer)
  // 套件进程已结束，它启动的本机房间和浏览器不留在后台。之后再等输出和结论收齐。
  stop()
  await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))])
  for (const signal of ['SIGINT', 'SIGTERM']) process.removeAllListeners(signal)
  await new Promise(resolve => log.end(resolve))
  const took = '（' + ((Date.now() - started) / 1000).toFixed(0) + ' 秒）'
  const where = '.screenshots/qa/' + suite.name + '.log'
  if (verdict?.skip) return { state: 'skipped', line: suite.name + ' 跳过：' + verdict.skip }
  if (verdict?.notes && (code === 0 || lingered))
    return { state: 'passed', line: suite.name + ' 通过' + took + (verdict.notes.length ? ' ' + verdict.notes.join('；') : '') }
  const problem = late ? seconds + ' 秒内没有跑完' : verdict?.error ?? '套件异常退出，退出码 ' + code
  return { state: 'failed', line: suite.name + ' 未通过：' + problem + '。明细 ' + where +
    (verdict?.shots?.length ? '，截图 ' + verdict.shots.join(' ') : '') }
}

async function main(args) {
  const all = suites()
  if (args.includes('--list')) return console.log(all.map(suite => suite.name).join('\n'))
  const unknown = args.filter(name => !all.some(suite => suite.name === name))
  if (unknown.length) throw new Error('没有这个套件：' + unknown.join('、') + '。可用：' + all.map(suite => suite.name).join('、'))
  const chosen = args.length ? all.filter(suite => args.includes(suite.name)) : all
  // layout 要走完 15 种语言，其中五种走五档尺寸，界面多的作品在忙的机器上会超过 300 秒。
  const limit = name => Number(process.env.LP_QA_TIMEOUT) > 0 ? Number(process.env.LP_QA_TIMEOUT) : name === 'layout' ? 900 : 300
  mkdirSync(out, { recursive: true })
  const count = { passed: 0, failed: 0, skipped: 0 }
  for (const suite of chosen) {
    const result = await supervise(suite, limit(suite.name))
    count[result.state]++
    console.log(result.line)
  }
  console.log('自测合计：' + count.passed + ' 通过，' + count.failed + ' 未通过，' + count.skipped + ' 跳过')
  if (count.failed) process.exitCode = 1
}

if (process.env.LP_QA_SUITE && process.send) await one(process.env.LP_QA_SUITE, process.env.LP_QA_FILE)
else await main(process.argv.slice(2)).catch(error => { console.error(brief(error)); process.exitCode = 1 })
