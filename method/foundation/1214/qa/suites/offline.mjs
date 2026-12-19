// 连不上和掉线：都能继续练习，练习不记首操、不改正式进度，恢复后回到原房间。
export default async function offline(kit) {
  const { loop, practice, ledger } = kit.hooks
  const first = async () => (await kit.events(page, 'first_core_action')).length
  await kit.link('drop')
  const page = await kit.enter(await kit.phone(), { mode: 'practice', timeout: 15000 })
  await page.locator('[data-lp-notice]').first().waitFor({ state: 'visible', timeout: 6000 })
    .catch(() => { throw new Error('连不上时没有显示底座的联网提示') })
  if (practice) await practice(page, kit)
  else kit.note('未提供 practice，没有在练习中操作')
  kit.assert.equal(await first(), 0, '还没入座的练习记录了首个核心操作')
  await kit.shot(page, 'offline-practice')

  await kit.link('online')
  await kit.mode(page, 'live')
  const fresh = ledger ? await ledger(page, kit) : undefined
  if (loop) await loop(page, kit)
  else kit.note('未提供 loop，没有核对正式操作')
  const formal = await kit.stage(page)
  const saved = ledger ? await ledger(page, kit) : undefined
  const counted = await first()
  kit.assert.ok(formal.room, '正式局缺少房间号')

  await kit.link('drop')
  await kit.mode(page, 'practice', 8000)
  if (practice) await practice(page, kit)
  kit.assert.equal(await first(), counted, '掉线练习记录了首个核心操作')
  await page.waitForTimeout(1100)
  await kit.link('online')
  await kit.mode(page, 'live')
  await page.locator('[data-lp-notice]:not([data-lp-notice="feedback"])').waitFor({ state: 'hidden', timeout: 12000 })
    .catch(() => { throw new Error('恢复联网后联网提示没有消失') })
  const back = await kit.stage(page)
  kit.assert.equal(back.room, formal.room, '短暂掉线后没有回到原房间')
  if (formal.me) kit.assert.equal(back.me, formal.me, '短暂掉线后换了座位')
  if (ledger) {
    kit.assert.notEqual(saved, undefined, 'ledger 需要返回可比较的值')
    kit.assert.deepEqual(await ledger(page, kit), saved, '练习中的收入或进度被带回了正式局')
    if (loop && practice) kit.assert.notDeepEqual(saved, fresh, 'loop 之后 ledger 没有变化，无法证明练习不记账')
  } else kit.note('未提供 ledger，没有核对练习不记账')
  kit.assert.ok(await first() <= 1, '首个核心操作记录了多次')
  await kit.shot(page, 'offline-back')
}
