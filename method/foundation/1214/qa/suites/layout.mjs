// 语言与竖屏：五种语言 × 三档尺寸 × 卡片和全屏。能自动判断的只有 DOM 上的信息，
// 画布里的文字和构图看拼图：每档尺寸一张，五列语言、两行模式，有问题的格子标题标红。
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

export default async function layout(kit) {
  const { screens = [], dom = false } = kit.hooks
  const cells = new Map(), problems = []
  const settle = async page => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    await page.waitForTimeout(120)
  }
  const record = async (page, sheet, label, language) => {
    await settle(page)
    const issues = await page.evaluate(inspect, { language, dom })
    if (issues.length) problems.push(sheet + ' ' + label + '：' + issues.join('，'))
    if (!cells.has(sheet)) cells.set(sheet, [])
    cells.get(sheet).push({ label, issue: issues.join('，'), image: await page.screenshot({ type: 'jpeg', quality: 72 }) })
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

  const sheets = '拼图 .screenshots/qa/layout-*.jpg'
  if (problems.length) throw new Error(problems.length + ' 处布局或语言问题，' + sheets + '：' + problems.slice(0, 4).join('；') +
    (problems.length > 4 ? '；其余见拼图上标红的格子' : ''))
  kit.note(sheets)
  if (!dom) kit.note('未开启 dom，按钮遮挡和文字溢出只能看拼图')
  if (kit.languages.length < 5) kit.note('只跑了 ' + kit.languages.join('、'))
}
