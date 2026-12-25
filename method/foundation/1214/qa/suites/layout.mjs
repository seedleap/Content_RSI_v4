// 语言与竖屏：五种语言 × 四档尺寸 × 卡片和全屏。能自动判断的只有 DOM 上的信息，
// 画布里的文字和构图看拼图：每档尺寸一张，五列语言、两行模式，有问题的格子标题标红，
// 官方胶囊的位置画成虚线框，框内有没有重要内容由看图的人判断。
function inspect({ language, dom }) {
  const issues = []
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
  const reach = (el, label) => {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return issues.push(label + '在屏外')
    const hit = document.elementFromPoint(x, y)
    if (!hit || !(el.contains(hit) || hit.contains(el))) issues.push(label + '被遮挡')
  }
  // 底座标记的控件对所有玩法都必须在屏内可点。
  for (const el of document.querySelectorAll('[data-lp-core],[data-lp-enter],[data-lp-stick],[data-lp-action]'))
    if (shown(el)) reach(el, '标记控件 ' + name(el) + ' ')
  if (dom) for (const el of document.querySelectorAll('button,[role=button]')) {
    if (!shown(el) || el.closest('[data-lp-notice]')) continue
    reach(el, '按钮 ' + name(el) + ' ')
    if (el.scrollWidth > el.clientWidth + 2) issues.push('按钮 ' + name(el) + ' 文字溢出')
  }
  // 昵称是玩家自己的文字，不算界面文案。
  const copy = document.body.cloneNode(true)
  for (const el of copy.querySelectorAll('[data-lp-heads],[translate=no],script,style')) el.remove()
  const text = copy.textContent
  if (!language.startsWith('zh') && /[一-鿿]/.test(text)) issues.push('出现中文：' + text.match(/[一-鿿]+/)[0].slice(0, 8))
  if (/\bundefined\b|\[object Object\]/.test(text)) issues.push('文案里有 undefined 或 [object Object]')
  return issues
}

// 官方胶囊在截图里的位置，按宽高比例。与底座左上安全区用同一组变量。
function capsule() {
  const box = document.createElement('div')
  box.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;top:var(--safe-top);right:calc(var(--lp-hud-right) - 8px);' +
    'width:var(--lp-capsule-width);height:var(--lp-capsule-height)'
  document.querySelector('[data-game-stage]')?.append(box)
  const r = box.getBoundingClientRect()
  box.remove()
  return r.width ? { left: r.left / innerWidth, top: r.top / innerHeight, width: r.width / innerWidth, height: r.height / innerHeight } : undefined
}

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
  const record = async (page, sheet, label, language) => {
    await settle(page)
    const issues = await page.evaluate(inspect, { language, dom })
    if (issues.length) problems.push(sheet + ' ' + label + '：' + issues.join('，'))
    for (const { path, ...spot } of await page.evaluate(cramped, least)) {
      // 不同面板常共用一个容器，同一位置在各面板里是不同的控件。首屏已有的仍算同一个。
      const key = tight.has(path) || !screens.some(screen => 'layout-' + screen.name === sheet) ? path : sheet + path
      const seen = tight.get(key)
      if (!seen || spot.width * spot.height < seen.width * seen.height) tight.set(key, { ...spot, at: sheet.slice('layout-'.length) + ' ' + label })
    }
    if (!cells.has(sheet)) cells.set(sheet, [])
    cells.get(sheet).push({ label, issue: issues.join('，'), capsule: await page.evaluate(capsule), image: await page.screenshot({ type: 'jpeg', quality: 72 }) })
  }
  for (const language of kit.languages) {
    const page = await kit.enter(await kit.phone({ locale: language }))
    // 底座的开局提示显示时会临时隐藏玩法指引，等它收起再截图。
    await page.locator('[data-lp-notice]').first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(300)
    for (const [width, height] of kit.sizes) {
      await page.setViewportSize({ width, height })
      for (const full of [false, true]) {
        await kit.fullscreen(page, full)
        await record(page, 'layout-' + width + (full ? '-full' : '-card'), language, language)
      }
      await kit.fullscreen(page, false)
    }
    await page.setViewportSize({ width: kit.sizes[0][0], height: kit.sizes[0][1] })
    // 贴边的按钮随视口移动，等它到位再点。
    await settle(page)
    for (const screen of screens) {
      await screen.open(page, kit)
      await record(page, 'layout-' + screen.name, language, language)
      await screen.close?.(page, kit)
    }
    await page.context().close()
  }
  // 每档尺寸一张：上一行卡片，下一行全屏。
  for (const [width] of kit.sizes) {
    const row = mode => cells.get('layout-' + width + mode).map(cell => ({ ...cell, label: cell.label + (mode === '-full' ? ' 全屏' : ' 卡片') }))
    await kit.sheet('layout-' + width, [...row('-card'), ...row('-full')], kit.languages.length)
  }
  for (const screen of screens) await kit.sheet('layout-' + screen.name, cells.get('layout-' + screen.name), kit.languages.length)

  // 不支持的语言回退英文。
  const other = await kit.enter(await kit.phone({ locale: 'fr-FR' }))
  const lang = (await kit.stage(other)).lang
  if (lang !== 'en-US') problems.push('fr-FR 应回退 en-US，实际 html.lang=' + (lang || '空'))

  // 触控区偏小只提醒，不算失败。全部明细进日志，结论里列最小的几个。
  const small = [...tight.values()].sort((a, b) => a.width * a.height - b.width * b.height)
    .map(({ name, width, height, at }) => name + ' ' + width + '×' + height + '（' + at + '）')
  if (small.length) console.log('有效点击区不足 ' + least + '×' + least + '：\n' + small.join('\n'))

  const sheets = '拼图 .screenshots/qa/layout-*.jpg'
  if (problems.length) throw new Error(problems.length + ' 处布局或语言问题，' + sheets + '：' + problems.slice(0, 4).join('；') +
    (problems.length > 4 ? '；其余见拼图上标红的格子' : ''))
  kit.note(sheets)
  if (small.length) kit.note('提醒：' + small.length + ' 个控件的有效点击区不足 ' + least + '×' + least + '：' + small.slice(0, 4).join('、') +
    (small.length > 4 ? '，其余见 .screenshots/qa/layout.log' : ''))
  if (!dom) kit.note('未开启 dom，按钮遮挡和文字溢出只能看拼图')
  if (kit.languages.length < 5) kit.note('只跑了 ' + kit.languages.join('、'))
}
