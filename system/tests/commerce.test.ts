import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { assertPinned, installBase, pinnedFiles, restorePinned } from '../workshop/foundation.ts'
import { base, load } from './commerce-kit.ts'
import { enableCommerce, products } from './commerce.ts'
import { shopPrices } from '../workshop/shop.ts'
import { writeProbe } from './probe.ts'

const {createStore, createHost, HttpError} = await load('server/localDock.mjs')
const {createCommerce} = await load('backend/src/commerce.ts')
const {default:plain} = await load('backend/src/handler.ts')
const {claim, withCommerce} = await load('server/commerce.ts')
const {createShop, outcomeText, selectTopUp} = await load('src/commerce.ts')
const {baseTexts} = await load('src/baseCopy.ts')
const {purchasesOf} = await load('server/shared/purchases.ts')
const {DockClientError} = await load('src/dock/index.ts')
const {catalogProblems, check, prices, priceNote} = await import(pathToFileURL(join(base, 'scripts/commerce.mjs')).href)

const declaration = {schema_version:2, assets:['gold_crown', 'coin_ticket'].map(asset_id => ({asset_id, type:'balance', name:asset_id})), products}
const uid = '1001'
function dock(options:{consume?:string[]} = {consume:['coin_ticket']}) {
  const store = createStore(), call = createHost(createCommerce(declaration, options), store)
  let n = 0
  const send = async (path:string, options:object = {}) => {
    const reply = await call(path, {uid, ...options})
    return {status:reply.status, body:await reply.json()}
  }
  return {store, send, state:async (server = false) => (await send('/api/commerce/state', {server})).body,
    refresh:(id = 'op-' + ++n, server = false) => send('/api/commerce/refresh', {method:'POST', server, body:{operationId:id, input:{}}})}
}

test('a game without a shop answers its save and board routes exactly as before and has no paid routes', async () => {
  const call = createHost(plain)
  assert.equal((await call('/api/base/board')).status, 200)
  assert.deepEqual(await (await call('/api/base/save', {uid})).json(), {save:null, epoch:0})
  const claimed = await (await call('/api/base/save/load', {method:'POST', uid, server:true, body:{operationId:'lease', input:{}}})).json()
  assert.ok(claimed.result.epoch > 0)
  assert.equal((await call('/api/base/save/load', {method:'POST', uid, body:{operationId:'lease', input:{}}})).status, 403)
  for (const path of ['/api/commerce/state', '/api/commerce/refresh', '/api/other']) assert.equal((await call(path, {uid})).status, 404)
})

test('delivered units are spent once and counted, permanent goods stay owned until refunded', async () => {
  const {store, send, state, refresh} = dock()
  assert.deepEqual(await state(), {rev:0, owned:{}, granted:{}, consume:['coin_ticket'], stale:false})
  // Nothing to settle writes nothing.
  assert.equal((await refresh()).body.result.rev, 0)
  assert.equal(store.rows.size, 0)
  store.credit(uid, 'gold_crown', 1)
  store.credit(uid, 'coin_ticket', 3)
  assert.equal((await state()).stale, true)
  const first = await refresh('same')
  assert.deepEqual(first.body.result, {rev:1, owned:{gold_crown:1}, granted:{coin_ticket:3}, consume:['coin_ticket'], more:false})
  assert.equal(store.balance(uid, 'coin_ticket').count, 0)
  assert.equal(store.balance(uid, 'gold_crown').count, 1)
  // A lost reply is retried under the same ID and returns the same receipt.
  assert.deepEqual((await refresh('same')).body, first.body)
  assert.equal((await state()).stale, false)
  store.credit(uid, 'gold_crown', -1)
  assert.deepEqual((await refresh()).body.result.owned, {})
  // Another player sees nothing of it.
  assert.deepEqual((await send('/api/commerce/state', {uid:'1002'})).body.granted, {})
})

test('a crash between spending and recording loses nothing, also when no balance is left', async t => {
  const {store, refresh, state} = dock()
  store.credit(uid, 'coin_ticket', 2)
  const session = store.session
  let applied = 0
  t.mock.method(store, 'session', (who:object) => {
    const sdk = session(who), {apply} = sdk.gameplay
    return {...sdk, gameplay:{...sdk.gameplay, async apply(id:string) {
      const done = await apply(id)
      if (++applied === 2) throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'connection lost')
      return done
    }}}
  })
  assert.equal((await refresh()).status, 503)
  assert.equal(store.balance(uid, 'coin_ticket').count, 0)
  assert.deepEqual((await state(true)).granted, {})
  assert.equal((await state()).stale, true)
  assert.deepEqual((await refresh()).body.result.granted, {coin_ticket:2})
  assert.equal(applied, 2)
})

