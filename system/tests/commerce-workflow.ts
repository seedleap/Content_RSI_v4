// 开启内购的样例从安装、构建到浏览器购买走一遍。收银台、扣币和到账由底座的本机模拟平台代替，不产生真实订单。
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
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
  writeFileSync(join(cwd, 'qa/game.mjs'), `export default {
  ledger: page => page.locator('[data-probe-coins]').innerText(),
  screens: [{ name: 'shop', open: async (page, kit) => {
    await kit.tap(page, '[data-lp-shop]')
    await kit.until(async () => await page.locator('[data-lp-buy]').count() === 2, '商店没有打开')
  }, close: (page, kit) => kit.tap(page, '[data-lp-shop-close]') }],
}
`)
  execFileSync('pnpm', ['install', '--prefer-offline', '--frozen-lockfile'], {cwd, env})
  execFileSync('pnpm', ['build'], {cwd, env, stdio:['ignore', 'ignore', 'inherit']})
  const script = readFileSync(join(cwd, 'dist/index.html'), 'utf8')
  assert.equal(readFileSync(join(cwd, 'dist/commerce.json'), 'utf8'), readFileSync(join(cwd, 'public/commerce.json'), 'utf8'))
  assert.ok(existsSync(join(cwd, 'dist/assets/image/shop@r1.png')), '商品图没有进成品')
  assert.ok(existsSync(join(cwd, 'dist/server/commerce.js')))
  // 模拟平台只活在开发服里。
  assert.doesNotMatch(script, /local_dock|loopit\.local\.uid/)
  assert.ok(!existsSync(join(cwd, 'dist/dock-binding.json')))
  const reports = await Promise.all(['shop', 'core', 'room', 'layout'].map(name =>
    start(process.execPath, ['qa/run.mjs', name], {cwd, env, timeout:110000}).then(r => r.stdout, e => assert.fail(e.stdout + e.stderr))))
  for (const report of reports) console.log(report.split('\n')[0])
  console.log('内购样例通过：构建和接线检查，本机模拟平台上取消、购买、房间生效、同房隔离、消耗品入档和重进')
} finally { rmSync(work, {recursive:true, force:true}) }
