import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { advanceLocal } from '../../method/foundation/1214/src/prejoinPractice.ts'
import { acceptanceViewport, replayCore, watchCore } from '../workshop/touch.ts'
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

// The SDK outlet is the only evidence. Each page reports like the foundation does after a confirmed action.
test('core replay follows the marked path with real touches until the first core action is recorded', async t => {
  const browser = await chromium.launch({channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env:cleanEnv()})
  t.after(() => browser.close())
  const report = (id: string) => `window.postToNative('a_loopit_project_event',{event_type:'first_core_action',element_id:'${id}',element_type:'game',raw:'{}'})`
  async function replay(body: string, limit?: number) {
    const page = await browser.newPage({ viewport:acceptanceViewport, isMobile:true, hasTouch:true })
    try {
      const seen = await watchCore(page)
      await page.route('http://replay.test/', route => route.fulfill({contentType:'text/html', body:
        '<meta name="viewport" content="width=device-width"><style>[data-lp-core],[data-lp-enter]{position:absolute;left:120px;top:500px;width:120px;height:80px}</style>' + body}))
      await page.goto('http://replay.test/')
      const log: string[] = []
      return {result: await replayCore(page, seen, s => log.push(s), limit), log}
    } finally { await page.close() }
  }

  // Start screen, then a button whose result arrives after a server round trip.
  const steps = await replay(`<button data-lp-enter onclick="this.remove();document.querySelector('[hidden]').hidden=false">Start</button>
    <button hidden data-lp-core onclick="setTimeout(()=>{${report('jump')}},150)">Jump</button>`)
  assert.deepEqual(steps.result, {core:'verified', action:'jump', steps:2})
  assert.match(steps.log[0], /2 步真实触控/)

  const drag = await replay(`<div data-lp-core="drag-right" ontouchstart="this.x=event.touches[0].clientX"
    ontouchend="if(event.changedTouches[0].clientX-this.x>80){${report('launch')}}"></div>`)
  assert.deepEqual(drag.result, {core:'verified', action:'launch', steps:1})
  const hold = await replay(`<div data-lp-core="hold" ontouchstart="this.t=performance.now()"
    ontouchend="if(performance.now()-this.t>600){${report('charge')}}"></div>`)
  assert.deepEqual(hold.result, {core:'verified', action:'charge', steps:1})

  const gaps: [string, RegExp, number?][] = [
    ['<button data-first-play>A</button><button data-first-play>B</button>',/目标不唯一/],
    ['<button data-first-play>no receipt</button>',/仍未记录/,1],
    ['<button data-lp-core onclick="">Jump</button>', /按标记真实触控 2 步后/, 2],
    [`<button data-lp-core>Jump</button><script>${report('auto')}</script>`, /没有任何触控/],
    [`<button data-lp-core onclick="${report('a')};${report('a')}">Jump</button>`, /记录了 2 次/],
    ['<button data-lp-core="swipe">Jump</button>', /不是 tap/],
    ['<button data-lp-core style="top:900px">Jump</button>', /不在屏幕内/],
    ['<button onclick="">Jump</button>', /找不到可见的 data-lp-core/],
  ]
  const legacy=await replay(`<button data-first-play="run" onclick="${report('stride')}">Run</button>`)
  assert.deepEqual(legacy.result,{core:'verified',action:'stride',steps:1})
  const prefer=await replay(`<button data-first-play>Old</button><button data-lp-core onclick="${report('jump')}">Jump</button>`)
  assert.deepEqual(prefer.result,{core:'verified',action:'jump',steps:1})
  for (const [body, problem, limit] of gaps) {
    const {result} = await replay(body, limit)
    assert.equal(result.core, 'unverified', body)
    if (result.core === 'unverified') {
      assert.match(result.problem, problem)
      assert.match(result.problem, /INTEGRATION\.md/)
    }
  }
})
