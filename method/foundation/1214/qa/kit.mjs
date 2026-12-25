// 通用自测工具。只依赖底座约定的标记、事件出口和本机房间，不含任何玩法假设。
// 通用套件和本作自写的套件都用这一份，写法见 INTEGRATION.md 的“本机自测套件”。
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const root = dirname(dirname(fileURLToPath(import.meta.url)))
// 封存和签收都不收 .screenshots，截图、拼图和日志只留在工作副本。
export const out = join(root, '.screenshots', 'qa')
export const languages = ['en-US', 'zh-CN', 'pt-BR', 'es-ES', 'id-ID']
// 默认手机与工坊验收用同一个视口。四档尺寸只用于 layout 的布局核对。
export const acceptance = [400, 580]
export const sizes = [[400, 580], [360, 640], [390, 844], [430, 932]]
// 改完个别语言后复查时，用 LP_QA_LANGUAGES=en-US,pt-BR 只跑其中几种。
export function chosenLanguages(value = process.env.LP_QA_LANGUAGES) {
  const picked = (value ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const unknown = picked.filter(language => !languages.includes(language))
  if (unknown.length) throw new Error('LP_QA_LANGUAGES 只能是 ' + languages.join('、') + '，收到 ' + unknown.join('、'))
  return picked.length ? languages.filter(language => picked.includes(language)) : languages
}
export const sheetColumns = (cells, columns) => Math.max(1, Math.min(columns ?? cells, cells))

// 页面脚本。事件走底座上报的同一个出口，宿主语言与浏览器语言一致，房间连接可单独断开。
function setup(language) {
  const events = [], sockets = []
  Object.defineProperty(window, '__lp_qa__', { value: { events, sockets } })
  Object.defineProperty(window, 'postToNative', { value: (channel, e) => {
    if (channel !== 'a_loopit_project_event' || !e || typeof e !== 'object') return
    try { events.push({ at: Math.round(performance.now()), ...JSON.parse(JSON.stringify(e)) }) } catch { /* 不可序列化的事件不记 */ }
  } })
  // index.html 会写入固定的 en-US。保留它写的其他字段，只把语言换成本次要测的宿主语言。
  let context = { language }
  Object.defineProperty(window, '__Game_Context__', { configurable: true, get: () => context, set: v => { context = { ...v, language } } })
  // 自测常紧跟在改代码之后。不接开发服的热更新，页面不会在测试中途被重新挂载。
  const Native = window.WebSocket
  window.WebSocket = class extends Native {
    constructor(url, protocols) {
      if ([protocols].flat().includes('vite-hmr'))
        return Object.assign(new EventTarget(), { url: String(url), protocol: 'vite-hmr', readyState: 0, send() {}, close() {} })
      super(url, protocols)
      sockets.push(this)
    }
  }
}
function ready() {
  const registry = Reflect.get(window, Symbol.for('seedleap.loopit.game-ready.v1'))
  return registry?.get(document)?.ready === true
}
function snapshot() {
  const stage = document.querySelector('[data-game-stage]')
  const shown = el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el)
    return !el.hidden && r.width > 0 && r.height > 0 && s.visibility === 'visible'
  }
  const heads = [...document.querySelectorAll('[data-lp-head]')].map(el => {
    const r = el.getBoundingClientRect()
    return { id: el.dataset.lpHead, name: el.textContent, own: el.dataset.own === 'true', shown: shown(el),
      x: Math.round(r.left + r.width / 2), y: Math.round(r.top) }
  })
  const registry = Reflect.get(window, Symbol.for('seedleap.loopit.game-ready.v1'))
  return {
    mode: stage?.dataset.controlMode, link: stage?.dataset.lpLink, players: Number(stage?.dataset.statePlayers ?? 0),
    room: new URL(location.href).searchParams.get('roomId'), me: heads.find(h => h.own)?.id, heads,
    lang: document.documentElement.lang, fullscreen: document.documentElement.hasAttribute('data-lp-fullscreen'),
    ready: registry?.get(document)?.ready === true,
    core: [...document.querySelectorAll('[data-lp-core]')].filter(shown).map(el => el.getAttribute('data-lp-core') || 'tap'),
    notice: [...document.querySelectorAll('[data-lp-notice]')].filter(shown).length,
  }
}

