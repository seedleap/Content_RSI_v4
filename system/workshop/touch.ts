import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium, type Page } from 'playwright'
import { openGame } from './check.ts'
import type { Evidence } from './ledger.ts'
import { cleanEnv, type Report } from './runtime.ts'

type Point = { id:number, x:number, y:number }
type TouchType = 'touchStart'|'touchMove'|'touchEnd'|'touchCancel'
type Replay = { core:'verified', action:string, steps:number } | { core:'unverified', problem:string }

// 在本地页的 SDK 出口只记录首个核心操作，不读取其他字段。
export async function watchCore(page: Page) {
  const key = '__lp_core_' + randomUUID().replaceAll('-', '')
  await page.addInitScript(key => {
    const seen: string[] = []
    Object.defineProperty(window, key, { value: () => seen.slice() })
    Object.defineProperty(window, 'postToNative', { value: (channel: string, e: { event_type?: string, element_id?: string, element_type?: string }) => {
      if (channel === 'a_loopit_project_event' && e?.element_type === 'game' && e.event_type === 'first_core_action') seen.push(String(e.element_id))
    } })
  }, key)
  return () => page.evaluate(key => (window as unknown as Record<string, (() => string[]) | undefined>)[key]?.() ?? [], key)
}

// 底座只在正式局调用 firstAction 时发出 first_core_action。按作品标出的路径真实触控，
// 证明新玩家从开局能走到一次被认可的核心操作。未证实不算环境错误，交给返修或人工确认。
const gestures = /^(?:tap|hold|drag-(?:up|down|left|right))$/
const directions: Record<string, [number, number]> = { 'drag-up':[0,-1], 'drag-down':[0,1], 'drag-left':[-1,0], 'drag-right':[1,0] }
export async function replayCore(page: Page, seen: () => Promise<string[]>, log: Report, limit = 8): Promise<Replay> {
  const core = page.locator('[data-lp-core]:visible')
  const enter = page.locator('[data-lp-enter]:visible')
  const gap = (problem: string): Replay => ({ core:'unverified', problem:'首个核心操作回放未通过：' + problem +
    '。请按 INTEGRATION.md 的“首个核心操作回放”给玩家下一步要触碰的真实目标标 data-lp-core，正式操作经服务端确认后才调用 firstAction' })
  const recorded = async (ms: number) => {
    for (const end = Date.now() + ms; ; await page.waitForTimeout(100)) {
      const actions = await seen()
      if (actions.length || Date.now() > end) return actions
    }
  }
  await page.waitForTimeout(500)
  if ((await seen()).length) return gap('没有任何触控就记录了首个核心操作')
  const cdp = await page.context().newCDPSession(page)
  const send = (type: TouchType, ...touchPoints: Point[]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
  try {
    for (let step = 1; step <= limit; step++) {
      if (!await enter.or(core).first().waitFor({ timeout:8000 }).then(() => true, () => false))
        return gap(step === 1 ? '正式局中找不到可见的 data-lp-core 标记' : '第 ' + (step - 1) + ' 步后找不到下一处标记，正式局仍未记录 first_core_action')
      const opening = await enter.count() > 0
      const target = opening ? enter.first() : core.first()
      const raw = opening ? 'tap' : (await target.getAttribute('data-lp-core'))?.trim()
      const kind = !raw || raw === 'true' ? 'tap' : raw
      if (!gestures.test(kind)) return gap('data-lp-core="' + kind.slice(0, 40) + '" 不是 tap、hold 或 drag-up、drag-down、drag-left、drag-right')
      const box = await target.boundingBox()
      const { width, height } = page.viewportSize()!
      const x = box ? box.x + box.width / 2 : -1, y = box ? box.y + box.height / 2 : -1
      if (!box || x < 0 || y < 0 || x >= width || y >= height) return gap('第 ' + step + ' 步的标记中心不在屏幕内')
      let point: Point = { id:1, x:Math.round(x), y:Math.round(y) }
      await send('touchStart', point)
      const direction = directions[kind]
      if (direction) {
        const reach = Math.max(box.width, box.height, 60)
        for (let i = 1; i <= 6; i++) {
          point = { id:1, x:Math.min(width - 1, Math.max(0, Math.round(x + direction[0] * reach * i / 6))),
            y:Math.min(height - 1, Math.max(0, Math.round(y + direction[1] * reach * i / 6))) }
          await send('touchMove', point)
          await page.waitForTimeout(40)
        }
        await page.waitForTimeout(500)
      } else await page.waitForTimeout(kind === 'hold' ? 800 : 60)
      await send('touchEnd', point)
      if (!(await recorded(2500)).length) continue
      await page.waitForTimeout(600)
      const actions = await seen()
      if (actions.length !== 1) return gap('一次挂载记录了 ' + actions.length + ' 次首个核心操作')
      log('首个核心操作回放通过，' + step + ' 步真实触控后底座在正式局记录 ' + actions[0].slice(0, 64))
      return { core:'verified', action:actions[0], steps:step }
    }
    return gap('按标记真实触控 ' + limit + ' 步后，正式局仍未记录 first_core_action')
  } finally {
    await send('touchCancel').catch(() => {})
    await cdp.detach().catch(() => {})
  }
}

// CDP sends two concurrent contacts through Chrome's gesture recognizer.
// Dispatching click or tapping the controls one after another masks the Android failure.
export async function checkTouch(page: Page, log: Report): Promise<Evidence['touch']> {
  const stick = page.locator('[data-lp-stick]:visible')
  const action = page.locator('[data-lp-action]:visible')
  const enter = page.locator('[data-lp-enter]:visible')
  const single = page.locator('[data-lp-single]:visible')
  for (let i = 0; ; i++) {
    await stick.or(enter).or(single).first().waitFor({timeout: 8000}).catch(() => {
      throw Error('未找到移动控件 data-lp-stick，请按 INTEGRATION.md 接入双指验收')
    })
    if (await single.count()) {
      const reason = (await single.getAttribute('data-lp-single'))?.trim()
      assert.ok(reason && !await stick.count() && !await action.count(), '单指玩法需要注明原因，不能同时声明组合操作')
      log('无需组合操作，' + reason.slice(0, 100))
      return 'single'
    }
    if (await stick.count()) break
    assert.ok(i < 4, '从开局入口未能进入双指操作场景')
    await enter.tap({timeout: 4000})
    await enter.waitFor({ state: 'hidden', timeout: 8000 })
  }
  await action.waitFor({timeout: 5000}).catch(() => { throw Error('需要一个可见的 data-lp-action 动作按钮') })
  const pad = await stick.boundingBox(), button = await action.boundingBox()
  assert.ok(pad && button, '摇杆和动作按钮必须同时可见')
  const first = { id: 1, x: pad.x + pad.width / 2, y: pad.y + pad.height / 2 }
  const moving = { ...first, x: first.x + pad.width * 0.35 }
  const second = { id: 2, x: button.x + button.width / 2, y: button.y + button.height / 2 }
  const count = async () => {
    const value = await action.getAttribute('data-lp-action', { timeout: 2000 })
    assert.ok(value && /^\d+$/.test(value), 'data-lp-action 应记录实际动作累计次数')
    return Number(value)
  }
  const expectStick = async (state: 'moving' | 'idle', message: string) => {
    await page.locator('[data-lp-stick="' + state + '"]:visible').waitFor({timeout: 1800})
      .catch(() => { throw Error(message) })
  }
  const cdp = await page.context().newCDPSession(page)
  const send = (type: 'touchStart'|'touchMove'|'touchEnd'|'touchCancel', ...touchPoints: typeof first[]) =>
    cdp.send('Input.dispatchTouchEvent', {type, touchPoints})
  try {
    await expectStick('idle', '摇杆初始状态应为 idle')
    await send('touchStart', first)
    await send('touchMove', moving)
    await expectStick('moving', '按住并拖动摇杆后，游戏没有读到移动输入')
    const before = await count()
    await send('touchStart', moving, second)
    await send('touchEnd', second)
    await page.waitForFunction(n => [...document.querySelectorAll('[data-lp-action]')].some(el =>
      el.getClientRects().length && Number(el.getAttribute('data-lp-action')) > n), before, { timeout: 2200 })
      .catch(() => { throw Error('按住移动时第二指没有触发动作，检查是否只监听 click 或过滤了副指') })
    await expectStick('moving', '松开动作指后，仍按住的摇杆被清空')
    await send('touchEnd', moving)
    await expectStick('idle', '松开摇杆后仍在移动')
    assert.equal(await count(), before + 1, '点按一次应只触发一次动作')
    await send('touchStart', first)
    await send('touchMove', moving)
    await expectStick('moving', '第二次按下摇杆未响应')
    await send('touchCancel')
    await expectStick('idle', '触摸取消后仍在移动')
    log('双指实测通过，移动中触发一次动作，松开动作指继续移动，松杆和取消均归零')
    return 'combo'
  } finally {
    await send('touchCancel').catch(() => {})
    await cdp.detach().catch(() => {})
  }
}

// Use a fresh local room for gameplay input so it cannot affect the network checks.
// Each check opens a new player, so the replay starts from a fresh game.
export async function verifyTouch(cwd: string, signal: AbortSignal, log: Report): Promise<Evidence> {
  signal.throwIfAborted()
  const local = openGame(cwd, signal, log, true)
  try {
    const url = await local.ready
    const browser = await chromium.launch({channel: process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env: cleanEnv()})
    const close = () => void browser.close().catch(() => {})
    signal.addEventListener('abort', close, {once:true})
    try {
      signal.throwIfAborted()
      const errors: string[] = []
      const open = async (watch: boolean) => {
        const page = await browser.newPage({locale:'zh-CN', viewport:{width:390,height:844}, isMobile:true, hasTouch:true})
        page.on('pageerror', error => errors.push(error.message))
        const seen = watch ? await watchCore(page) : async () => []
        await page.goto(url, {waitUntil:'domcontentloaded',timeout:48000})
        await page.locator('[data-game-stage][data-control-mode="live"]').waitFor({timeout:50000})
        return {page, seen}
      }
      const first = await open(true)
      const core = await replayCore(first.page, first.seen, log)
      assert.deepEqual(errors, [], '首个核心操作回放期间游戏脚本报错 ' + errors.join(' ').slice(0, 250))
      await first.page.close()
      const {page} = await open(false)
      const touch = await checkTouch(page, log)
      assert.deepEqual(errors, [], '组合操作期间游戏脚本报错 ' + errors.join(' ').slice(0, 250))
      return {...core, touch}
    } finally {
      signal.removeEventListener('abort', close)
      await browser.close()
    }
  } finally { await local.close() }
}