test('two devices settling at once and a large delivery still count every unit exactly once', async () => {
  const {store, refresh, state} = dock()
  store.credit(uid, 'coin_ticket', 5)
  const both = await Promise.all([refresh(), refresh()])
  assert.deepEqual(both.map(r => r.status), [200, 200])
  assert.equal((await state()).granted.coin_ticket, 5)
  store.credit(uid, 'coin_ticket', 45)
  const more = []
  do more.push((await refresh()).body.result); while (more.at(-1).more)
  assert.deepEqual(more.map(r => r.granted.coin_ticket), [25, 45, 50])
  assert.equal((await state()).stale, false)
})

test('the room may read the record but never spend, and an older balance never revokes a newer purchase', async t => {
  const {store, refresh, state} = dock()
  assert.equal((await refresh('room', true)).status, 403)
  store.credit(uid, 'gold_crown', 1)
  const early = await store.session({uid}).gameplay.getBalances(['gold_crown', 'coin_ticket'])
  store.credit(uid, 'gold_crown', 1)
  await refresh()
  assert.deepEqual((await state(true)).owned, {gold_crown:2})
  const session = store.session
  t.mock.method(store, 'session', (who:object) => {
    const sdk = session(who)
    return {...sdk, gameplay:{...sdk.gameplay, getBalances:async () => early}}
  })
  assert.deepEqual((await refresh()).body.result.owned, {gold_crown:2})
  assert.throws(() => createCommerce(declaration, {consume:['missing']}), /does not declare/)
})

test('claim pays only what the save has not recorded and never takes back', () => {
  assert.deepEqual(claim(undefined, {coin_ticket:2}), {items:[{asset:'coin_ticket', count:2}], claimed:{coin_ticket:2}})
  assert.deepEqual(claim({coin_ticket:2}, {coin_ticket:2}), {items:[], claimed:{coin_ticket:2}})
  assert.deepEqual(claim({coin_ticket:3, old:1}, {coin_ticket:1}), {items:[], claimed:{coin_ticket:3, old:1}})
})

function room(query:() => Promise<unknown>, apply:(...args:any[]) => unknown = () => {}) {
  const rows = new Map<string, {purchases:string}>()
  const state = {players:new Map([['a', {}]]), personal(id:string) { if (!rows.has(id)) rows.set(id, {purchases:''}); return rows.get(id)! }}
  const inputs:unknown[] = []
  let reads = 0
  const rules = withCommerce({isInput:(raw:unknown) => raw === 'tap', applyInput:(_s:unknown, _id:string, input:unknown) => { inputs.push(input) }}, {apply})
  const server = {available:true, query:async () => { reads++; return query() }}
  return {state, rules, inputs, reads:() => reads, shown:() => JSON.parse(rows.get('a')?.purchases || 'null'),
    join:(player:object = {}, options = {}) => rules.playerJoined(state, {sessionId:'a', uid, name:'A', ...player}, {...server, ...options})}
}
const until = async (ok:() => unknown, ms = 3000) => {
  for (const end = Date.now() + ms; !ok(); await delay(10)) assert.ok(Date.now() < end, 'timed out')
}

test('the room applies purchases once the save is ready, re-reads when asked and stops when the player leaves', async t => {
  t.mock.method(console, 'warn', () => {})
  let record:unknown = {rev:1, owned:{gold_crown:1}, granted:{}}, ready = false
  const seen:number[] = []
  const {state, rules, inputs, reads, shown, join} = room(async () => record, (_s, _id, p) => { if (!ready) return false; seen.push(p.rev) })
  join()
  await until(() => reads() === 1)
  await delay(50)
  assert.equal(shown(), null)
  ready = true
  await until(() => shown()?.rev === 1)
  record = {rev:2, owned:{gold_crown:1}, granted:{coin_ticket:1}}
  // Many reminders collapse into one read, and the game never sees them as input.
  for (let i = 0; i < 20; i++) assert.deepEqual(rules.applyInput(state, 'a', {type:'__commerce'}), {keepTurn:true})
  await until(() => shown()?.rev === 2)
  assert.deepEqual(seen, [1, 2])
  assert.ok(reads() <= 3, String(reads()))
  assert.ok(rules.isInput({type:'__commerce'}) && rules.isInput('tap') && !rules.isInput('other'))
  rules.applyInput(state, 'a', 'tap')
  assert.deepEqual(inputs, ['tap'])
  state.players.delete('a')
  rules.removePlayer(state, 'a')
  const total = reads()
  rules.applyInput(state, 'a', {type:'__commerce'})
  await delay(50)
  assert.equal(reads(), total)
})