async function serve() {
  const child = fork(join(root, 'server/dev.mjs'), [], {
    cwd: root, env: { ...process.env, CONTENT_RSI_V3_PROBE: '1' }, stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
  })
  const local = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('本机房间 45 秒内没有启动，先确认 pnpm dev 能运行')) }, 45000)
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      if (!line.startsWith('{')) return console.log(line)
      try {
        const { url, endpoint } = JSON.parse(line)
        if (url && endpoint) { clearTimeout(timer); console.log('本机房间', url); resolve({ url, endpoint }) }
      } catch { /* 不是地址行 */ }
    })
    child.once('exit', code => { clearTimeout(timer); reject(new Error('本机房间已退出，退出码 ' + code)) })
  })
  // 只断开这个临时房间的连接，页面、Vite 和本机网络保持在线。
  const link = action => new Promise((resolve, reject) => {
    const done = error => { clearTimeout(timer); child.off('message', ack); error ? reject(error) : resolve() }
    const ack = message => { if (message?.link === action) done() }
    // 本机房间刚启动时可能正忙，多等一会儿再判定开关失效。
    const timer = setTimeout(() => done(new Error('本机断网开关 15 秒内没有响应，请保留底座的 server/dev.mjs')), 15000)
    child.on('message', ack)
    child.send(action, error => { if (error) done(error) })
  })
  const close = () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode) return resolve()
    const force = setTimeout(() => child.kill('SIGKILL'), 4000)
    child.once('exit', () => { clearTimeout(force); resolve() })
    child.kill('SIGTERM')
  })
  return { ...local, link, close }
}

const directions = { 'drag-up': [0, -1], 'drag-down': [0, 1], 'drag-left': [-1, 0], 'drag-right': [1, 0] }
const noSafeArea = '这个浏览器不能模拟安全区，沉浸首页和全屏没有核对刘海避让'
const escape = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

