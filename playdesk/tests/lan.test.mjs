import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { start } from '../server.mjs'
import { claudeModels } from '../claude.mjs'
import { lanInterface, sameLan } from '../network.mjs'

test('仅接受同一私有子网的 IPv4 地址，按实际掩码判断', () => {
  const network = { address: '192.168.8.23', netmask: '255.255.254.0' }
  assert.equal(sameLan('192.168.9.7', network), true)
  for (const address of ['192.168.10.7', '10.1.1.99', '8.8.8.8', '::1', '127.0.0.1'])
    assert.equal(sameLan(address, network), false)
})

test('两个独立浏览器共用本机和局域网入口，粘贴视频制作、试玩、追加对话和素材', async (t) => {
  const lan = lanInterface()
  if (!lan) return t.skip('没有局域网接口')
  const root = mkdtempSync(join(tmpdir(), 'shared-playdesk-'))
  const jobs = [],
    errors = []
  const app = await start({
    root: root + '/fixtures',
    data: root + '/data',
    lan,
    models: claudeModels,
    status: { codex: true, claude: true },
    capture: async () => null,
    run: async (j) => {
      jobs.push(j)
      j.saveSession({ threadId: 'test-' + j.id })
      writeFileSync(
        join(j.cwd, 'index.html'),
        '<html><body><b>TEST-' + j.id + '</b><button onclick="this.textContent=42">press</button></body></html>',
      )
      return '模拟交付 ' + jobs.length
    },
  })
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server'] })
  t.after(async () => {
    await b.close()
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })
  const local = await b.newPage(),
    remote = await b.newPage()
  for (const page of [local, remote]) {
    page.setDefaultTimeout(7000)
    page.on('pageerror', (e) => errors.push(e.message))
  }
  await Promise.all([local.goto(app.origin), remote.goto(app.lanUrl)])
  await Promise.all([local.waitForSelector('.task'), remote.waitForSelector('.task')])
  assert.equal(await local.isVisible('#root'), true)
  assert.equal(await remote.isVisible('#root'), false)
  assert.equal(await remote.evaluate(() => isSecureContext), false)
  for (const page of [local, remote]) {
    assert.equal(await page.locator('.task [aria-label="模型"]').inputValue(), 'claude-opus-5-6')
    assert.equal(await page.locator('.task [aria-label="推理强度"]').inputValue(), 'xhigh')
  }
  await local.fill('.task textarea', '独立草稿')
  await remote.fill('.task textarea', '远端输入')
  const paste = async (loc, files) =>
    loc.evaluate((el, files) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', '不应混入提示词的剪贴板文字')
      for (const [name, type, body] of files) clipboardData.items.add(new File([body], name, { type }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true, bubbles: true }))
    }, files)
  await paste(remote.locator('.task textarea'), [
    ['样本.mp4', 'video/mp4', 'FAKE_VIDEO_1'],
    ['clip', 'video/quicktime', 'FAKE_VIDEO_2'],
  ])
  assert.equal(await remote.locator('.task').count(), 2)
  assert.equal(await remote.locator('.attachment').count(), 2)
  assert.equal(await remote.locator('.task textarea').first().inputValue(), '远端输入')
  assert.match(await remote.locator('.attachment').last().innerText(), /clip.mov/)
  await remote.locator('.task textarea').last().fill('第二个想法')
  await remote.click('#submit')
  await Promise.all([remote.waitForSelector('.card .ready'), local.waitForSelector('.card .ready')])
  const device = lan.address.split('.').slice(-2).join('.')
  for (const page of [local, remote]) {
    assert.deepEqual(await page.locator('.cover .device').allTextContents(), [device, device])
  }
  assert.equal(await local.locator('.task textarea').inputValue(), '独立草稿')
  assert.equal(jobs.length, 2)
  assert.deepEqual(
    jobs.map((j) => j.prompt),
    ['远端输入', '第二个想法'],
  )
  assert.ok(jobs.every((j) => j.model === 'claude-opus-5-6' && j.effort === 'xhigh'))
  assert.equal(readFileSync(join(jobs[0].cwd, 'reference.mp4'), 'utf8'), 'FAKE_VIDEO_1')
  assert.equal(readFileSync(join(jobs[1].cwd, 'reference.mov'), 'utf8'), 'FAKE_VIDEO_2')
  await remote.click('#playall')
  const frame = remote.frameLocator('iframe')
  await frame.locator('button').click()
  assert.equal(await frame.locator('button').innerText(), '42')
  assert.equal(new URL(await remote.locator('iframe').getAttribute('src')).hostname, lan.address)
  await remote.keyboard.press('Alt+ArrowRight')
  await remote.waitForFunction(() => document.querySelector('#number').textContent === '0001')
  await frame.getByText('TEST-0001').waitFor()
  await local.click('[data-id="0001"] .playCta')
  await local.frameLocator('iframe').getByText('TEST-0001').waitFor()
  await paste(remote.locator('#question'), [['跟进.webm', 'video/webm', 'FAKE_VIDEO_3']])
  await remote.fill('#question', '参考新增视频')
  await remote.click('#send')
  await local.waitForFunction(() => document.querySelector('#messages').textContent.includes('模拟交付 3'))
  assert.equal(jobs.length, 3)
  assert.equal(jobs[2].session.threadId, 'test-0001')
  assert.equal(jobs[2].prompt, '参考新增视频')
  const asset = readdirSync(jobs[2].cwd).find((name) => /^reference-[a-f0-9-]+\.webm$/.test(name))
  assert.equal(readFileSync(join(jobs[2].cwd, asset), 'utf8'), 'FAKE_VIDEO_3')
  assert.equal(readFileSync(join(jobs[2].cwd, 'reference.mp4'), 'utf8'), 'FAKE_VIDEO_1')
  const resp = await fetch(app.lanUrl + '/api/0001/folder', {
    method: 'POST',
    body: '{}',
    headers: { origin: app.lanUrl, 'x-playdesk': '1' },
  })
  assert.equal(resp.status, 403)
  assert.deepEqual(errors, [])
  await app.setNetwork(null)
  await local.waitForFunction(() => document.querySelector('#share').textContent.includes('本地工作台'))
  assert.equal((await fetch(app.origin + '/api/health')).status, 200)
})