test('guests and rooms without a cloud never ask for purchases', async () => {
  for (const [player, options] of [[{uid:undefined}, {}], [{}, {available:false}]] as const) {
    const r = room(async () => assert.fail('must not read'))
    r.join(player, options)
    await delay(20)
    assert.equal(r.reads(), 0)
    assert.equal(r.shown(), null)
  }
})

test('the page reads its own applied purchases and tolerates rows from games without a shop', () => {
  const state = {details:new Map([['a', {purchases:JSON.stringify({rev:3, owned:{gold_crown:1}, granted:{}})}], ['b', {purchases:''}], ['c', {purchases:'{'}], ['d', {}]])}
  assert.deepEqual(purchasesOf(state, 'a'), {rev:3, owned:{gold_crown:1}, granted:{}})
  assert.equal(purchasesOf(state, 'a'), purchasesOf(state, 'a'))
  for (const id of ['b', 'c', 'd', 'none']) assert.equal(purchasesOf(state, id), undefined)
  assert.equal(purchasesOf(undefined, 'a'), undefined)
})

// 平台会话的替身：按给定结果应答，会话出错后要先 refresh 才能再写，与平台客户端一致。
function shopWith(answers:unknown[], record = {rev:0, owned:{} as Record<string, number>, granted:{} as Record<string, number>}) {
  const calls:string[] = []
  let writable = true, down = false, waiting:Record<string, number> = {}
  const shop = createShop({
    catalog:async () => [...products, {...products[0], product_id:'hidden', enabled:false}],
    connect(on:{stored(value:unknown):void, ready():void, broken(error?:unknown):void}) {
      const push = (stale:boolean) => { on.stored({...structuredClone(record), consume:['coin_ticket'], stale}); writable = true; on.ready() }
      const session = {
        async refresh() { calls.push('refresh'); if (down) throw new Error('offline'); push(Object.keys(waiting).length > 0) },
        async command() {
          calls.push('settle')
          for (const [asset, n] of Object.entries(waiting)) {
            const into = asset === 'coin_ticket' ? record.granted : record.owned
            into[asset] = (into[asset] ?? 0) + n
          }
          waiting = {}
          record.rev++
          push(false)
        },
        async purchaseProduct({product_id}:{product_id:string}) {
          assert.ok(writable, 'SESSION_NOT_READY')
          calls.push('buy ' + product_id)
          const answer = answers.shift()
          if (answer instanceof Error) { writable = false; on.broken(answer); throw answer }
          if (answer === 'delivered') { deliver(product_id); push(true) }
          if (answer === 'pending' || answer === 'needs_repair') { writable = false; on.broken() }
          return {status:answer}
        },
      }
      return {ready:Promise.resolve().then(() => push(false)), retry:async () => {}, destroy() {}, session:() => session}
    },
  })
  const deliver = (id:string) => { const {asset_id, amount} = products.find(p => p.product_id === id)!.reward.params; waiting[asset_id] = (waiting[asset_id] ?? 0) + amount }
  return {shop, calls, deliver, offline:(value:boolean) => { down = value }, buys:() => calls.filter(c => c.startsWith('buy')).length}
}