// 每个套件一份：独立的本机房间和浏览器，结束时一起关掉。
export async function open(name, hooks = {}) {
  const { chromium } = await import('playwright').catch(() => { throw new Error('缺少 playwright，先运行 pnpm install') })
  const chosen = chosenLanguages()
  mkdirSync(out, { recursive: true })
  const server = await serve()
  const channel = process.env.LP_QA_BROWSER || 'chrome'
  const browser = await chromium.launch({
    ...(channel === 'bundled' ? {} : { channel }),
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  }).catch(async error => { await server.close(); throw error })
  const pages = new Set(), problems = new WeakMap(), rooms = new Set(), notes = []
  const box = async (page, target) => {
    if (typeof target === 'object' && typeof target.x === 'number') return { x: target.x, y: target.y, width: 0, height: 0 }
    const locator = typeof target === 'string' ? page.locator(target).filter({ visible: true }).first() : target
    const found = await locator.boundingBox({ timeout: 8000 }).catch(() => null)
    assert.ok(found, '找不到可触碰的目标 ' + (typeof target === 'string' ? target : '（定位器）'))
    return found
  }
  const kit = {
    name, hooks, assert, languages: chosen, sizes, url: server.url, endpoint: server.endpoint, link: server.link,
    // 写进这一行结论的补充说明，比如跳过了哪一步。
    note: text => { notes.push(String(text)) },
    notes,
    pages: () => [...pages].filter(page => !page.isClosed()),
    errors: page => problems.get(page) ?? [],

    // 一台独立的竖屏手机，默认是工坊的验收视口。language 是宿主语言，默认与浏览器语言相同。
    async phone({ width = acceptance[0], height = acceptance[1], locale = 'en-US', language = locale } = {}) {
      const context = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, locale })
      await context.addInitScript(setup, language)
      const page = await context.newPage()
      const seen = []
      problems.set(page, seen)
      page.on('pageerror', error => { seen.push(error.message); console.log('页面报错', error.message) })
      pages.add(page)
      return page
    },
    async mode(page, value, timeout = 40000) {
      await page.locator('[data-game-stage][data-control-mode="' + value + '"]').waitFor({ state: 'attached', timeout })
        .catch(() => { throw new Error(Math.round(timeout / 1000) + ' 秒内没有进入' + ({ live: '正式局', practice: '练习' }[value] ?? value)) })
    },
    // 打开游戏并等到正式局就绪。mode 传 practice 时只等到可以练习。
    async enter(page, { mode = 'live', timeout = 50000 } = {}) {
      await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: 48000 })
      await kit.mode(page, mode, timeout)
      if (mode === 'live') await page.waitForFunction(ready, undefined, { timeout: 10000 })
        .catch(() => { throw new Error('已进入正式局，但 10 秒内没有发出 useGameReady({ ready: true })，平台会停在加载页') })
      return page
    },
    // 底座标记给出的通用状态：模式、房间、人数、昵称层、语言、就绪和当前的核心操作标记。
    stage: page => page.evaluate(snapshot),
    // 经底座上报的事件，可按 event_type 过滤。data 是本次上报附带的字段。
    async events(page, type) {
      const all = await page.evaluate(() => window.__lp_qa__.events.slice())
      return (type ? all.filter(e => e.event_type === type) : all).map(e => {
        let data = {}
        try { data = JSON.parse(e.raw ?? '{}') } catch { /* 保留空对象 */ }
        return { ...e, data }
      })
    },
    async until(check, message, timeout = 8000, step = 100) {
      for (const end = Date.now() + timeout; ; await new Promise(r => setTimeout(r, step))) {
        const value = await check()
        if (value) return value
        if (Date.now() > end) throw new Error(typeof message === 'function' ? await message() : message)
      }
    },

    // 真实触控。target 可以是选择器、定位器或 { x, y }。
    async tap(page, target) {
      const b = await box(page, target)
      await page.touchscreen.tap(Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2))
    },
    // 多指。每次调用都要列出此刻仍在屏上的全部触点，如 start(a) → start(a, b) → end(a)。
    async fingers(page) {
      const cdp = await page.context().newCDPSession(page)
      const send = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
      return {
        start: (...points) => send('touchStart', ...points), move: (...points) => send('touchMove', ...points),
        end: (...points) => send('touchEnd', ...points), cancel: () => send('touchCancel'),
        close: () => cdp.detach().catch(() => {}),
      }
    },
    // 与工坊回放相同的单指手势：tap、hold 或 drag-up、drag-down、drag-left、drag-right。
    async gesture(page, target, kind = 'tap') {
      assert.ok(kind === 'tap' || kind === 'hold' || directions[kind], '未知手势 ' + kind)
      const b = await box(page, target), { width, height } = page.viewportSize()
      const x = b.x + b.width / 2, y = b.y + b.height / 2
      assert.ok(x >= 0 && y >= 0 && x < width && y < height, '目标中心不在屏幕内')
      const touch = await kit.fingers(page)
      let point = { id: 1, x: Math.round(x), y: Math.round(y) }
      try {
        await touch.start(point)
        const direction = directions[kind]
        if (direction) {
          const reach = Math.max(b.width, b.height, 60)
          for (let i = 1; i <= 6; i++) {
            point = { id: 1, x: Math.min(width - 1, Math.max(0, Math.round(x + direction[0] * reach * i / 6))),
              y: Math.min(height - 1, Math.max(0, Math.round(y + direction[1] * reach * i / 6))) }
            await touch.move(point)
            await page.waitForTimeout(40)
          }
          await page.waitForTimeout(500)
        } else await page.waitForTimeout(kind === 'hold' ? 800 : 60)
        await touch.end()
      } finally {
        await touch.cancel().catch(() => {})
        await touch.close()
      }
    },

    // 系统报给页面的安全区，单位像素。传 {} 恢复为没有安全区的卡片。
    async safeArea(page, insets = {}) {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets })
        .catch(() => { if (Object.keys(insets).length && !notes.includes(noSafeArea)) notes.push(noSafeArea) })
      await cdp.detach().catch(() => {})
    },
    // 沉浸首页：游戏顶到屏幕最上沿，底部仍是宿主的操作栏。宿主不发全屏事件，只有系统安全区变了。
    immersive: (page, on, { safe = { top: 59 } } = {}) => kit.safeArea(page, on ? safe : {}),
    // 与宿主相同的全屏切换。全屏时模拟带刘海手机的安全区，卡片模式没有安全区。
    // insets 是宿主给的四边内缩比例，safe 是安全区像素，都可以换成本作要测的值。
    async fullscreen(page, on, { insets = { top: 0, right: 0, bottom: 0, left: 0 }, safe = { top: 47, bottom: 34 } } = {}) {
      await kit.safeArea(page, on ? safe : {})
      await page.evaluate(detail => { window.dispatchEvent(new CustomEvent('loopit:fullscreenchange', { detail })) },
        { isFullscreen: on, ...(on ? { feedInsets: insets } : {}) })
      await page.waitForFunction(on => document.documentElement.hasAttribute('data-lp-fullscreen') === on, on, { timeout: 3000 })
        .catch(() => { throw new Error('全屏切换没有生效，请保留底座的 useLoopitLayout') })
    },
    // 只断开这一台手机的房间连接，同房的其他人不受影响。返回断开前的房间连接总数。
    async dropSocket(page) {
      const seen = await page.evaluate(() => {
        const rooms = window.__lp_qa__.sockets.filter(socket => socket.url.includes('/g/'))
        let closed = 0
        for (const socket of rooms) if (socket.readyState === 1) { socket.close(); closed++ }
        return { total: rooms.length, closed }
      })
      assert.ok(seen.closed > 0, '这台手机没有打开中的房间连接')
      return seen.total
    },
    // 断开后等这台手机用新的连接回到正式局。重连可能只要几百毫秒，所以以新连接为准。
    async reconnect(page, timeout = 20000) {
      const total = await kit.dropSocket(page)
      await page.waitForFunction(total => {
        const rooms = window.__lp_qa__.sockets.filter(socket => socket.url.includes('/g/'))
        return rooms.length > total && rooms.some(socket => socket.readyState === 1)
      }, total, { timeout }).catch(() => { throw new Error('断线后 ' + Math.round(timeout / 1000) + ' 秒内没有重新连上房间') })
      await kit.mode(page, 'live', timeout)
    },
    // 不开页面的房间客户端，用来凑满一房。
    async client(name = '') {
      const { Client } = await import('@colyseus/sdk')
      const room = await new Client(server.endpoint).joinOrCreate(hooks.room ?? 'game', { name })
      rooms.add(room)
      return room
    },

    async shot(page, label) {
      const file = join(out, label + '.jpg')
      await page.screenshot({ path: file, type: 'jpeg', quality: 80 })
      return relative(root, file)
    },
    // 把多张截图拼成一张对照图。cells 为 { label, image, issue?, capsule? }，有问题的格子标题标红。
    // capsule 是官方胶囊在截图里的位置，按宽高比例给出，画成虚线框。
    async sheet(label, cells, columns) {
      const count = sheetColumns(cells.length, columns)
      const page = await browser.newPage({ viewport: { width: count * 320 + 8, height: 600 } })
      try {
        await page.setContent('<style>body{margin:4px;background:#111;font:12px/1.5 system-ui,sans-serif;color:#fff}' +
          'main{display:grid;grid-template-columns:repeat(' + count + ',320px);align-items:start}figure{margin:0}' +
          'figcaption{padding:1px 4px;background:#000;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
          'figcaption.bad{background:#b00020}img{display:block;width:320px}div{position:relative;overflow:hidden}' +
          'i{position:absolute;box-sizing:border-box;border:2px dashed #ff2bd6;background:#ff2bd626;color:#fff;' +
          'font:700 11px/1.3 system-ui,sans-serif;text-shadow:0 0 3px #000,0 0 3px #000;padding:1px 4px}</style><main>' +
          cells.map(cell => '<figure><figcaption' + (cell.issue ? ' class="bad"' : '') + '>' +
            escape(cell.label + (cell.issue ? ' · ' + cell.issue : '')) + '</figcaption><div><img src="data:image/jpeg;base64,' +
            cell.image.toString('base64') + '">' + (cell.capsule ? '<i style="' + Object.entries(cell.capsule)
              .map(([side, part]) => side + ':' + part * 100 + '%').join(';') + '">官方胶囊</i>' : '') + '</div></figure>').join('') + '</main>')
        await page.waitForFunction(() => [...document.images].every(image => image.complete))
        const file = join(out, label + '.jpg')
        await page.locator('main').screenshot({ path: file, type: 'jpeg', quality: 78 })
        return relative(root, file)
      } finally { await page.close() }
    },

    async close() {
      await Promise.allSettled([...rooms].map(room => room.leave()))
      await browser.close().catch(() => {})
      await server.close()
    },
  }
  return kit
}
