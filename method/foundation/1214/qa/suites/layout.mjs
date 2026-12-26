// 语言与竖屏：五种主要语言 × 五档尺寸 × 卡片、沉浸首页和全屏，其余十种语言各看两格。能自动判断的只有 DOM 上的信息，
// 画布里的文字和构图看拼图：每档尺寸一张，五列语言、三行模式，其余语言在 layout-more，有问题的格子标题标红。
// 官方胶囊的位置画成虚线框，DOM 按钮压到胶囊或刘海会报出来，框内的文字和画布内容由看图的人判断。

import { fixedLanguage, languages, mainLanguages } from '../kit.mjs'

// 按钮露出来多少，扣掉屏幕外和被外层裁掉的部分。装进页面，下面几个检查共用。
// 在能滚动的列表里，滑一下就能看到，改看列表本身露出来多少。holds 判断一点此刻是否在看得见的范围里。
function exposure() {
  const span = (start, end, limit) => ({ size: end - start, from: Math.max(start, 0), to: Math.min(end, limit) })
  const share = a => Math.max(0, a.to - a.from) / a.size
  const rolls = value => value === 'auto' || value === 'scroll'
  // 传入文字的范围时量文字本身，文字所在的元素也可能把它裁掉。
  window.__lp_qa__.exposed = (el, r = el.getBoundingClientRect(), inside = false) => {
    let x = span(r.left, r.right, innerWidth), y = span(r.top, r.bottom, innerHeight), rolled = false
    let { position } = inside ? { position: 'relative' } : getComputedStyle(el)
    for (let e = inside ? el : el.parentElement; e && position !== 'fixed'; e = e.parentElement) {
      const s = getComputedStyle(e)
      // 绝对定位的元素只受定位它的那一层和更外层裁剪。
      if (position === 'absolute' && s.position === 'static') continue
      position = s.position
      const b = e.getBoundingClientRect()
      if (rolls(s.overflowX) && e.scrollWidth > e.clientWidth + 1) { x = span(b.left, b.right, innerWidth); rolled = true }
      else if (s.overflowX !== 'visible') { x.from = Math.max(x.from, b.left); x.to = Math.min(x.to, b.right) }
      if (rolls(s.overflowY) && e.scrollHeight > e.clientHeight + 1) { y = span(b.top, b.bottom, innerHeight); rolled = true }
      else if (s.overflowY !== 'visible') { y.from = Math.max(y.from, b.top); y.to = Math.min(y.to, b.bottom) }
    }
    return { part: share(x) * share(y), rolled, holds: (px, py) => px >= x.from && px < x.to && py >= y.from && py < y.to }
  }
}
// 在最大的一档屏幕上记下完整露出的按钮，换到小屏后它们也应当完整。
// 收在屏外的抽屉、只露一角的面板在大屏上就不完整，不会记进来。
function remember() {
  const { exposed } = window.__lp_qa__
  window.__lp_qa__.whole = new WeakSet([...document.querySelectorAll('button,[role=button],a[href]')].filter(el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility === 'visible' && Number(s.opacity) > 0 && exposed(el).part >= .9
  }))
}

