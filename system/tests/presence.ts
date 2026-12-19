import assert from 'node:assert/strict'
import { chromium, type Browser, type Page } from 'playwright'
import { openGame } from '../workshop/check.ts'
import { cleanEnv } from '../workshop/runtime.ts'

// 底座回归，只跑 writeProbe 的样例。连接、练习和回座都由固定的底座文件实现，
// 逐作验收不再重复检查。
type Link = (action:'drop'|'online') => Promise<void>
const roomId = (page:Page) => new URL(page.url()).searchParams.get('roomId')
const stage = '[data-game-stage][data-lp-version="1214"]'
async function mode(page:Page, value:'practice'|'live', timeout=40000) {
  await page.locator(stage+'[data-control-mode="'+value+'"][data-paused="false"][data-can-move="true"]').waitFor({state:'attached',timeout})
}
async function notice(page:Page) {
  await page.locator('[data-lp-notice]').first().waitFor({state:'visible',timeout:6000})
  const problem = await page.evaluate(() => {
    const entries = document.querySelectorAll('[data-lp-notice]')
    if (entries.length !== 1) return '同时出现多个联网提示'
    const box = entries[0].getBoundingClientRect()
    if (box.left < 0 || box.right > innerWidth + 1 || box.top < 0 || box.bottom > innerHeight + 1) return '联网提示超出屏幕'
    for (const el of document.querySelectorAll('[data-lp-guide]')) {
      if (el.getClientRects().length && getComputedStyle(el).visibility === 'visible') return '联网提示与玩法指引同时显示'
    }
    return ''
  })
  assert.ok(!problem, problem)
}

// 1214 在入座时已允许立即重连。只等待指定的断网时长，其余步骤都看页面状态。
async function reconnect(page:Page, link:Link, offlineMs:number, timeout?:number) {
  const before = roomId(page)
  assert.ok(before, '缺少实际房间号')
  await link('drop')
  await mode(page, 'practice', 8000)
  await notice(page)
  await page.waitForTimeout(offlineMs)
  await link('online')
  await mode(page, 'live', timeout)
  await page.locator('[data-lp-notice]:not([data-lp-notice="feedback"])').waitFor({state:'hidden',timeout:12000})
  const after = roomId(page)
  assert.ok(after, '恢复联网后缺少实际房间号')
  return {before, after}
}

// 只断开这个临时开发服的游戏连接，页面、Vite 和本机网络保持在线。
async function firstJoin(browser:Browser, url:string, link:Link) {
  const page = await browser.newPage({locale:'zh-CN', viewport:{width:400,height:580}, isMobile:true, hasTouch:true})
  const errors:string[] = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    await link('drop')
    await page.goto(url, {waitUntil:'domcontentloaded', timeout:45000})
    await mode(page, 'practice', 12000)
    await notice(page)
    await link('online')
    await mode(page, 'live')
    const {before, after} = await reconnect(page, link, 1100)
    assert.equal(after, before, '短暂掉线后没有恢复原房间')
    assert.deepEqual(errors, [])
  } finally { await page.close() }
}

type Actor = { id:string, name:string, x:number, y:number }

// Check the rendered actors as well as the labels. Each phone has a different viewport.
async function scene(page:Page, own:string, actors:Actor[]) {
  await page.waitForFunction(({own,actors}) => {
    const heads = [...document.querySelectorAll<HTMLElement>('[data-lp-head]')]
    const models = [...document.querySelectorAll<HTMLElement>('[data-actor]')]
    if (models.length !== actors.length || heads.length !== actors.length) return false
    return actors.every(({id,name,x,y}) => {
      const head = heads.find(el => el.dataset.lpHead === id)
      const model = models.find(el => el.dataset.actor === id)
      if (!head || !model || head.innerText !== name || head.dataset.own !== String(own === id)) return false
      const label = head.getBoundingClientRect(), body = model.getBoundingClientRect()
      const center = body.left + body.width / 2
      return body.width > 0 && label.width > 0 && label.top >= 0 && label.left >= 0 && label.right <= innerWidth &&
        Math.abs(center - x * innerWidth) < 2 && Math.abs(body.top - y * innerHeight) < 2 &&
        Math.abs(center - label.left - label.width / 2) < 1 && Math.abs(body.top - label.bottom - 4) < 1
    })
  }, {own,actors}, {timeout:8000})
}

