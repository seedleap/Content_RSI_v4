// 语言与竖屏：五种语言 × 五档尺寸 × 卡片、沉浸首页和全屏。能自动判断的只有 DOM 上的信息，
// 画布里的文字和构图看拼图：每档尺寸一张，五列语言、三行模式，有问题的格子标题标红。
// 官方胶囊的位置画成虚线框，DOM 按钮压到胶囊或刘海会报出来，框内的文字和画布内容由看图的人判断。

// 按钮露出来多少，扣掉屏幕外和被外层裁掉的部分。装进页面，下面两个检查共用。
// 在能滚动的列表里，滑一下就能看到，改看列表本身露出来多少。holds 判断一点此刻是否在看得见的范围里。
function exposure() {
  const span = (start, end, limit) => ({ size: end - start, from: Math.max(start, 0), to: Math.min(end, limit) })
  const share = a => Math.max(0, a.to - a.from) / a.size
  const rolls = value => value === 'auto' || value === 'scroll'
  window.__lp_qa__.exposed = el => {
    const r = el.getBoundingClientRect()
    let x = span(r.left, r.right, innerWidth), y = span(r.top, r.bottom, innerHeight), rolled = false
    let { position } = getComputedStyle(el)
    for (let e = el.parentElement; e && position !== 'fixed'; e = e.parentElement) {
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
  if (!language.startsWith('zh') && /[一-鿿]/.test(text)) issues.push('出现中文：' + text.match(/[一-鿿]+/)[0].slice(0, 8))
  if (/\bundefined\b|\[object Object\]/.test(text)) issues.push('文案里有 undefined 或 [object Object]')
  return issues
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
  const cells = new Map(), problems = [], tight = new Map()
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
    if (issues.length) problems.push(sheet + ' ' + label + '：' + issues.join('，'))
    for (const { path, ...spot } of await page.evaluate(cramped, least)) {
      // 不同面板常共用一个容器，同一位置在各面板里是不同的控件。首屏已有的仍算同一个。
      const key = tight.has(path) || !panel ? path : panel + path
      const seen = tight.get(key)
      if (!seen || spot.width * spot.height < seen.width * seen.height) tight.set(key, { ...spot, at: sheet.slice('layout-'.length) + ' ' + label })
    }
    if (!cells.has(sheet)) cells.set(sheet, [])
    cells.get(sheet).push({ label, issue: issues.join('，'), capsule: ratio(capsule, page.viewportSize()), image: await page.screenshot({ type: 'jpeg', quality: 72 }) })
  }
  for (const language of kit.languages) {
    const page = await kit.enter(await kit.phone({ locale: language }))
    // 底座的开局提示显示时会临时隐藏玩法指引，等它收起再截图。
    await page.locator('[data-lp-notice]').first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(300)
    await page.evaluate(exposure)
    await resize(page, largest)
    await page.evaluate(remember)
    for (const size of kit.sizes) {
      await view(page, size)
      const tiny = size === kit.smallest
      for (const mode of modes) {
        await mode.set(kit, page, true, tiny)
        await record(page, 'layout-' + size[0] + mode.key, language, language)
        await mode.set(kit, page, false, tiny)
      }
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
      await view(page, kit.sizes[0])
      await record(page, 'layout-' + screen.name, language, language, screen.name)
      await view(page, kit.smallest)
      await record(page, 'layout-' + screen.name + '-' + kit.smallest[0], language, language, screen.name)
      await resize(page, kit.sizes[0])
      await screen.close?.(page, kit)
    }
    await page.context().close()
  }
  // 每档尺寸一张，从上到下依次是卡片、沉浸首页和全屏。
  for (const [width] of kit.sizes) {
    const rows = modes.flatMap(({ key, label }) => cells.get('layout-' + width + key).map(cell => ({ ...cell, label: cell.label + ' ' + label })))
    await kit.sheet('layout-' + width, rows, kit.languages.length)
  }
  // 首屏之外的界面，上一行是默认手机，下一行是最小的手机。
  for (const { name } of screens) {
    const row = (sheet, [width, height]) => cells.get(sheet).map(cell => ({ ...cell, label: cell.label + ' ' + width + '×' + height }))
    await kit.sheet('layout-' + name, [...row('layout-' + name, kit.sizes[0]), ...row('layout-' + name + '-' + kit.smallest[0], kit.smallest)], kit.languages.length)
  }

  // 不支持的语言回退英文。
  const other = await kit.enter(await kit.phone({ locale: 'fr-FR' }))
  const lang = (await kit.stage(other)).lang
  if (lang !== 'en-US') problems.push('fr-FR 应回退 en-US，实际 html.lang=' + (lang || '空'))

  // 触控区偏小只提醒，不算失败。全部明细进日志，结论里列最小的几个。
  const small = [...tight.values()].sort((a, b) => a.width * a.height - b.width * b.height)
    .map(({ name, width, height, at }) => name + ' ' + width + '×' + height + '（' + at + '）')
  if (small.length) console.log('有效点击区不足 ' + least + '×' + least + '：\n' + small.join('\n'))

  const sheets = '拼图 .screenshots/qa/layout-*.jpg'
  if (problems.length) console.log('布局或语言问题：\n' + problems.join('\n'))
  if (problems.length) throw new Error(problems.length + ' 处布局或语言问题，' + sheets + '：' + problems.slice(0, 4).join('；') +
    (problems.length > 4 ? '；其余见日志和拼图上标红的格子' : ''))
  kit.note(sheets)
  if (small.length) kit.note('提醒：' + small.length + ' 个控件的有效点击区不足 ' + least + '×' + least + '：' + small.slice(0, 4).join('、') +
    (small.length > 4 ? '，其余见 .screenshots/qa/layout.log' : ''))
  if (!dom) kit.note('未开启 dom，按钮遮挡和文字溢出只能看拼图')
  if (kit.languages.length < 5) kit.note('只跑了 ' + kit.languages.join('、'))
}
