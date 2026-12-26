// 分享页自测靠浏览器把触控送进 iframe 里的游戏。启动参数一变，屏幕下方可能整片点不动，好作品会被判成做不了首个核心操作。
// 这里用自测套件真实的启动参数和分享页替身，内嵌一张空白页，从上到下逐处点按。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { repo } from '../workshop/files.ts'

const load = (file:string) => import(pathToFileURL(join(repo, 'method/foundation/1214/qa', file)).href)
const binary = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(existsSync) ?? ''
const skip = (!existsSync(binary) || process.platform === 'win32') && '需要本机 Chrome'

test('the QA browser keeps every Playwright default except RenderDocument', async () => {
  const {browserOptions} = await load('kit.mjs')
  const {ignoreDefaultArgs, args} = browserOptions()
  const find = createRequire(createRequire(import.meta.url).resolve('playwright'))
  const core = dirname(find.resolve('playwright-core/package.json'))
  const switches:string[] = find(join(core, 'lib/server/chromium/chromiumSwitches.js')).chromiumSwitches()
  const features = (list:string[]) => {
    const found = list.filter(arg => arg.startsWith('--disable-features='))
    assert.equal(found.length, 1)
    return found[0].split('=')[1].split(',')
  }
  assert.deepEqual(ignoreDefaultArgs, switches.filter(arg => arg.startsWith('--disable-features=')))
  assert.deepEqual(features(args), features(switches).filter(name => name !== 'RenderDocument'))
  assert.equal(features(args).length, features(switches).length - 1)
})

test('touches reach a game embedded in the share page all the way down the screen', {skip, timeout:60000}, async t => {
  const {acceptance, browserOptions} = await load('kit.mjs'), {bar, shareOrigin, sharePage, shareUrl} = await load('share-host.mjs')
  const game = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html')
    response.end(`<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0;height:100vh"><script>
      window.touched = []; addEventListener('touchstart', e => touched.push(Math.round(e.touches[0].clientY)))</script>`)
  }).listen(0, '127.0.0.1')
  t.after(() => game.close())
  await new Promise(resolve => game.once('listening', resolve))
  const browser = await chromium.launch({channel:'chrome', ...browserOptions()})
  t.after(() => browser.close())
  const [width, height] = acceptance
  const context = await browser.newContext({viewport:{width, height:height + bar}, isMobile:true, hasTouch:true})
  await context.grantPermissions(['local-network-access'], {origin:shareOrigin})
  await context.route(url => url.origin === shareOrigin, route => route.fulfill({contentType:'text/html',
    body:sharePage({game:'http://127.0.0.1:' + (game.address() as AddressInfo).port + '/', uid:'2000000000'})}))
  const page = await context.newPage()
  await page.goto(shareUrl)
  const frame = page.frameLocator('iframe[name=game]')
  await frame.locator('body').waitFor()
  const rows = Array.from({length:12}, (_, i) => Math.round(10 + i * (height - 20) / 11))
  for (const y of rows) await page.touchscreen.tap(width / 2, bar + y)
  await page.waitForTimeout(300)
  assert.deepEqual(await frame.locator('body').evaluate(() => (window as unknown as {touched:number[]}).touched), rows)
})