async function move(page:Page, actor:Actor) {
  const {width,height} = page.viewportSize()!
  await page.touchscreen.tap(Math.round(actor.x * width), Math.round(actor.y * height))
}

// Only for writeProbe's temporary game. Neither the host network nor any real account is used.
export async function checkSharedScene(cwd:string, home:string) {
  const local = openGame(cwd, new AbortController().signal, console.log, true)
  try {
    const url = await local.ready
    const browser = await chromium.launch({
      channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env:{...cleanEnv(),HOME:home,TMPDIR:home},
    })
    try {
      const errors:string[] = []
      async function join(width:number, height:number) {
        const page = await browser.newPage({viewport:{width,height}, isMobile:true, hasTouch:true})
        page.on('pageerror', e => errors.push(e.message))
        await page.goto(url, {waitUntil:'domcontentloaded'})
        const label = page.locator('[data-lp-head][data-own=true]')
        await label.waitFor({state:'visible'})
        const id = await label.getAttribute('data-lp-head')
        assert.ok(id)
        return {page,id}
      }
      const {page:a,id:first} = await join(400,580)
      const score = (page:Page, value:number) => page.locator('[data-probe-tap]')
        .filter({hasText:new RegExp('^'+value+'$')}).waitFor({state:'visible',timeout:8000})
      const one = {id:first, name:'Player 1', x:.14, y:.4}
      await scene(a,first,[one])
      one.x = .66
      one.y = .56
      await move(a,one)
      await a.locator('[data-probe-tap]').tap()
      await score(a,1)
      one.name = '松果🍃'
      await scene(a,first,[one])
      const {page:b,id:second} = await join(320,568)
      assert.notEqual(first,second)
      const two = {id:second, name:'Player 2', x:.38, y:.4}
      const both = () => Promise.all([scene(a,first,[one,two]),scene(b,second,[one,two])])
      await both()
      await b.locator('[data-probe-tap]').tap()
      await score(b,1)
      two.name = 'Orbit'
      two.x = .26
      two.y = .72
      await move(b,two)
      await both()

      // Drop immediately, inside the SDK's old five-second minimum uptime.
      await local.link('drop')
      for (const page of [a,b]) {
        await page.locator('[data-control-mode=practice]').waitFor({state:'attached',timeout:8000})
        assert.equal(await page.locator('[data-lp-head],[data-actor]').count(),0)
        await page.touchscreen.tap(100,200)
      }
      await local.link('online')
      await both()
      await Promise.all([score(a,1),score(b,1)])
      await a.locator('[data-probe-tap]').tap()
      await score(a,2)
      await score(b,1)
      one.x = .38
      one.y = .32
      await move(a,one)
      await both()
      await b.close()
      await scene(a,first,[one])
      // 仅在底座样例上等待最后一位玩家的 20 秒保座期真实过期。
      const {before,after} = await reconnect(a,local.link,23600,60000)
      assert.notEqual(after,before,'原房间失效后没有自动切换房间')
      await a.locator('[data-lp-head][data-own=true]').waitFor({state:'visible'})
      await a.close()
      assert.deepEqual(errors,[])
      console.log('双端通过触控计分、昵称、双向移动、断网恢复、进度保留和离座检查')
      console.log('底座长断网回归通过，座位失效后自动进入新房，连接提示已消失')
      await firstJoin(browser, url, local.link)
      console.log('底座首次匹配失败可练习，联网后入座，短断网后回到原房间，连接提示已消失')
    } finally { await browser.close() }
  } finally { await local.close() }
}
