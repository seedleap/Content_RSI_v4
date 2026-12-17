import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { advanceLocal } from '../../method/foundation/1214/src/prejoinPractice.ts'
import { checkTouch } from '../workshop/touch.ts'
import { cleanEnv } from '../workshop/runtime.ts'

test('local movement advances every display frame without changing speed', () => {
  for (const frames of [[1000/60], [1000/90], [1000/120], [16,19,14,18,22,11]]) {
    let position = 0, time = 0
    for (let i = 0; i < 120; i++) {
      const dt = frames[i % frames.length] / 1000
      const previous = position
      advanceLocal(dt, seconds => {
        assert.ok(seconds > 0 && seconds <= 1/60 + 1e-10)
        position += seconds * 12.6
      })
      time += dt
      assert.ok(position > previous)
      assert.ok(Math.abs(position - 12.6 * time) < 1e-9)
    }
  }
  let elapsed = 0
  for (const dt of [0, -1, NaN, Infinity, 3]) advanceLocal(dt, seconds => { elapsed += seconds })
  assert.ok(Math.abs(elapsed - 0.1) < 1e-9)
})

test('Chrome multi-touch rejects click-only actions and keeps joystick and button releases independent', async t => {
  const browser = await chromium.launch({channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env:cleanEnv()})
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport:{width:390,height:844}, isMobile:true, hasTouch:true })
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  const module = stripTypeScriptTypes(readFileSync(new URL('../../method/foundation/1214/src/prejoinPractice.ts',import.meta.url), 'utf8'))
  async function setup(clickOnly: boolean) {
    await page.goto('about:blank')
    await page.setContent(`<meta name="viewport" content="width=device-width">
      <style>button,div{position:absolute;top:600px;width:80px;height:80px;touch-action:none}</style>
      <div data-lp-stick="idle" style="left:20px"></div>
      <button type="button" data-lp-action="0" style="left:280px">Jump</button>`)
    await page.addScriptTag({type:'module',content:module + `
      const pad = document.querySelector('div'), action = document.querySelector('button')
      const resets = new Set()
      const game = createPrejoinPractice(() => {}, cb => {resets.add(cb); return () => resets.delete(cb)})
      game.setMode('live')
      const motion = game.createMotion({live: (_, held) => held})
      motion.bindPointer(pad, e => e.clientX - 60)
      function draw() {
        pad.dataset.lpStick = Math.abs(motion.frame(performance.now())) > 6 ? 'moving' : 'idle'
        requestAnimationFrame(draw)
      }
      draw()
      const jump = () => {
        action.dataset.lpAction = String(+action.dataset.lpAction + 1)
        action.dataset.end = 'held'
      }
      if (${clickOnly}) action.onclick = jump
      else game.bindAction(action, jump, cancelled => { action.dataset.end = cancelled ? 'cancel' : 'up' })
      window.addEventListener('blur', () => { for (const reset of resets) reset() })
      document.body.dataset.ready = 'true'
    `})
    await page.locator('[data-ready]').waitFor({state:'attached',timeout:4000})
  }
  await setup(true)
  await assert.rejects(checkTouch(page, () => {}), /第二指没有触发动作/)
  await setup(false)
  await checkTouch(page, () => {})
  const button = page.locator('button')
  await button.tap()
  assert.equal(await button.getAttribute('data-lp-action'), '2')
  await button.press('Enter')
  assert.equal(await button.getAttribute('data-lp-action'), '3')
  const cdp = await page.context().newCDPSession(page)
  const pad = { x:86, y:630, id:1 }, action = { x:315, y:630, id:2 }
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart', touchPoints:[pad]})
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart', touchPoints:[pad,action]})
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd', touchPoints:[pad]})
  await page.locator('[data-lp-stick="idle"]').waitFor()
  assert.equal(await button.getAttribute('data-end'), 'held')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd', touchPoints:[action]})
  assert.equal(await button.getAttribute('data-end'), 'cancel')
  assert.equal(await button.getAttribute('data-lp-action'), '4')
  assert.deepEqual(errors, [])
})