test('a purchase settles before it is reported, permanent goods sell once and consumables sell again', async () => {
  const {shop, calls, buys} = shopWith(['closed', 'delivered', 'delivered', 'delivered', 'rejected'])
  await shop.open()
  assert.deepEqual(shop.snapshot().products.map((p:{product_id:string}) => p.product_id), ['gold_crown', 'coin_pouch'])
  assert.equal(await shop.buy('gold_crown'), 'cancelled')
  assert.equal(await shop.buy('gold_crown'), 'delivered')
  assert.deepEqual(calls.slice(-2), ['buy gold_crown', 'settle'])
  assert.deepEqual(shop.snapshot().stored.owned, {gold_crown:1})
  assert.equal(await shop.buy('gold_crown'), 'owned')
  assert.equal(await shop.buy('coin_pouch'), 'delivered')
  assert.equal(await shop.buy('coin_pouch'), 'delivered')
  assert.deepEqual(shop.snapshot().stored.granted, {coin_ticket:2})
  assert.equal(await shop.buy('coin_pouch'), 'failed')
  assert.equal(await shop.buy('hidden'), 'unavailable')
  assert.equal(buys(), 5)
  assert.equal(shop.snapshot().status, 'ready')
})

test('top-ups use the resource gap, keep the catalog order and avoid an implicit upgrade', async () => {
  const packs = [{id:'large',amount:1200}, {id:'small',amount:100}, {id:'medium',amount:550}]
  for (const gap of [-1, 0, NaN, Infinity]) assert.equal(selectTopUp(gap,packs), undefined)
  assert.equal(selectTopUp(1,[]), undefined)
  assert.equal(selectTopUp(1,[{id:'broken',amount:0}]), undefined)
  for (const [gap,id] of [[25-20,'small'], [100,'small'], [101,'medium'], [220-20,'medium'],
    [550,'medium'], [551,'large'], [1201,'large']] as const) {
    assert.equal(selectTopUp(gap,packs).id,id)
  }
  assert.deepEqual(packs.map(p => p.id),['large','small','medium'])
  const {shop,buys} = shopWith(['delivered'])
  const pack = selectTopUp(25-20,[{id:'unlisted',amount:100}, {id:'coin_pouch',amount:500}])
  assert.equal(await shop.buy(pack.id), 'unavailable')
  assert.equal(buys(), 0)
})

test('a spend button can buy before the shop was ever opened, and a double tap opens one order', async () => {
  const {shop, buys} = shopWith(['closed', 'delivered'])
  const [first, second] = [shop.buy('coin_pouch'), shop.buy('coin_pouch')]
  assert.equal(await second, 'busy')
  assert.equal(await first, 'cancelled')
  assert.equal(await shop.buy('coin_pouch'), 'delivered')
  assert.equal(buys(), 2)
})

test('an unresolved purchase never opens a second order for the same product', async () => {
  const {shop, deliver, buys} = shopWith(['pending', 'delivered', 'needs_repair'])
  await shop.open()
  assert.equal(await shop.buy('coin_pouch'), 'pending')
  assert.equal(await shop.buy('coin_pouch'), 'pending')
  await shop.refresh()
  assert.equal(await shop.buy('coin_pouch'), 'pending')
  assert.equal(buys(), 1)
  // Other products stay on sale, and the first one opens up again once its unit arrives.
  assert.equal(await shop.buy('gold_crown'), 'delivered')
  deliver('coin_pouch')
  assert.equal(await shop.buy('coin_pouch'), 'delivered')
  assert.equal(buys(), 2)
  assert.equal(await shop.buy('coin_pouch'), 'support')
  assert.equal(await shop.buy('coin_pouch'), 'support')
  assert.equal(buys(), 3)
})

test('an unknown result unlocks by itself once the platform record shows nothing arrived', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const settled = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }
  const {shop, calls, deliver, buys, offline} = shopWith([new Error('lost'), new Error('lost'), new Error('lost'), 'closed'])
  await shop.open()
  assert.equal(await shop.buy('coin_pouch'), 'unknown')
  // The App may still be working on it, so an eager tap opens nothing.
  t.mock.timers.tick(9_000)
  await settled()
  assert.equal(await shop.buy('coin_pouch'), 'unknown')
  assert.equal(buys(), 1)
  // An unreadable record proves nothing: stay locked and look again later.
  offline(true)
  t.mock.timers.tick(1_000)
  await settled()
  assert.equal(shop.snapshot().waiting.coin_pouch.outcome, 'unknown')
  offline(false)
  t.mock.timers.tick(20_000)
  await settled()
  assert.deepEqual(shop.snapshot().waiting, {})
  assert.equal(shop.snapshot().status, 'ready')
  assert.equal(await shop.buy('coin_pouch'), 'unknown')
  assert.equal(buys(), 2)
  // A unit that did arrive is counted, not sold twice.
  deliver('coin_pouch')
  t.mock.timers.tick(10_000)
  await settled()
  assert.deepEqual(shop.snapshot().waiting, {})
  assert.deepEqual(shop.snapshot().stored.granted, {coin_ticket:1})
  // Pending and support cases still wait for the platform.
  assert.equal(await shop.buy('gold_crown'), 'unknown')
  shop.destroy()
  const before = calls.length
  t.mock.timers.tick(60_000)
  await settled()
  assert.equal(calls.length, before)
})