function inspect({ language, dom, capsule, notch }) {
  const issues = [], { exposed, whole } = window.__lp_qa__
  const stage = document.querySelector('[data-game-stage]')
  const box = stage?.getBoundingClientRect()
  if (document.documentElement.lang !== language) issues.push('html.lang=' + (document.documentElement.lang || '空'))
  if (!box || Math.abs(box.width - innerWidth) > 1 || Math.abs(box.height - innerHeight) > 1 || box.left || box.top) issues.push('舞台没有铺满')
  const scroller = document.scrollingElement
  if (scroller && (scroller.scrollWidth > innerWidth + 1 || scroller.scrollHeight > innerHeight + 1)) issues.push('页面可滚动')
  const shown = el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility === 'visible' && Number(s.opacity) > 0
  }
  const name = el => el.dataset.a || el.id || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 12) || el.tagName.toLowerCase()
  const outside = new Set()
  const reach = (el, label, list = false) => {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
    // 滑一下就能看到的按钮不算在屏外或被遮挡。
    const seen = list && exposed(el)
    if (seen && seen.rolled && seen.part >= .9 && !seen.holds(x, y)) return
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
      if (!outside.has(el)) issues.push(label + '在屏外')
      return outside.add(el)
    }
    const hit = document.elementFromPoint(x, y)
    if (!hit || !(el.contains(hit) || hit.contains(el))) issues.push(label + '被遮挡')
  }
  // 底座标记的控件对所有玩法都必须在屏内可点。
  for (const el of document.querySelectorAll('[data-lp-core],[data-lp-enter],[data-lp-stick],[data-lp-action]'))
    if (shown(el)) reach(el, '标记控件 ' + name(el) + ' ')
  if (dom) for (const el of document.querySelectorAll('button,[role=button]')) {
    if (!shown(el) || el.closest('[data-lp-notice]')) continue
    reach(el, '按钮 ' + name(el) + ' ', true)
    if (el.scrollWidth > el.clientWidth + 2) issues.push('按钮 ' + name(el) + ' 文字溢出')
  }
  // 屏幕变矮变窄时该缩小中间的玩法区，不能把按钮挤出去或切掉一块。
  // 画布里会动的操作目标只看中心点，上面已经核对。
  for (const el of document.querySelectorAll('[data-lp-enter],[data-lp-stick],[data-lp-action],button,[role=button],a[href]')) {
    const must = dom || whole.has(el) || el.matches('[data-lp-enter],[data-lp-stick],[data-lp-action]')
    if (!must || outside.has(el) || !shown(el) || el.closest('[data-lp-notice]') || el.getBoundingClientRect().height >= innerHeight / 2) continue
    const { part } = exposed(el)
    if (part < .9) issues.push('按钮 ' + name(el) + (part > 0 ? ' 被切掉 ' + Math.round((1 - part) * 100) + '%' : ' 被挤出屏幕'))
  }
  // 平台的胶囊和刘海盖在游戏上方，压在下面的按钮点不到。只看真正露出来的部分，滚动裁掉和被面板盖住的不算。
  // 高度过半的是整片操作区，不是按钮。
  const under = (el, area) => {
    const r = el.getBoundingClientRect()
    const left = Math.max(r.left, area.left), right = Math.min(r.right, area.left + area.width)
    const top = Math.max(r.top, area.top), bottom = Math.min(r.bottom, area.top + area.height)
    if (right - left <= 1 || bottom - top <= 1 || r.height >= innerHeight / 2) return false
    return [.1, .5, .9].some(x => [.1, .5, .9].some(y =>
      el.contains(document.elementFromPoint(left + (right - left) * x, top + (bottom - top) * y))))
  }
  for (const el of document.querySelectorAll('[data-lp-core],[data-lp-enter],[data-lp-stick],[data-lp-action],button,[role=button],a[href]')) {
    if (!shown(el) || el.closest('[data-lp-notice]')) continue
    if (capsule && under(el, capsule)) issues.push('按钮 ' + name(el) + ' 压到官方胶囊')
    if (notch && under(el, { left: 0, top: 0, width: innerWidth, height: notch })) issues.push('按钮 ' + name(el) + ' 伸进刘海')
  }
  // 昵称是玩家自己的文字，不算界面文案。
  const copy = document.body.cloneNode(true)
  for (const el of copy.querySelectorAll('[data-lp-heads],[translate=no],script,style')) el.remove()
  const text = copy.textContent
  // 日文也用汉字，混进的中文只能看拼图。
  if (!/^(zh|ja)/.test(language) && /[一-鿿]/.test(text)) issues.push('出现中文：' + text.match(/[一-鿿]+/)[0].slice(0, 8))
  if (/\bundefined\b|\[object Object\]/.test(text)) issues.push('文案里有 undefined 或 [object Object]')
  const blank = /\{\w+\}/.exec(text)
  if (blank) issues.push('文案里有没填上的 ' + blank[0])
  return issues
}

// 屏上每段 DOM 文字和它露出来多少。只用来提醒：跑马灯、故意截断的长名字也会量出被裁。
// 昵称是玩家自己的文字，底座提示很快会收起，都不量。
function wording() {
  const found = [], walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement, text = node.data.trim().replace(/\s+/g, ' ')
    if (!text || !el || el.closest('script,style,noscript,[data-lp-heads],[data-lp-notice],[translate=no],[aria-hidden=true]')) continue
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    const range = document.createRange()
    range.selectNodeContents(node)
    const r = range.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) continue
    const { part, rolled } = window.__lp_qa__.exposed(el, r, true)
    // 完全看不到的是收起的面板或屏外的抽屉，能滑到的也不算。行高比字矮时上下会量出一点，按一成放过。
    found.push({ text, cut: !rolled && part > 0 && part < .9 ? Math.round((1 - part) * 100) : 0 })
  }
  return found
}

