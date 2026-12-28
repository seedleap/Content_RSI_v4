// 商店到权益生效。在本机模拟平台上购买，不产生真实订单，跑的是本作真实的后端入口、平台客户端和房间。
// 只依赖按钮的标记：data-lp-buy 为商品编号，data-lp-state 为 useCommerce 给出的状态，
// data-lp-short 标在余额不够的花费按钮上，值为补充它的商品编号。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { consumed, priceNote } from '../../scripts/commerce.mjs'
import { root } from '../kit.mjs'

// 界面随时可能重画。按钮在滚动途中被换掉就重新取一次。
const reveal = (kit, target) => kit.until(() => target.scrollIntoViewIfNeeded({ timeout: 2000 }).then(() => true, () => false), '购买按钮滚不进屏幕')
// 这笔购买结束的依据是界面，不数埋点。底座每秒只收 8 条普通事件，连着点几个按钮时会丢掉一部分，购买本身不受影响。
const usable = target => target.isEnabled({ timeout: 1000 }).catch(() => false)
// 有的按钮付款期间不禁用，看不出何时结束，所以再停半秒，免得下一次点按撞上这一笔的收尾。
const finished = async (kit, page, done, message) => { await kit.until(done, message, 20000); await page.waitForTimeout(500) }

// 新玩家余额不够时，逐个点花费按钮，都要直接弹出收银台。禁用或只给提示都不算通过。
async function shortage(kit, onSale, open) {
  const page = await kit.phone(), marks = page.locator('[data-lp-short]').filter({ visible: true })
  for (const show of kit.hooks.short?.length ? kit.hooks.short : [open]) {
    const enter = async () => {
      await page.goto('about:blank')
      await kit.enter(page)
      await show(page, kit)
      return kit.until(() => marks.count(), '余额不够时没有看到带 data-lp-short 的花费按钮，用法见 guides/commerce.md', 10000)
    }
    const total = await enter()
    for (let i = 0; i < total; i++) {
      if (await marks.count() !== total) await enter()
      const spend = marks.nth(i), id = await spend.getAttribute('data-lp-short')
      kit.assert.ok(onSale.some(p => p.product_id === id), 'data-lp-short 要写已上架的商品编号，现在是 ' + id)
      await kit.until(() => usable(spend), '余额不够时花费按钮被禁用，买不到 ' + id, 5000)
      await reveal(kit, spend)
      await kit.tap(page, spend)
      await kit.until(() => page.locator('[data-local-checkout="' + id + '"]').count(), '余额不够时点花费按钮，没有弹出 ' + id + ' 的收银台', 10000)
      await kit.tap(page, '[data-local-pay="closed"]')
      // 按钮恢复可点，或界面已经切走。
      await finished(kit, page, async () => !await spend.count() || await usable(spend), '取消付款后花费按钮一直点不动：' + id)
    }
  }
}