test('a refusal that arrives after the goods still counts as delivered, and problems are named without raw text', async () => {
  const seen:string[] = [], report = (code:string) => seen.push(code)
  const {shop, deliver} = shopWith([new DockClientError('UNKNOWN_ACTION', 'Original commerce document is no longer active'),
    new Error('SESSION_NOT_READY'), 'closed'])
  await shop.open()
  deliver('gold_crown')
  assert.equal(await shop.buy('gold_crown', report), 'delivered')
  assert.equal(await shop.buy('coin_pouch', report), 'unknown')
  await shop.open()
  assert.equal(await shop.buy('coin_pouch', report), 'cancelled')
  assert.deepEqual(seen, ['UNKNOWN_ACTION', 'SESSION_NOT_READY'])
  const lost = shopWith([new Error('Request to https://example.org/pay failed')])
  await lost.shop.open()
  await lost.shop.buy('coin_pouch', report)
  assert.equal(seen.at(-1), 'UNCODED')
  shop.destroy()
  lost.shop.destroy()
})

test('prices are summed the same way for the maker and for status, and a shop priced far below one top-up is pointed out', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-prices-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  mkdirSync(join(cwd, 'public'))
  const list = (...values:number[]) => ({products:[...values.map(price => ({enabled:true, price_platform_coins:price})), {enabled:false, price_platform_coins:9999}]})
  assert.equal(shopPrices(cwd), undefined)
  for (const catalog of [list(1, 30, 9, 4), list(160), list(40, 320, 79), list()]) {
    writeFileSync(join(cwd, 'public/commerce.json'), JSON.stringify(catalog))
    assert.deepEqual(shopPrices(cwd), prices(catalog))
  }
  assert.deepEqual(prices(list(1, 30, 9, 4)), {products:4, lowest:1, median:4, highest:30, total:44})
  assert.match(priceNote(list(1, 30, 9, 4)), /^标价 1 到 30 币，中位 4 币，4 件各买一次共 44 币。多数商品远低于充一次的 40 币/)
  assert.match(priceNote(list(19)), /请核对/)
  for (const good of [list(20), list(49, 79)]) assert.doesNotMatch(priceNote(good), /请核对/)
  assert.equal(priceNote(list(40, 320, 80)), '标价 40 到 320 币，中位 80 币，3 件各买一次共 440 币')
  assert.equal(priceNote(list()), '')
})

test('a verified refusal leaves the product available for another tap', async t => {
  const unsupported = Object.freeze(Object.assign(new Error('old app'), {code:'UNKNOWN_MODULE', submitted:false}))
  const timeout = Object.assign(new Error('auth'), {code:'TIMEOUT', submitted:false})
  const {shop, buys} = shopWith([unsupported, timeout, new DockClientError('COMMERCE_UNAVAILABLE', 'no bridge'),
    new DockClientError('COMMERCE_BINDING_REQUIRED', 'no binding'), 'closed'])
  t.after(() => shop.destroy())
  await shop.open()
  const seen:string[] = []
  for (const outcome of ['unavailable', 'failed', 'unavailable', 'unavailable', 'cancelled']) {
    assert.equal(await shop.buy('coin_pouch', (code:string) => seen.push(code)), outcome)
    assert.deepEqual(shop.snapshot().waiting, {})
  }
  assert.equal(buys(), 5)
  assert.deepEqual(seen, ['UNKNOWN_MODULE', 'TIMEOUT', 'COMMERCE_UNAVAILABLE', 'COMMERCE_BINDING_REQUIRED'])
})

