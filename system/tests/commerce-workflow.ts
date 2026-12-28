// 开启内购的样例从安装、构建到浏览器购买走一遍。收银台、扣币和到账由底座的本机模拟平台代替，不产生真实订单。
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { verifyShop } from '../workshop/check.ts'
import { installBase } from '../workshop/foundation.ts'
import { cleanEnv } from '../workshop/runtime.ts'
import { enableCommerce } from './commerce.ts'
import { writeProbe } from './probe.ts'

const work = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-shop-')))
const cwd = join(work, 'loopit')
const env = {...cleanEnv(), CI:'true', LP_QA_BROWSER:process.env.CONTENT_RSI_V4_BROWSER || 'chrome', LP_QA_LANGUAGES:'en-US,zh-CN'}
const start = promisify(execFile)
try {
  installBase(work)
  writeProbe(cwd)
  enableCommerce(cwd)
  // 花费按钮在商店外。PROBE_SHORT 把它改成线上出过的两种坏法：余额不够时禁用，或点了没有付款。
  writeFileSync(join(cwd, 'qa/game.mjs'), `export default {
  short: [page => page.evaluate(broken => {
    const spend = document.querySelector('[data-lp-short]')
    if (broken === 'disabled') spend.disabled = true
    if (broken === 'silent') spend.replaceWith(spend.cloneNode(true))
  }, process.env.PROBE_SHORT)],
  ledger: page => page.locator('[data-probe-coins]').innerText(),
  screens: [{ name: 'shop', open: async (page, kit) => {
    await kit.tap(page, '[data-lp-shop]')
    await kit.until(async () => await page.locator('[data-lp-buy]').count() === 2, '商店没有打开')
  }, close: (page, kit) => kit.tap(page, '[data-lp-shop-close]') }],
}
`)
  execFileSync('pnpm', ['install', '--prefer-offline', '--frozen-lockfile'], {cwd, env})
  // guides/bridge.md 点名的能力都要是锁定版 Runtime 真有的。这个文件只参加类型检查，没有被引用。
  const table = readFileSync(join(cwd, 'guides/bridge.md'), 'utf8').split('\n').filter(line => line.startsWith('| '))
  const names = [...new Set(table.flatMap(line => line.split('|')[2].match(/\b(?:use[A-Z]\w+|copyText|getCurrentProjectShareUrl)\b/g) ?? []))]
  assert.equal(names.length, 10, names.join(' '))
  writeFileSync(join(cwd, 'src/abilities.ts'), `import { ${names.join(', ')} } from '@seedleap/loopit-runtime'\nexport { shareGame } from './bridge'\nexport const abilities = [${names.join(', ')}]\n`)
  execFileSync('pnpm', ['build'], {cwd, env, stdio:['ignore', 'ignore', 'inherit']})
  const script = readFileSync(join(cwd, 'dist/index.html'), 'utf8')
  assert.equal(readFileSync(join(cwd, 'dist/commerce.json'), 'utf8'), readFileSync(join(cwd, 'public/commerce.json'), 'utf8'))
  assert.ok(existsSync(join(cwd, 'dist/assets/image/shop@r1.png')), '商品图没有进成品')
  assert.ok(existsSync(join(cwd, 'dist/server/commerce.js')))
  // 没有引用的 App 能力不进成品。底座只有分享页的邀请按钮用到分享和复制。
  const graph = JSON.parse(readFileSync(join(cwd, 'dist/.vite/loopit-modules.json'), 'utf8'))
  assert.ok(!graph.modules.some((m:{path:string}) => m.path === 'src/abilities.ts'))
  assert.deepEqual(graph.runtime_imports.filter((name:string) => [...names, 'openGameSharePanel'].includes(name)).sort(),
    ['copyText', 'getCurrentProjectShareUrl', 'openGameSharePanel'])
  // 模拟平台只活在开发服里。
  assert.doesNotMatch(script, /local_dock|loopit\.local\.uid/)
  assert.ok(!existsSync(join(cwd, 'dist/dock-binding.json')))
  const reports = await Promise.all(['core', 'room', 'layout'].map(name =>
    start(process.execPath, ['qa/run.mjs', name], {cwd, env, timeout:110000}).then(r => r.stdout, e => assert.fail(e.stdout + e.stderr))))
  for (const report of reports) console.log(report.split('\n')[0])
  // 两种坏法共用 shop 的日志文件，与签收依次跑。
  for (const [broken, expected] of [['disabled', /花费按钮被禁用，买不到 coin_pouch/], ['silent', /没有弹出 coin_pouch 的收银台/]] as const)
    await assert.rejects(start(process.execPath, ['qa/run.mjs', 'shop'], {cwd, env:{...env, PROBE_SHORT:broken}, timeout:110000}),
      (e:{stdout:string}) => expected.test(e.stdout))
  // 失败的日志写明当时的事件和每帧用时，返修只看现场就能分清是限流、断线还是画面太慢。
  assert.match(readFileSync(join(cwd, '.screenshots/qa/shop.log'), 'utf8'), /手机 1 每帧 (\d+|超过 250) 毫秒，最近的事件：.*[\d.]+ 秒 room_joined room/)
  // 签收用工坊自己的套件，作品副本里的旧套件或改松的套件都不算数。消耗品排在最前时，也不能被当成永久商品。
  writeFileSync(join(cwd, 'qa/suites/shop.mjs'), "export default async () => { throw new Error('用了副本里的套件') }\n")
  const catalog = join(cwd, 'public/commerce.json'), listed = JSON.parse(readFileSync(catalog, 'utf8'))
  writeFileSync(catalog, JSON.stringify({...listed, products:listed.products.toReversed()}))
  let report = ''
  await verifyShop(cwd, new AbortController().signal, line => { report = line; console.log(line) })
  assert.match(report, /^shop 通过（\d+ 秒） 标价 49 到 79 币，中位 49 币，2 件各买一次共 128 币$/, '永久商品和消耗品都应核对到')
  assert.doesNotMatch(report, /没有核对/)
  console.log('内购样例通过：构建和接线检查，本机模拟平台上缺币直接购买、取消、购买、房间生效、同房隔离、消耗品入档和重进，以及工坊用自己的套件签收')
} finally { rmSync(work, {recursive:true, force:true}) }
