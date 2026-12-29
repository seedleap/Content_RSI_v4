# 内购接入

只在用户要求内购时接入。没有要求就保持底座原样，不要创建 `public/commerce.json`。

付款、扣币和到账由平台负责，底座负责把到账换成权益。作品只写三样：卖什么、长什么样、买到后玩法里发生什么。

```text
商店 buy() → App 收银台扣 Loopit 币 → 平台发货到付费余额
  → 玩家本人的会话核销并存记录（backend/src/commerce.ts）→ 房间读记录（server/commerce.ts）→ 本作的 apply 生效并进存档
```

## 接入步骤

1. 运行 `node scripts/commerce.mjs init`，得到商品表 `public/commerce.json`、后端入口 `backend/src/extend.ts` 和商店起步样式 `src/Shop.tsx`。这三个文件归本作所有。
2. 改商品表。价格是 Loopit 币，80 币约 0.5 美元，怎么定见[定价](#定价)。商品图放在 `public/assets/` 下，写成 `public/assets/image/crown@r1.png` 这样的路径，备好后把 `enabled` 改为 true。商品名和说明用英文，同时写进 `src/copy/en.json` 的 `item.<商品编号>.title` 和 `item.<商品编号>.about`，再运行 `pnpm -s translate` 补齐其他语言。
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

## 定价

- **先想一个重度玩家会花多少**，再分到他陆续会买的几件上。没有另外说明时按约 320 币算。这不是全部商品加起来的总价，商品再多也不用摊薄单价。
- **充一次常见是 80 币。** 余额不够的玩家买 1 币的东西也要先充一次，所以主要商品按充一两次能买下来定，约 40 到 160 币。少数小额消耗品可以更低，稀有外观和大礼包可以更高。
- 首件商品要让人觉得充这一次就值，如把新用户礼包定在 80 币以内。
- 接入时沿用原型的商品，但价格按这里核对一遍。`node scripts/commerce.mjs check`、`pnpm build` 和 `qa shop` 都会列出最低、中位、最高价和整店合计。中位价低于 40 币时会提醒，不拦。

## 规则

- **消耗品必须有云存档。** `claimed` 和发放的内容写在同一份存档里，存成了就不会再发，没存成下次会重新算出来。没有存档的作品只卖永久商品。
- **权益只由房间生效。** 页面不加币、不解锁，也不根据 `delivered` 自己发货。商店按 `product.state` 显示：`available` 可买，`pending` 上一笔没有结论，`owned` 已付款正在生效，`active` 已生效。
- **购买只调用 `commerce.buy(id)`**，不另做确认弹窗。用 `outcomeText(结果)` 显示返回值。关掉收银台只说“已取消”，不要自己加“没有扣费”，玩家的充值可能还在处理。
- **付款时游戏会退到后台。** 安卓 App 打开收银台就暂停网页，结果先返回，画面随后才恢复。付款前后不要关掉商店或重开这一局，不要用 `game.paused` 判断付款是否失败。
- **结果不明会自动解开。** 返回 `unknown` 时该商品显示 `pending`，底座约 10 秒后核对平台记录，确认没到账就恢复 `available`。不用另做刷新按钮，也不要自己加锁。
- **Loopit 币价格统一用底座图标。** 从 `src/commerce.ts` 导入 `coinIcon` 作图片地址，放在价格数字前，如 `<img src={coinIcon} alt="" />`，不改色、不重画。商店、补充资源的按钮和礼包标价都一样。局内金币、钻石等是另一套经济，用本作自己的图标，不能用它。
- **分清两种余额。** 游戏判断玩家是否有足够的局内资源。Loopit 币余额、报价、确认和充值都由 App 收银台处理。只传商品 ID 给 `commerce.buy`，不直接调用原生桥或读取平台钱包。
- 试玩和断线练习时不能付款，购买按钮按 `commerce.canBuy` 禁用。不要用商店打断开局、强制弹出或挡住核心操作。
- 上线后不改资产编号和类别，不删已卖过的资产。改价格或发放内容时把 `product_version` 加 1，只改文字和图片不用加。
- 老 App 和外部浏览器不能付款，`buy` 返回 `unavailable`，其余玩法照常。

## 局内资源不足

卖可花费的资源时，检查每个消费入口，包括商店外、装扮、礼包、加成和送礼。玩家缺资源时按钮仍可点，标明要补的资源和数量。点击后直接拉起对应商品的 App 收银台，结束本次消费。取消、待处理、失败都不发货。到账后刷新余额，由玩家再点一次购买原道具。保留免费获取途径。没卖的资源只提示玩法获取方式。

从 `src/commerce.ts` 导入 `selectTopUp`，传入该资源的缺口和各档实际到账数量。选够用的最小档；都不够时选最大档，明确还差多少。选中的档位暂不可买时不自动换更贵的档。按产出变化的礼包用当前估算值，说明实际到账规则。商品 ID 和数量与本作发放逻辑共用一份定义，首屏未打开商店时也能选档。

```tsx
const gap = price - coins
const pack = selectTopUp(gap, coinPacks) // 例如 [{ id: 'coin_pouch', amount: 500 }]
<button data-lp-short={pack?.id} disabled={!game.canAct || (!!pack && !commerce.canBuy)}
  onClick={async () => {
    if (gap <= 0) return spend()
    if (!pack) return showHowToEarn()
    setOutcome(await commerce.buy(pack.id))
  }}>{pack ? topUpLabel(pack.amount, Math.max(0, gap - pack.amount)) : price}</button>
```

## 本机跑通

有 `public/commerce.json` 时，`pnpm dev` 自动启用本机模拟平台：每台浏览器一个模拟账号，付款时弹出测试收银台，可以确认、取消、拒绝或模拟出错，不产生真实订单。它照安卓 App 的顺序让网页退到后台再恢复。云存档也接到同一个模拟平台，数据在内存里，重启清空。地址后加 `?local_uid=1001` 可指定账号。

`pnpm -s qa shop` 核对余额不够时能直接买、收银台出错后能重新购买、取消不扣、付款后生效、同房他人不受影响、重进后还在。它按标记操作：商店入口标 `data-lp-shop`，购买按钮标 `data-lp-buy="商品编号"`、`data-lp-state={product.state}`。哪些是消耗品按 `consume` 判断。入口要先走别的步骤时写 `qa/game.mjs` 的 `shop`。卖消耗品时要写 `ledger`，它会核对到账且重进不重复。花费按钮不在商店首页时写 `short`，逐个列出有花费按钮的界面，没列出或没标记的不会被核对。收银台关掉后按钮要恢复可点。消耗品都是买来立即生效、没有花费按钮时，在 `skip` 里给 `short` 写明原因。工坊签收用自己的这份套件再跑一遍，未通过不签收。

`node scripts/commerce.mjs check` 核对商品表和接线，`pnpm build` 会自动运行。真实扣币、App 收银台和线上到账不在本机范围内，写进 README 的未验证项。

## 埋点

`useCommerce` 会上报下面三个事件，在 `telemetry.json` 登记：

```json
{"eventType":"gameplay_shop_open","elementId":"shop","when":"conditional","fields":[],"meaning":"打开商店"}
{"eventType":"gameplay_purchase_start","elementId":"shop","when":"conditional","fields":["product","price"],"meaning":"点击购买，价格为 Loopit 币"}
{"eventType":"gameplay_purchase_result","elementId":"shop","when":"conditional","fields":["product","price","outcome","code"],"meaning":"收银台返回的结果。code 只在出错时有，是错误代号。成交和收入以平台订单为准"}
```

购买结果返回就上报，退到后台、断线或本局已结算时也照样记。连着点得很快时，发起购买可能少记几条，不用为此给购买加间隔或补发。`qa shop` 只核对收到过购买结果，不逐笔对数。
