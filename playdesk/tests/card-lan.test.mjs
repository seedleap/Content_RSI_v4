import test from 'node:test'
import { chromium } from 'playwright-core'
import { claudeModels } from '../claude.mjs'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const lan = 'http://192.168.8.23:4317',
  local = 'http://127.0.0.1:4317'
const ports = {
  '0042': 8042,
  '0043': 4343,
  '0044': 4400,
  '0047': 8047,
  '0048': 8048,
  '0049': 8049,
  '0052': 8052,
  '0053': 5300,
  '0054': 8054,
  '0055': 5055,
  '0056': 8056,
  '0057': 5757,
  '0058': 5858,
  '0059': 8059,
  '0071': 8071,
  '0072': 7272,
  '0073': 8073,
  '0074': 8074,
  '0082': 8082,
  '0084': 8084,
  '0086': 8686,
}
const games = Object.keys(ports)
  .concat(['0080', '0087'])
  .sort()
  .reverse()
  .map((id) => ({
    id,
    model: 'claude-opus-5-6',
    effort: 'xhigh',
    provider: 'claude',
    status: id === '0086' ? 'error' : 'ready',
    ready: true,
    version: 1,
    created: Date.now(),
    text: ports[id] ? '多人联机游戏' : '单人游戏',
    tags: [],
    autoTags: [],
    canFork: true,
  }))
const appFiles = Object.fromEntries(
  ['index.html', 'app.js', 'style.css', 'mark.svg'].map((k) => ['/' + k, readFileSync('public/' + k)]),
)
test('卡片按局域网地址展示、复制和打开已登记联机网址，窄屏不溢出', async () => {
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--no-proxy-server', '--mute-audio'],
  })
  const errors = []
  try {
    for (const [origin, width, mode, show] of [
      [lan, 1360, 'grid', true],
      [lan, 375, 'grid', true],
      [lan, 320, 'list', true],
      [local, 1120, 'list', true],
      [local, 990, 'grid', false],
    ]) {
      const ctx = await browser.newContext({ viewport: { width, height: 850 } })
      await ctx.route('**/*', async (route) => {
        const req = route.request(),
          u = new URL(req.url()),
          path = u.pathname === '/' ? '/index.html' : u.pathname
        if (u.origin !== origin) {
          if (u.origin === 'http://192.168.8.23:5055')
            return route.fulfill({ body: '<html>test</html>', contentType: 'text/html' })
          return route.abort()
        }
        if (appFiles[path])
          return route.fulfill({
            body: appFiles[path],
            contentType: {
              '/index.html': 'text/html; charset=utf-8',
              '/app.js': 'text/javascript; charset=utf-8',
              '/style.css': 'text/css',
              '/mark.svg': 'image/svg+xml',
            }[path],
          })
        if (path === '/api/state')
          return route.fulfill({
            json: {
              models: claudeModels,
              status: { claude: true, codex: false },
              local: origin === local,
              homeMetaAPI: true,
              reviewAPI: false,
              lanUrl: show ? lan : null,
              projects: games,
            },
          })
        if (path === '/api/home-meta')
          return route.fulfill({
            json: {
              items: Object.fromEntries(
                games.map((p) => [
                  p.id,
                  {
                    title: p.id === '0055' ? '芝士火山' : '测试游戏 ' + p.id,
                    mode: ports[p.id] ? 'multiplayer' : 'singleplayer',
                    favorites: [],
                  },
                ]),
              ),
            },
          })
        if (path === '/api/events')
          return route.fulfill({ body: 'data: []\n\n', contentType: 'text/event-stream' })
        return route.fulfill({ status: 404, body: '' })
      })
      const page = await ctx.newPage()
      page.setDefaultTimeout(4500)
      page.on('pageerror', (e) => errors.push(e.message))
      await page.addInitScript((mode) => {
        localStorage.setItem('playdesk.viewMode', mode)
        if (isSecureContext)
          Object.defineProperty(navigator, 'clipboard', {
            value: {
              writeText: async (v) => {
                window.copyTest = v
              },
            },
          })
        else
          document.execCommand = (cmd) => {
            if (cmd === 'copy') {
              window.copyTest = String(window.getSelection())
              return true
            }
            return false
          }
      }, mode)
      await page.goto(origin)
      await page.locator('.card').first().waitFor()
      const links = await page.locator('.cardLan').evaluateAll((xs) =>
        xs.map((el) => {
          const a = el.querySelector('a'),
            r = el.getBoundingClientRect(),
            c = el.closest('article')
          return {
            id: c.dataset.id,
            text: a.textContent,
            href: a.href,
            width: r.width,
            right: el.querySelector('button').getBoundingClientRect().right - r.right,
            target: a.target,
            overflow: el.scrollWidth - el.clientWidth,
          }
        }),
      )
      assert.equal(links.length, show ? 21 : 0)
      for (const link of links) {
        const addr = 'http://192.168.8.23:' + ports[link.id]
        assert.equal(link.text, addr)
        assert.equal(link.href, addr + '/')
        assert.equal(link.target, '_blank')
        assert(link.right < 1 && link.overflow <= 1, JSON.stringify(link))
      }
      if (show) {
        const card = page.locator('article[data-id="0055"]')
        await card.locator('[data-act=copyLan]').click()
        assert.equal(await page.evaluate(() => window.copyTest), 'http://192.168.8.23:5055')
        const [pop] = await Promise.all([page.waitForEvent('popup'), card.locator('.cardLan a').click()])
        await pop.waitForLoadState()
        assert.equal(pop.url(), 'http://192.168.8.23:5055/')
        assert.equal(await page.locator('#player[open]').count(), 0)
      }
      await ctx.close()
    }
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
})
