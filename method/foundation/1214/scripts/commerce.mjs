// 内购的起步与检查。没有 public/commerce.json 的作品不会用到。
//   node scripts/commerce.mjs init    铺好商品表、后端入口和商店起步样式，已有文件不覆盖
//   node scripts/commerce.mjs check   核对商品表和接线，pnpm build 会自动运行
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const starter = join(here, 'commerce-starter')
const id = /^[a-z][a-z0-9_]{0,63}$/
const whole = (value, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= 1 && value <= max

/** 平台登记商品时执行同样的规则，不合格会整份拒绝上架。这里提前在本机指出是哪一项。 */
export function catalogProblems(catalog, bytes = 0) {
  const problems = [], unknown = (where, value, allowed) => {
    for (const key of Object.keys(value ?? {})) if (!allowed.includes(key)) problems.push(where + ' 有平台不认识的字段 ' + key)
  }
  if (bytes > 512 * 1024) problems.push('文件超过 512 KiB')
  if (!catalog || typeof catalog !== 'object' || catalog.schema_version !== 2 || !Array.isArray(catalog.assets) || !Array.isArray(catalog.products))
    return [...problems, '需要 schema_version 2，以及 assets 和 products 两个数组']
  unknown('顶层', catalog, ['schema_version', 'assets', 'products', 'item_offers'])
  if (catalog.products.length > 50) problems.push('商品超过 50 个')
  const assets = new Set(), products = new Set()
  for (const asset of catalog.assets) {
    unknown('资产 ' + asset?.asset_id, asset, ['asset_id', 'type', 'name'])
    if (!id.test(asset?.asset_id ?? '') || assets.has(asset.asset_id)) problems.push('资产编号无效或重复：' + asset?.asset_id)
    else if (asset.type !== 'balance' || typeof asset.name !== 'string' || !asset.name.trim()) problems.push('资产 ' + asset.asset_id + ' 需要 type balance 和 name')
    assets.add(asset?.asset_id)
  }
  for (const product of catalog.products) {
    const name = '商品 ' + product?.product_id, reward = product?.reward
    unknown(name, product, ['product_id', 'product_version', 'title', 'description', 'icon_uri', 'price_platform_coins', 'enabled', 'reward'])
    if (!id.test(product?.product_id ?? '') || products.has(product.product_id)) problems.push('商品编号无效或重复：' + product?.product_id)
    products.add(product?.product_id)
    if (!whole(product?.product_version, 2147483647)) problems.push(name + ' 的 product_version 须为正整数')
    if (!whole(product?.price_platform_coins)) problems.push(name + ' 的 price_platform_coins 须为正整数')
    if (typeof product?.title !== 'string' || !product.title.trim() || [...product.title.trim()].length > 160) problems.push(name + ' 需要 160 字以内的 title')
    if (product?.description !== undefined && typeof product.description !== 'string') problems.push(name + ' 的 description 须为文字')
    if (typeof product?.enabled !== 'boolean') problems.push(name + ' 需要 enabled')
    if (reward?.effect_key !== 'add_coins' || reward.effect_version !== 1 || !whole(reward.params?.amount) || !assets.has(reward.params?.asset_id))
      problems.push(name + ' 的 reward 须为 add_coins 1，发放已声明的资产')
    if (product?.icon_uri === undefined ? product?.enabled : !/^public\/assets\/[A-Za-z0-9_@./-]+$/.test(product.icon_uri) || /(^|\/)\.{0,2}(\/|$)/.test(product.icon_uri))
      problems.push(name + ' 上架需要 icon_uri，写成 public/assets/ 下的图片路径')
  }
  return problems
}

/** 已上架商品的标价。整店合计是每件各买一次。没有上架的商品时没有结果。 */
export function prices(catalog) {
  const list = (catalog?.products ?? []).filter(p => p.enabled).map(p => p.price_platform_coins).sort((a, b) => a - b)
  if (!list.length) return
  return { products: list.length, lowest: list[0], median: list[Math.floor((list.length - 1) / 2)], highest: list.at(-1),
    total: list.reduce((sum, price) => sum + price, 0) }
}
/** 充一次常见是 80 币。中位价远低于它时，多半把一个人的总消耗当成了全部商品的总价。只提醒，不拦。 */
export function priceNote(catalog) {
  const p = prices(catalog)
  if (!p) return ''
  return '标价 ' + p.lowest + ' 到 ' + p.highest + ' 币，中位 ' + p.median + ' 币，' + p.products + ' 件各买一次共 ' + p.total + ' 币' +
    (p.median < 40 ? '。多数商品远低于充一次的 80 币，请核对定价，见 guides/commerce.md' : '')
}

/** extend.ts 里声明的消耗类资产。 */
export const consumed = extend => extend.match(/consume:\s*\[([^\]]*)\]/)?.[1].match(/[a-z][a-z0-9_]*/g) ?? []