test('a bridge error code alone or an existing operation cannot rule out an order', async t => {
  const operation = {operationId:'order', status:'pending'}
  for (const error of [
    Object.assign(new Error('after dispatch'), {code:'UNKNOWN_MODULE'}),
    Object.assign(new Error('after dispatch'), {code:'PURCHASE_NOT_SUBMITTED'}),
    Object.assign(new Error('after dispatch'), {code:'VERSION_MISMATCH', submitted:true}),
    Object.assign(new Error('after dispatch'), {code:'COMMERCE_UNAVAILABLE', submitted:'false'}),
    Object.assign(new Error('recovery'), {code:'UNKNOWN_MODULE', submitted:false, operation}),
    new DockClientError('PURCHASE_NOT_SUBMITTED', 'server reply', 403, operation),
    new DockClientError('COMMERCE_BINDING_REQUIRED', 'reload failed', 403),
  ]) {
    const {shop, buys} = shopWith([error, 'delivered'])
    t.after(() => shop.destroy())
    await shop.open()
    assert.equal(await shop.buy('coin_pouch'), 'unknown')
    await shop.refresh(false)
    assert.equal(await shop.buy('coin_pouch'), 'unknown')
    assert.equal(buys(), 1)
  }
})

test('an unknown result is not retried until the player refreshes, a refused one says so', async () => {
  const lost = new Error('Original commerce document is no longer active')
  const oldApp = Object.assign(new Error('old app'), {code:'VERSION_MISMATCH', submitted:false})
  const {shop, buys} = shopWith([lost, oldApp, new DockClientError('PURCHASE_NOT_SUBMITTED', 'dialog failed')])
  await shop.open()
  assert.equal(await shop.buy('gold_crown'), 'unknown')
  await shop.refresh(false)
  assert.equal(await shop.buy('gold_crown'), 'unknown')
  assert.equal(buys(), 1)
  await shop.open()
  assert.equal(await shop.buy('gold_crown'), 'unavailable')
  assert.equal(await shop.buy('gold_crown'), 'failed')
  assert.equal(buys(), 3)
  const [slow, second] = [shop.buy('coin_pouch'), shop.buy('coin_pouch')]
  assert.equal(await second, 'busy')
  await slow
  shop.destroy()
})

test('every outcome has text in every language and none promises that nothing was charged', () => {
  for (const outcome of ['delivered', 'owned', 'cancelled', 'failed', 'refunded', 'pending', 'support', 'unavailable', 'unknown', 'busy']) {
    const texts = Object.values<Record<string, string>>(baseTexts).map(texts => texts['buy.' + outcome])
    assert.equal(texts.filter(Boolean).length, 15, outcome)
    assert.doesNotMatch(baseTexts['zh-CN']['buy.' + outcome], /扣费/, outcome)
    assert.doesNotMatch(baseTexts['en-US']['buy.' + outcome], /charged/, outcome)
    assert.equal(outcomeText(outcome), baseTexts['en-US']['buy.' + outcome])
  }
})

function installed(t:TestContext) {
  const work = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-commerce-'))
  t.after(() => rmSync(work, {recursive:true, force:true}))
  installBase(work)
  return join(work, 'loopit')
}

test('the catalog check names each problem the platform would reject', () => {
  const good = {schema_version:2, assets:declaration.assets, products}
  assert.deepEqual(catalogProblems(good), [])
  assert.deepEqual(catalogProblems({...good, products:[]}), [])
  const [p] = products
  const cases:[object, RegExp][] = [
    [{...good, schema_version:1}, /schema_version 2/],
    [{...good, extra:1}, /不认识的字段 extra/],
    [{...good, products:[p, p]}, /编号无效或重复/],
    [{...good, products:[{...p, price_platform_coins:0}]}, /price_platform_coins/],
    [{...good, products:[{...p, product_version:1.5}]}, /product_version/],
    [{...good, products:[{...p, icon_uri:undefined}]}, /icon_uri/],
    [{...good, products:[{...p, icon_uri:'public/assets/../secret.png'}]}, /icon_uri/],
    [{...good, products:[{...p, icon_uri:'https://example.org/a.png'}]}, /icon_uri/],
    [{...good, products:[{...p, reward:{...p.reward, params:{asset_id:'other', amount:1}}}]}, /reward/],
    [{...good, products:Array.from({length:51}, (_, i) => ({...p, product_id:'p' + i}))}, /超过 50/],
  ]
  for (const [catalog, expected] of cases) assert.match(catalogProblems(catalog).join('\n'), expected)
  assert.deepEqual(catalogProblems({...good, products:[{...p, enabled:false, icon_uri:undefined}]}), [])
})

