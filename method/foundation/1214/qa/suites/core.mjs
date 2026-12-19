// 就绪与首个核心操作。与工坊签收前的回放同一套规则：新玩家进正式局，
// 只按 data-lp-enter 和 data-lp-core 真实触控，底座记录一次 first_core_action。
const limit = 8

export default async function core(kit) {
  const page = await kit.phone({ locale: 'zh-CN' })
  await kit.enter(page)
  const names = (await kit.events(page)).map(e => e.event_type)
  for (const kept of ['enter_game', 'room_joined'])
    kit.assert.ok(names.includes(kept), '没有收到底座的 ' + kept + ' 事件，请保留底座事件')
  await page.waitForTimeout(500)
  const first = async () => (await kit.events(page, 'first_core_action')).filter(e => e.element_type === 'game')
  kit.assert.equal((await first()).length, 0, '没有任何触控就记录了首个核心操作')
  await kit.shot(page, 'core-ready')
  const enter = page.locator('[data-lp-enter]').filter({ visible: true })
  const mark = page.locator('[data-lp-core]').filter({ visible: true })
  for (let step = 1; step <= limit; step++) {
    const found = await enter.or(mark).first().waitFor({ timeout: 8000 }).then(() => true, () => false)
    kit.assert.ok(found, step === 1 ? '正式局中找不到可见的 data-lp-core 标记'
      : '第 ' + (step - 1) + ' 步后找不到下一处标记，正式局仍未记录 first_core_action')
    const opening = await enter.count() > 0
    const target = opening ? enter.first() : mark.first()
    const raw = opening ? 'tap' : (await target.getAttribute('data-lp-core'))?.trim()
    await kit.gesture(page, target, !raw || raw === 'true' ? 'tap' : raw)
    const seen = await kit.until(async () => (await first()).length, '', 2500).catch(() => 0)
    if (!seen) continue
    await page.waitForTimeout(600)
    const actions = await first()
    kit.assert.equal(actions.length, 1, '一次挂载记录了 ' + actions.length + ' 次首个核心操作')
    await kit.shot(page, 'core-done')
    return kit.note(step + ' 步触控后记录首个核心操作 ' + String(actions[0].element_id).slice(0, 64))
  }
  throw new Error('按标记真实触控 ' + limit + ' 步后，正式局仍未记录 first_core_action')
}
