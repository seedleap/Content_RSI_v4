# 内购接入

只在用户要求内购时接入。没有要求就保持底座原样，不要创建 `public/commerce.json`。

付款、扣币和到账由平台负责，底座负责把到账换成权益。作品只写三样：卖什么、长什么样、买到后玩法里发生什么。

```text
商店 buy() → App 收银台扣 Loopit 币 → 平台发货到付费余额
  → 玩家本人的会话核销并存记录（backend/src/commerce.ts）→ 房间读记录（server/commerce.ts）→ 本作的 apply 生效并进存档
```

## 接入步骤

1. 运行 `node scripts/commerce.mjs init`，得到商品表 `public/commerce.json`、后端入口 `backend/src/extend.ts` 和商店起步样式 `src/Shop.tsx`。这三个文件归本作所有。
2. 改商品表。价格是 Loopit 币，80 币约 0.5 美元。商品图放在 `public/assets/` 下，写成 `public/assets/image/crown@r1.png` 这样的路径，备好后把 `enabled` 改为 true。商品名和说明用英文，五种语言的文字写在 Shop.tsx。
3. 分清两类资产。**永久**的什么都不用声明，买一次一直拥有。**用掉就没有**的，如金币包，在 `extend.ts` 的 `consume` 里列出资产编号。每件商品只发 1 份，1 份值多少写在 `apply` 里。
4. 在 `server/rules.ts` 用 `withCommerce` 包住玩法，写 `apply`。
5. 在 `src/view.ts` 从 `../server/shared/purchases` 引用 `purchasesOf`，返回 `purchases: purchasesOf(state, sessionId)`。view.ts 会被官方房间检查单独加载，不能引用 `src/` 里的其他模块，刚入座时 `state` 可能还是空的。再在 `src/Game.tsx` 调用一次 `useCommerce(game, game.view?.purchases)`，把结果交给商店。

```ts
// server/rules.ts
export const rules = withPresence(withCommerce(gameplay, {
  // 每次收到整份权益。永久商品按整份覆盖，退款后会少。
  apply(state, id, { owned, granted }) {
    const seat = seats.get(id)
    if (!seat?.loaded) return false              // 本人存档还没读到，底座稍后再来
    seat.crown = !!owned.gold_crown
    // 消耗品：把没进存档的份数换成内容，并把已领份数写进同一份存档。
    const { items, claimed } = claim(seat.save.claimed, granted)
    for (const { asset, count } of items) if (asset === 'coin_ticket') seat.save.coins += 500 * count
    if (items.length) { seat.save.claimed = claimed; seat.saver.markDirty(); seat.saver.commit() }
  },
}))
```

## 规则

- **消耗品必须有云存档。** `claimed` 和发放的内容写在同一份存档里，存成了就不会再发，没存成下次会重新算出来。没有存档的作品只卖永久商品。
- **权益只由房间生效。** 页面不加币、不解锁，也不根据 `delivered` 自己发货。商店按 `product.state` 显示：`available` 可买，`pending` 上一笔没有结论，`owned` 已付款正在生效，`active` 已生效。
- **购买只调用 `commerce.buy(id)`**，不另做确认弹窗。用 `outcomeText(结果)` 显示返回值，里面的“没有扣费”只用在确定没有提交的结果上。
- **余额不够时要能直接买。** 卖金币、钻石这类会花掉的资源时，每个花它的按钮在余额不够时仍可点，点了直接 `buy` 够用的最小一档，都不够就选最大一档。不要禁用按钮，也不要只给提示。到账后由玩家再点一次，不自动扣。
- `buy` 弹出的是 App 付款面板。作品只能传商品编号，面板里的文字、价格和余额由 App 显示，改不了。
- 试玩和断线练习时不能付款，购买按钮按 `commerce.canBuy` 禁用。不要用商店打断开局、强制弹出或挡住核心操作。
- 上线后不改资产编号和类别，不删已卖过的资产。改价格或发放内容时把 `product_version` 加 1，只改文字和图片不用加。
- 老 App 和外部浏览器不能付款，`buy` 返回 `unavailable`，其余玩法照常。

余额不够的花费按钮标 `data-lp-short`，值为要买的商品编号：

```tsx
const short = coins < price
<button data-lp-short={short ? 'coin_pouch' : undefined} disabled={!commerce.canBuy}
  onClick={async () => short ? setOutcome(await commerce.buy('coin_pouch')) : spend()}>{price}</button>
```

## 本机跑通

有 `public/commerce.json` 时，`pnpm dev` 自动启用本机模拟平台：每台浏览器一个模拟账号，付款时弹出测试收银台，可以确认、取消或拒绝，不产生真实订单。云存档也接到同一个模拟平台，数据在内存里，重启清空。地址后加 `?local_uid=1001` 可指定账号。

`pnpm -s qa shop` 核对余额不够时能直接买、取消不扣、付款后生效、同房他人不受影响、重进后还在。它按标记操作：商店入口标 `data-lp-shop`，购买按钮标 `data-lp-buy="商品编号"`、`data-lp-state={product.state}`，消耗品再标 `data-lp-consumable`。入口要先走别的步骤时写 `qa/game.mjs` 的 `shop`。卖消耗品时要写 `ledger`，它会核对到账且重进不重复。花费按钮不在商店首页时写 `short`，逐个列出有花费按钮的界面，没列出或没标记的不会被核对。消耗品都是买来立即生效、没有花费按钮时，在 `skip` 里给 `short` 写明原因。工坊签收会再跑一遍这个套件，未通过不签收。

`node scripts/commerce.mjs check` 核对商品表和接线，`pnpm build` 会自动运行。真实扣币、App 收银台和线上到账不在本机范围内，写进 README 的未验证项。

## 埋点

`useCommerce` 会上报下面三个事件，在 `telemetry.json` 登记：

```json
{"eventType":"gameplay_shop_open","elementId":"shop","when":"conditional","fields":[],"meaning":"打开商店"}
{"eventType":"gameplay_purchase_start","elementId":"shop","when":"conditional","fields":["product","price"],"meaning":"点击购买，价格为 Loopit 币"}
{"eventType":"gameplay_purchase_result","elementId":"shop","when":"conditional","fields":["product","price","outcome"],"meaning":"收银台返回的结果。成交和收入以平台订单为准"}
```