// 刘海高度和官方胶囊在屏幕上的位置，单位像素。胶囊由宿主从刘海下方画起，
// 高度直接取系统安全区，不取底座或作品算出的 --safe-top，那正是要核对的值。
function platform() {
  const box = document.createElement('div')
  box.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;top:env(safe-area-inset-top, 0px);right:calc(var(--lp-hud-right) - 8px);' +
    'width:var(--lp-capsule-width);height:var(--lp-capsule-height)'
  document.querySelector('[data-game-stage]')?.append(box)
  const { left, top, width, height } = box.getBoundingClientRect()
  box.remove()
  return { notch: top, capsule: width ? { left, top, width, height } : undefined }
}
// 拼图里的虚线框按宽高比例画。
const ratio = (r, { width, height }) => r && { left: r.left / width, top: r.top / height, width: r.width / width, height: r.height / height }

// 游戏在宿主里的三种形态，每种一行。最小的手机没有刘海，只有状态栏和底部横条。
const modes = [
  { key: '-card', label: '卡片', set: async () => {} },
  { key: '-feed', label: '沉浸首页', set: (kit, page, on, tiny) => kit.immersive(page, on, tiny ? { safe: { top: 20 } } : {}) },
  { key: '-full', label: '全屏', set: (kit, page, on, tiny) => kit.fullscreen(page, on, tiny ? { safe: { top: 20, bottom: 21 } } : {}) },
]

// 有效点击区不足 44×44 的 DOM 控件。图标可以更小，只要内边距、伪元素或外层 label 把点击范围撑够。
// 画布自绘的按钮没有 DOM，量不到。
const least = 44
function cramped(least) {
  const found = []
  for (const el of document.querySelectorAll('button,[role=button],a[href],input,select,[data-lp-action],[data-lp-enter]')) {
    if (el.closest('[data-lp-notice]') || getComputedStyle(el).visibility !== 'visible') continue
    const target = el.closest('label') ?? el, r = target.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    const hit = (dx, dy) => target.contains(document.elementFromPoint(x + dx, y + dy))
    // 收起、移到屏外或被面板盖住的控件此刻点不到，不量。
    if (!r.width || !r.height || !hit(0, 0)) continue
    const reach = (dx, dy) => {
      let n = 0
      while (n < least && hit(dx * (n + .5), dy * (n + .5))) n++
      return n
    }
    // 逐点探测有 1 px 误差，只有明显超出元素自身时才算扩大了点击范围。
    const size = (own, probed) => probed > own + 1.5 ? probed : Math.round(own)
    const width = size(r.width, reach(-1, 0) + reach(1, 0)), height = size(r.height, reach(0, -1) + reach(0, 1))
    if (width >= least && height >= least) continue
    // 名称随语言变，用元素位置认出同一个控件。
    let path = ''
    for (let e = target; e.parentElement; e = e.parentElement) path = '/' + [...e.parentElement.children].indexOf(e) + path
    found.push({ path, width, height, name: el.dataset.a || el.id || el.getAttribute('aria-label') || target.textContent.trim().slice(0, 12) || el.tagName.toLowerCase() })
  }
  return found
}

