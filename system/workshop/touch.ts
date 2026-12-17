import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright'
import { openGame } from './check.ts'
import { cleanEnv, type Report } from './runtime.ts'

// CDP sends two concurrent contacts through Chrome's gesture recognizer.
// Dispatching click or tapping the controls one after another masks the Android failure.
export async function checkTouch(page: Page, log: Report) {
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
      return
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
  } finally {
    await send('touchCancel').catch(() => {})
    await cdp.detach().catch(() => {})
  }
}

// Use a fresh local room for gameplay input so it cannot affect the network checks.
export async function verifyTouch(cwd: string, signal: AbortSignal, log: Report) {
  signal.throwIfAborted()
  const local = openGame(cwd, signal, log, true)
  try {
    const url = await local.ready
    const browser = await chromium.launch({channel: process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env: cleanEnv()})
    const close = () => void browser.close().catch(() => {})
    signal.addEventListener('abort', close, {once:true})
    try {
      signal.throwIfAborted()
      const page = await browser.newPage({locale:'zh-CN', viewport:{width:390,height:844}, isMobile:true, hasTouch:true})
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(url, {waitUntil:'domcontentloaded',timeout:48000})
      await page.locator('[data-game-stage][data-control-mode="live"]').waitFor({timeout:50000})
      await checkTouch(page, log)
      assert.deepEqual(errors, [], '组合操作期间游戏脚本报错 ' + errors.join(' ').slice(0, 250))
    } finally {
      signal.removeEventListener('abort', close)
      await browser.close()
    }
  } finally { await local.close() }
}