export default async function shop(kit) {
  const catalog = await (await fetch(new URL('commerce.json', kit.url))).json()
  const onSale = catalog.products.filter(p => p.enabled)
  kit.assert.ok(onSale.length, 'public/commerce.json 没有已上架的商品')
  kit.note(priceNote(catalog))
  const open = async page => {
    if (kit.hooks.shop) await kit.hooks.shop(page, kit)
    else await kit.tap(page, '[data-lp-shop]')
    await kit.until(async () => await page.locator('[data-lp-buy]').count(), '打开商店后没有看到带 data-lp-buy 的购买按钮', 15000)
  }
  const button = (page, id) => page.locator('[data-lp-buy="' + id + '"]').first()
  const state = (page, id) => button(page, id).getAttribute('data-lp-state')
  const buy = async (page, id, answer) => {
    await kit.until(async () => await state(page, id) === 'available' && await button(page, id).isEnabled(), id + ' 的购买按钮一直不可用', 15000)
    await reveal(kit, button(page, id))
    await kit.tap(page, button(page, id))
    await kit.until(async () => await page.locator('[data-local-checkout="' + id + '"]').count(), '点购买后没有弹出收银台', 15000)
    await kit.tap(page, '[data-local-pay="' + (typeof answer === 'function' ? await answer() : answer) + '"]')
  }
  const results = async page => (await kit.events(page, 'gameplay_purchase_result')).map(e => e.data.outcome)
  const settled = (page, id) => finished(kit, page, async () => await usable(button(page, id)) || ['owned', 'active'].includes(await state(page, id)),
    '付款后 ' + id + ' 的购买按钮一直停在处理中')

  // 消耗品以 backend/src/extend.ts 的 consume 为准。页面要等平台记录读到才知道，刚开店就按页面判断会把消耗品当成永久商品。
  const spent = consumed(readFileSync(join(root, 'backend/src/extend.ts'), 'utf8'))
  const consumable = onSale.filter(p => spent.includes(p.reward.params.asset_id)), lasting = onSale.find(p => !consumable.includes(p))
  if (consumable.length) {
    if (kit.hooks.skip?.short) kit.note('没有核对缺币购买：' + kit.hooks.skip.short)
    else await shortage(kit, onSale, open)
  }

  const a = await kit.enter(await kit.phone())
  await open(a)

  // 收银台中途出错时结果不明。先不让重复付款，底座核对平台记录、确认没到账后要能重新购买。
  // 旧底座的收银台没有这个按钮，就照常取消。
  const mishap = (lasting ?? consumable[0]).product_id, failing = a.locator('[data-local-pay="error"]')
  await buy(a, mishap, async () => await failing.count() ? 'error' : 'closed')
  await kit.until(async () => await state(a, mishap) === 'available' && await usable(button(a, mishap)),
    '收银台出错又没到账，' + mishap + ' 一直不能重新购买', 40000)

  if (lasting) {
    const id = lasting.product_id
    await buy(a, id, 'closed')
    await settled(a, id)
    kit.assert.equal(await state(a, id), 'available', '取消付款后商品变成了已拥有')
    await buy(a, id, 'confirm')
    await kit.until(async () => await state(a, id) === 'active', '付款后房间一直没有让权益生效，检查 withCommerce 的 apply', 20000)
    await kit.shot(a, 'shop-active')
    // 同房的另一位玩家没有买，不应跟着拥有。
    const b = await kit.enter(await kit.phone())
    await open(b)
    kit.assert.equal(await state(b, id), 'available', '没有购买的玩家也拥有了 ' + id)
  } else kit.note('没有永久商品')

  if (consumable.length) {
    const id = consumable[0].product_id, ledger = () => kit.hooks.ledger?.(a, kit)
    const before = await ledger()
    await buy(a, id, 'confirm')
    await settled(a, id)
    if (kit.hooks.ledger) await kit.until(async () => await ledger() !== before, '买了 ' + id + ' 之后进度没有变化', 20000)
    else kit.note('未提供 ledger，没有核对消耗品到账')
  }
  // 埋点只核对接上了，不要求一条不少。
  const outcomes = await kit.until(async () => { const list = await results(a); return list.length && list }, '没有收到购买埋点，购买要经 useCommerce 的 buy', 5000)
  kit.assert.deepEqual(outcomes.filter(o => !['cancelled', 'delivered', 'unknown'].includes(o)), [], '购买返回了意外的结果')

  // 重进：永久商品仍在，消耗品不丢也不重复发。
  const after = await kit.hooks.ledger?.(a, kit)
  await a.waitForTimeout(1500)
  await a.goto('about:blank')
  await kit.enter(a)
  if (kit.hooks.ledger && consumable.length) {
    await kit.until(async () => await kit.hooks.ledger(a, kit) === after, '重进后消耗品的进度与离开前不一致', 15000)
    await a.waitForTimeout(3000)
    kit.assert.equal(await kit.hooks.ledger(a, kit), after, '重进后消耗品又发了一次')
  }
  await open(a)
  if (lasting) await kit.until(async () => await state(a, lasting.product_id) === 'active', '重进后永久商品没有生效', 20000)
  await kit.shot(a, 'shop-again')
}