/** root 为作品目录。built 为成品实际包含的模块，构建后才有。返回问题列表。 */
export function check(root, built) {
  const read = file => existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : ''
  // 只看真正的代码，注释掉的接线不算。
  const code = file => read(file).replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '$1')
  // 接线可以写在本作的任何文件里，底座自己的实现不算。
  const own = (dir, skip) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir), { recursive: true }) : [])
    .filter(file => /\.tsx?$/.test(file) && !/\.test\.ts$|(^|[\\/])node_modules[\\/]/.test(file) && !skip.test(file.replaceAll('\\', '/')))
    .map(file => code(join(dir, file))).join('\n')
  const extend = code('backend/src/extend.ts'), source = read('public/commerce.json')
  if (!source) return /createCommerce\s*\(/.test(extend) ? ['backend/src/extend.ts 已接内购，但缺少 public/commerce.json'] : []
  let catalog
  try { catalog = JSON.parse(source) } catch { return ['public/commerce.json 不是有效的 JSON'] }
  const problems = catalogProblems(catalog, Buffer.byteLength(source))
  for (const { product_id, enabled, icon_uri } of catalog.products ?? [])
    if (enabled && icon_uri && !existsSync(join(root, icon_uri))) problems.push('商品 ' + product_id + ' 的图片不存在：' + icon_uri)
  if (!/createCommerce\s*\(/.test(extend)) problems.push('backend/src/extend.ts 没有调用 createCommerce，购买后不会核销')
  else if (!/consume:\s*\[/.test(extend)) problems.push('backend/src/extend.ts 的 consume 要直接写成数组，自测按它识别消耗品')
  const room = own('server', /^(room\/|commerce\.ts$|cloudSave\.ts$|shared\/purchases\.ts$)/), page = own('src', /^(room\/|dock\/|commerce\.ts$)/)
  if (!/withCommerce\s*[(<]/.test(room)) problems.push('server/rules.ts 没有用 withCommerce，权益进不了房间')
  if (!/purchasesOf\s*\(/.test(page)) problems.push('src/view.ts 没有返回 purchasesOf，商店不知道权益是否生效')
  if (/from\s*['"]\.\/commerce['"]/.test(code('src/view.ts'))) problems.push('src/view.ts 要从 ../server/shared/purchases 引用 purchasesOf，官方房间检查会单独加载这个文件')
  const consume = consumed(extend)
  for (const product of catalog.products ?? []) if (consume.includes(product.reward?.params?.asset_id) && product.reward.params.amount > 20)
    problems.push('消耗类商品 ' + product.product_id + ' 每次发放的份数过多。资产按份核销，数量写在作品规则里，如 1 份等于 500 金币')
  if (consume.length && !/\bclaim\s*\(/.test(room)) problems.push('消耗类商品要在房间里用 claim 记进存档，否则重进会重复发放')
  if (built) {
    if (!built.has('src/commerce.ts')) problems.push('成品里没有 src/commerce.ts，Game.tsx 需要调用 useCommerce')
    if (read('dist/commerce.json') !== source) problems.push('dist/commerce.json 与 public/commerce.json 不一致，请重新构建')
  }
  return problems
}

function init(root) {
  const stub = /export const extend: Extension \| undefined = undefined;/
  for (const [from, to] of [['commerce.json', 'public/commerce.json'], ['extend.ts', 'backend/src/extend.ts'], ['Shop.tsx', 'src/Shop.tsx']]) {
    const dest = join(root, to)
    if (existsSync(dest) && !(from === 'extend.ts' && stub.test(readFileSync(dest, 'utf8')))) { console.log('保留 ' + to); continue }
    copyFileSync(join(starter, from), dest)
    console.log('写入 ' + to)
  }
  // 起步商品的名称和说明进本作的文案表，和其他文案一起翻译。
  const copy = join(root, 'src/copy/en.json')
  if (existsSync(copy)) {
    const texts = JSON.parse(readFileSync(copy, 'utf8')), before = Object.keys(texts).length
    for (const { product_id: id, title, description } of JSON.parse(readFileSync(join(starter, 'commerce.json'), 'utf8')).products) {
      texts['item.' + id + '.title'] ??= title
      if (description) texts['item.' + id + '.about'] ??= description
    }
    if (Object.keys(texts).length > before) { writeFileSync(copy, JSON.stringify(texts, null, 2) + '\n'); console.log('写入 src/copy/en.json') }
  }
  console.log('按 guides/commerce.md 接入商店和发货。卖局内资源时，把余额不足的花费按钮也接到 commerce.buy，用 pnpm -s qa shop 试玩。')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, dir = '.'] = process.argv.slice(2), root = resolve(dir)
  if (command === 'init') init(root)
  else if (command === 'check') {
    const problems = check(root)
    for (const problem of problems) console.error(problem)
    const sells = existsSync(join(root, 'public/commerce.json'))
    console.log(problems.length ? '内购检查未通过' : sells ? '内购检查通过' : '本作没有开启内购')
    if (sells && !problems.length) console.log(priceNote(JSON.parse(readFileSync(join(root, 'public/commerce.json'), 'utf8'))))
    if (problems.length) process.exitCode = 1
  } else { console.error('用法：node scripts/commerce.mjs init | check'); process.exitCode = 1 }
}
