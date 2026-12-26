import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright'
import { openGame } from './check.ts'
import type { Evidence } from './ledger.ts'
import { cleanEnv, isLate, late, type Report } from './runtime.ts'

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

// 默认验收视口：两台手机进房和首个核心操作回放都用它，底座自测套件的默认手机与此一致。
// 三档竖屏布局（320×568、390×844、430×932）由制作会话另行核对，不在这里。
export const acceptanceViewport = { width:400, height:580 }
const phone = { locale:'zh-CN', viewport:acceptanceViewport, isMobile:true, hasTouch:true }
// 发布截封面读的是同一个就绪登记。未就绪的作品在平台上会停在加载页。
function gameReady() {
  const stage = document.querySelector<HTMLElement>('[data-game-stage][data-control-mode="live"]')
  const registry = Reflect.get(window, Symbol.for('seedleap.loopit.game-ready.v1'))
  return Boolean(stage) && registry?.get(document)?.ready === true
}
function seat() {
  const stage = document.querySelector<HTMLElement>('[data-game-stage]')
  return { live:stage?.dataset.controlMode === 'live', room:new URL(location.href).searchParams.get('roomId'),
    players:stage?.dataset.statePlayers ?? '' }
}

// 两个独立浏览器上下文先后进房，各自进入正式局，并在同一时刻处在同一房间。
// 再由首位玩家按 data-lp-core 真实触控回放首个核心操作。双端未同房是验收失败，
// 首个核心操作未证实交给返修或人工确认。页面报错只附在问题里供返修参考，不单独判定。
export async function verifyPlay(cwd: string, signal: AbortSignal, log: Report): Promise<Evidence> {
  signal.throwIfAborted()
  const local = openGame(cwd, signal, log)
  try {
    const url = await local.ready
    const browser = await chromium.launch({channel: process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env: cleanEnv()})
    const close = () => void browser.close().catch(() => {})
    signal.addEventListener('abort', close, {once:true})
    try {
      signal.throwIfAborted()
      const errors: string[] = [], pages: Page[] = []
      // 没过时给每台手机留一张截图和当时的状态，和自测套件的日志放在一起，由调用方随现场保存。
      const keep = async () => {
        const dir = join(cwd, '.screenshots/qa')
        mkdirSync(dir, {recursive:true})
        const lines = await Promise.all(pages.map(async (page, i) => {
          await page.screenshot({path:join(dir, 'play-fail-' + (i + 1) + '.jpg'), type:'jpeg', quality:80, timeout:5000}).catch(() => {})
          return '手机 ' + (i + 1) + ' ' + JSON.stringify(await page.evaluate(seat).catch(() => null))
        }))
        writeFileSync(join(dir, 'play.log'), [...lines, ...errors.map(e => '页面报错 ' + e)].join('\n') + '\n')
      }
      const hint = () => errors.length ? '。页面报错：' + errors.join(' ').slice(0, 240) : ''
      const enter = async (who: string, watch: boolean) => {
        const page = await (await browser.newContext(phone)).newPage()
        pages.push(page)
        page.on('pageerror', error => errors.push(error.message))
        const seen = watch ? await watchCore(page) : async () => []
        await page.goto(url, {waitUntil:'domcontentloaded', timeout:48000})
        await page.locator('[data-game-stage][data-control-mode="live"]').waitFor({state:'attached', timeout:50000})
          .catch(() => { throw late(new Error(who + ' 50 秒内未进入正式局')) })
        await page.waitForFunction(gameReady, undefined, {timeout:10000})
          .catch(() => { throw late(new Error(who + ' 已进入正式局，但未发出 useGameReady({ ready: true }) 就绪信号，平台会停在加载页')) })
        return {page, seen}
      }
      const first = await enter('首位玩家', true).catch(async (error: Error) => {
        await keep()
        const seen = new Error(error.message + hint())
        throw isLate(error) ? late(seen) : seen
      })
      let together = '', slow = false
      try {
        const second = await enter('第二位玩家', false)
        let rooms: ReturnType<typeof seat>[] = []
        for (const end = Date.now() + 15000; ; await first.page.waitForTimeout(250)) {
          rooms = await Promise.all([first.page.evaluate(seat), second.page.evaluate(seat)])
          if (rooms.every(r => r.live && r.room) && rooms[0].room === rooms[1].room) break
          if (Date.now() > end) throw late(new Error('两个独立客户端未同时在同一房间的正式局：房间 ' +
            rooms.map(r => (r.room ?? '无') + (r.live ? '' : '（未在正式局）')).join(' / ')))
        }
        log('两个独立客户端同在房间 ' + rooms[0].room + ' 的正式局，房间人数 ' + rooms.map(r => r.players || '未知').join(' / '))
      } catch (error) { together = (error as Error).message; slow = isLate(error) }
      const core = await replayCore(first.page, first.seen, log)
      if (together || core.core === 'unverified') await keep()
      if (together) {
        const apart = new Error([together, core.core === 'unverified' && core.problem].filter(Boolean).join('；') + hint())
        throw slow ? late(apart) : apart
      }
      if (core.core === 'unverified') return {...core, problem:core.problem + hint()}
      if (errors.length) log('验收期间页面报错 ' + errors.length + ' 条，未影响双端同房和首个核心操作')
      return core
    } finally {
      signal.removeEventListener('abort', close)
      await browser.close()
    }
  } finally { await local.close() }
}
