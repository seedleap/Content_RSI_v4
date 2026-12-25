// 就绪与首个核心操作。与工坊签收前的回放同一套规则：新玩家进正式局，
// 只按 data-lp-enter 和 data-lp-core 真实触控，底座记录一次 first_core_action。
export default async function core(kit) {
  const page = await kit.phone({ locale: 'zh-CN' })
  await kit.enter(page)
  const names = (await kit.events(page)).map(e => e.event_type)
  for (const kept of ['enter_game', 'room_joined'])
    kit.assert.ok(names.includes(kept), '没有收到底座的 ' + kept + ' 事件，请保留底座事件')
  await page.waitForTimeout(500)
  await kit.shot(page, 'core-ready')
  const { step, action } = await kit.firstAction(page)
  await kit.shot(page, 'core-done')
  kit.note(step + ' 步触控后记录首个核心操作 ' + action)
}