export default async function layout(kit) {
  const { screens = [], dom = false } = kit.hooks
  const cells = new Map(), problems = [], tight = new Map(), clipped = new Map(), said = new Map()
  if (fixedLanguage) problems.push({ text: 'index.html 把语言写死为 ' + fixedLanguage + '，线上玩家只会看到这一种，请删掉 __Game_Context__ 里的 language' })
  const settle = async page => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    await page.waitForTimeout(120)
  }
  const largest = [...kit.sizes].sort((a, b) => b[0] * b[1] - a[0] * a[1])[0]
  const view = (page, [width, height]) => page.setViewportSize({ width, height })
  const resize = async (page, size) => {
    await view(page, size)
    await settle(page)
  }
  // panel 是 screens 钩子打开的界面名，同一界面在两档尺寸里的控件算同一个。
  const record = async (page, sheet, label, language, panel) => {
    await settle(page)
    const { notch, capsule } = await page.evaluate(platform)
    const issues = await page.evaluate(inspect, { language, dom, capsule, notch })
    if (issues.length) problems.push({ language, text: sheet + ' ' + label + '：' + issues.join('，') })
    for (const { path, ...spot } of await page.evaluate(cramped, least)) {
      // 不同面板常共用一个容器，同一位置在各面板里是不同的控件。首屏已有的仍算同一个。
      const key = tight.has(path) || !panel ? path : panel + path
      const seen = tight.get(key)
      if (!seen || spot.width * spot.height < seen.width * seen.height) tight.set(key, { ...spot, at: sheet.slice('layout-'.length) + ' ' + label })
    }
    for (const { text, cut } of await page.evaluate(wording)) {
      if (!said.has(language)) said.set(language, new Set())
      said.get(language).add(text)
      const key = language + ' ' + text
      if (cut && cut > (clipped.get(key)?.cut ?? 0)) clipped.set(key, { text, cut, at: sheet.slice('layout-'.length) + ' ' + label })
    }
    if (!cells.has(sheet)) cells.set(sheet, [])
    cells.get(sheet).push({ language, label, issue: issues.join('，'), capsule: ratio(capsule, page.viewportSize()), image: await page.screenshot({ type: 'jpeg', quality: 72 }) })
  }
  // 点名要跑的语言都走全套。没有点名时，其余十种只看默认手机的卡片和最小手机的全屏，首屏之外的界面只看最小手机。
  const named = kit.languages.length < languages.length
  const main = named ? kit.languages : kit.languages.filter(language => mainLanguages.includes(language))
  const more = kit.languages.filter(language => !main.includes(language))
  const [card, , full] = modes
  const enter = async language => {
    const page = await kit.enter(await kit.phone({ locale: language }))
    // 底座的开局提示显示时会临时隐藏玩法指引，等它收起再截图。
    await page.locator('[data-lp-notice]').first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(300)
    await page.evaluate(exposure)
    await resize(page, largest)
    await page.evaluate(remember)
    return page
  }
  // spots 是首屏要看的尺寸和形态，panels 是首屏之外的界面要看的尺寸，各自写明放进哪张拼图。
  const walk = async (language, spots, panels) => {
    const page = await enter(language)
    for (const { size, mode, sheet } of spots) {
      await view(page, size)
      await mode.set(kit, page, true, size === kit.smallest)
      await record(page, sheet, language, language)
      await mode.set(kit, page, false, size === kit.smallest)
    }
    // 贴边的按钮随视口移动，等它到位再点。
    await resize(page, kit.sizes[0])
    for (const screen of screens) {
      await screen.open(page, kit)
      // 开了 dom 会检查全部按钮，不用先在大屏上记。
      if (!dom) {
        await resize(page, largest)
        await page.evaluate(remember)
      }
      for (const { size, sheet } of panels) {
        await view(page, size)
        await record(page, sheet(screen.name), language, language, screen.name)
      }
      await resize(page, kit.sizes[0])
      await screen.close?.(page, kit)
    }
    await page.context().close()
  }
  const every = [kit.sizes.flatMap(size => modes.map(mode => ({ size, mode, sheet: 'layout-' + size[0] + mode.key }))),
    [{ size: kit.sizes[0], sheet: name => 'layout-' + name }, { size: kit.smallest, sheet: name => 'layout-' + name + '-' + kit.smallest[0] }]]
  const glance = [[[kit.sizes[0], card], [kit.smallest, full]].map(([size, mode]) => ({ size, mode, sheet: 'layout-more-' + size[0] })),
    [{ size: kit.smallest, sheet: name => 'layout-more-' + name }]]
  // 两台手机同时走，各自一种语言。结果按语言排好，和一台一台走时一样。
  const queue = [...main, ...more]
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let language = queue.shift(); language; language = queue.shift()) await walk(language, ...(main.includes(language) ? every : glance))
  }))
  const order = ({ language }) => kit.languages.indexOf(language)
  for (const list of [problems, ...cells.values()]) list.sort((a, b) => order(a) - order(b))
  // 每档尺寸一张，从上到下依次是卡片、沉浸首页和全屏。
  for (const [width] of kit.sizes) {
    const rows = modes.flatMap(({ key, label }) => cells.get('layout-' + width + key).map(cell => ({ ...cell, label: cell.label + ' ' + label })))
    await kit.sheet('layout-' + width, rows, main.length)
  }
  // 首屏之外的界面，上一行是默认手机，下一行是最小的手机。
  for (const { name } of screens) {
    const row = (sheet, [width, height]) => cells.get(sheet).map(cell => ({ ...cell, label: cell.label + ' ' + width + '×' + height }))
    await kit.sheet('layout-' + name, [...row('layout-' + name, kit.sizes[0]), ...row('layout-' + name + '-' + kit.smallest[0], kit.smallest)], main.length)
  }
  // 其余十种语言每行五格，先是默认手机，再是最小的手机，最后是首屏之外的界面。
  if (more.length) {
    const row = (sheet, note) => cells.get(sheet).map(cell => ({ ...cell, label: cell.label + ' ' + note }))
    await kit.sheet('layout-more', [...row('layout-more-' + kit.sizes[0][0], card.label), ...row('layout-more-' + kit.smallest[0], full.label),
      ...screens.flatMap(({ name }) => row('layout-more-' + name, name))], 5)
  }

  // 不支持的语言回退英文。
  const other = await kit.enter(await kit.phone({ locale: 'ar-EG' }))
  const lang = (await kit.stage(other)).lang
  if (lang !== 'en-US') problems.push({ text: 'ar-EG 应回退 en-US，实际 html.lang=' + (lang || '空') })

  // 触控区偏小只提醒，不算失败。全部明细进日志，结论里列最小的几个。
  const small = [...tight.values()].sort((a, b) => a.width * a.height - b.width * b.height)
    .map(({ name, width, height, at }) => name + ' ' + width + '×' + height + '（' + at + '）')
  if (small.length) console.log('有效点击区不足 ' + least + '×' + least + '：\n' + small.join('\n'))

  // 文字被裁和漏译也只提醒。英文里出现过、换了语言仍原样出现的多词文字，多半没走 src/copy。
  const cuts = [...clipped].sort(([, a], [, b]) => b.cut - a.cut).map(([, { text, cut, at }]) => '“' + text.slice(0, 24) + '”少了 ' + cut + '%（' + at + '）')
  if (cuts.length) console.log('文字没有完整露出来：\n' + cuts.join('\n'))
  const words = /\p{L}{2,}[^\p{L}]+\p{L}{2,}/u, same = new Map()
  for (const text of said.get('en-US') ?? []) if (words.test(text)) {
    const kept = [...said].filter(([language, texts]) => language !== 'en-US' && texts.has(text)).map(([language]) => language)
    if (kept.length) same.set(text, kept)
  }
  const missed = [...same].map(([text, kept]) => '“' + text.slice(0, 40) + '”（' + (kept.length > 3 ? kept.length + ' 种语言' : kept.join('、')) + '）')
  if (missed.length) console.log('换了语言仍显示英文：\n' + missed.join('\n'))

  const sheets = '拼图 .screenshots/qa/layout-*.jpg'
  if (problems.length) console.log('布局或语言问题：\n' + problems.map(({ text }) => text).join('\n'))
  if (problems.length) throw new Error(problems.length + ' 处布局或语言问题，' + sheets + '：' + problems.slice(0, 4).map(({ text }) => text).join('；') +
    (problems.length > 4 ? '；其余见日志和拼图上标红的格子' : ''))
  kit.note(sheets)
  if (small.length) kit.note('提醒：' + small.length + ' 个控件的有效点击区不足 ' + least + '×' + least + '：' + small.slice(0, 4).join('、') +
    (small.length > 4 ? '，其余见 .screenshots/qa/layout.log' : ''))
  if (cuts.length) kit.note('提醒：' + cuts.length + ' 段文字被裁或伸出屏幕：' + cuts.slice(0, 3).join('、') + (cuts.length > 3 ? '，其余见 .screenshots/qa/layout.log' : ''))
  if (missed.length) kit.note('提醒：' + missed.length + ' 段文字换了语言仍是英文，可能漏译：' + missed.slice(0, 3).join('、') + (missed.length > 3 ? '，其余见 .screenshots/qa/layout.log' : ''))
  if (!dom) kit.note('未开启 dom，按钮遮挡和文字溢出只能看拼图')
  if (named) kit.note('只跑了 ' + kit.languages.join('、'))
}