test('the starter follows the documented steps, and the build check names what is not connected', t => {
  const cwd = installed(t)
  assert.deepEqual(check(cwd), [])
  writeProbe(cwd)
  enableCommerce(cwd)
  assertPinned(cwd)
  assert.deepEqual(check(cwd), [])
  const breaks:[string, string, string, RegExp][] = [
    ['server/rules.ts', 'withCommerce(gameplay', '/* withCommerce( */ (gameplay', /withCommerce/],
    ['server/rules.ts', '= claim(', '= take(', /claim/],
    ['src/view.ts', 'purchasesOf(state', 'mine(state', /purchasesOf/],
    ['src/view.ts', '../server/shared/purchases', './commerce', /单独加载/],
    ['backend/src/extend.ts', '= createCommerce(', '= make(', /createCommerce/],
    ['backend/src/extend.ts', "consume: ['coin_ticket']", 'consume: spent', /直接写成数组/],
    ['public/commerce.json', 'shop@r1.png', 'none.png', /图片不存在/],
    ['public/commerce.json', '"amount": 1\n        }\n      }\n    }\n  ]', '"amount": 500\n        }\n      }\n    }\n  ]', /份数过多/],
  ]
  for (const [file, from, to, expected] of breaks) {
    const path = join(cwd, file), text = readFileSync(path, 'utf8')
    assert.ok(text.includes(from), file + ' ' + from)
    writeFileSync(path, text.replaceAll(from, to))
    assert.match(check(cwd).join('\n'), expected)
    writeFileSync(path, text)
  }
  assert.match(check(cwd, new Set()).join('\n'), /成品里没有 src\/commerce\.ts/)
  rmSync(join(cwd, 'public/commerce.json'))
  assert.match(check(cwd).join('\n'), /缺少 public\/commerce\.json/)
})

// 在途作品的副本来自旧底座：没有内购文件，后端入口也是旧的。
test('a copy made before the shop existed is brought up to date without enabling anything', t => {
  const cwd = installed(t), added = ['src/dock/index.ts', 'src/dock/bootstrap.ts', 'src/commerce.ts', 'server/commerce.ts',
    'server/shared/purchases.ts', 'server/localDock.mjs', 'backend/src/commerce.ts', 'scripts/commerce.mjs']
  writeProbe(cwd)
  const handler = join(cwd, 'backend/src/handler.ts')
  writeFileSync(handler, readFileSync(handler, 'utf8').replace("import { extend } from './extend.ts';\n", '').replace(/  \/\/ The game's own routes[\s\S]*?\n  }\n/, ''))
  assert.doesNotMatch(readFileSync(handler, 'utf8'), /extend/)
  for (const file of [...added, 'backend/src/extend.ts', 'scripts/commerce-starter']) rmSync(join(cwd, file), {recursive:true})
  // 整套与签收快照一致的旧作仍可改版，不要求补文件。
  const signed = cwd + '-signed'
  cpSync(cwd, signed, {recursive:true})
  assertPinned(cwd, signed)
  assert.throws(() => assertPinned(cwd), /1214 底座缺少或改动了/)
  const game = readFileSync(join(cwd, 'src/Game.tsx'), 'utf8')
  assert.deepEqual(restorePinned(cwd).sort(), [...added, 'backend/src/handler.ts', 'backend/src/extend.ts'].sort())
  assert.equal(readFileSync(join(cwd, 'src/Game.tsx'), 'utf8'), game)
  assert.ok(!existsSync(join(cwd, 'public/commerce.json')))
  assert.deepEqual(check(cwd), [])
  for (const file of added) assert.ok(pinnedFiles.includes(file), file)
  // 本作自己的后端接口不会被放回默认版，缺了会在验收前指出。
  writeFileSync(join(cwd, 'backend/src/extend.ts'), 'export const extend = undefined // mine')
  assert.deepEqual(restorePinned(cwd), [])
  assert.match(readFileSync(join(cwd, 'backend/src/extend.ts'), 'utf8'), /mine/)
  rmSync(join(cwd, 'backend/src/extend.ts'))
  assert.throws(() => assertPinned(cwd), /缺少 backend\/src\/extend\.ts/)
})
