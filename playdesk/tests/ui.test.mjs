import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { start } from '../server.mjs'
import { claudeModels } from '../claude.mjs'

test('批量输入、素材、独立预览、星标、连续切换、对话和再做一版', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'desk-tests-'))
  const jobs = [],
    errors = [],
    folders = []
  const followUp = Promise.withResolvers()
  const run = async (job) => {
    jobs.push(job)
    job.saveSession({ threadId: 'test-' + job.id })
    if (job.prompt === '只改第二款') {
      job.saveSession({ threadId: 'test-' + job.id, sent: true })
      await followUp.promise
      return '第二轮已完成'
    }
    job.update('正在写入临时测试页面')
    await sleep(100)
    writeFileSync(
      join(job.cwd, 'index.html'),
      '<html><link href="/style.css" rel="stylesheet"><body>TEST ' +
        job.id +
        ' <button onclick="this.textContent=1">press</button></body></html>',
    )
    writeFileSync(join(job.cwd, 'style.css'), 'body{background:#d1dafc;font:30px sans-serif;padding:18px}')
    return '临时网页已就绪 ' + job.id
  }
  const app = await start({
    root: base + '/games',
    data: base + '/data',
    models: [
      ...claudeModels,
      { name: 'GPT Test', id: 'test', levels: ['low', 'high', 'max'], default: 'low', provider: 'codex' },
    ],
    status: { claude: true, codex: true },
    openFolder: async (path) => folders.push(path),
    run,
  })
  const b = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await b.newPage({ viewport: { width: 1360, height: 860 } })
  page.setDefaultTimeout(7000)
  page.on('pageerror', (e) => errors.push(e.message))
  t.after(async () => {
    if (t.passed === false) {
      console.log('UI errors', errors, 'toast', await page.locator('#toast').textContent())
      await page.screenshot({ path: join(tmpdir(), 'desk-ui-failure.png') })
    }
    await b.close()
    await app.close()
    rmSync(base, { recursive: true, force: true })
  })
  await page.goto(app.origin)
  await page.waitForSelector('.empty')
  await page.click('#root')
  await page.evaluate(() => {
    localStorage.removeItem('playdesk.preset')
    const old = { model: 'claude-fable-5-2', effort: 'xhigh', text: '', link: '' }
    localStorage.setItem('playdesk.defaults', JSON.stringify(old))
    localStorage.setItem(
      'playdesk.drafts',
      JSON.stringify([old, { ...old, model: 'claude-opus-5-5', text: '保留草稿' }]),
    )
  })
  await page.reload()
  const tasks = page.locator('.task')
  assert.equal(await tasks.first().getByLabel('模型').inputValue(), 'claude-opus-5-6')
  assert.equal(await tasks.first().getByLabel('推理强度').inputValue(), 'xhigh')
  assert.equal(await tasks.last().getByLabel('模型').inputValue(), 'claude-opus-5-5')
  assert.equal(await tasks.last().locator('textarea').inputValue(), '保留草稿')
  await tasks.last().getByLabel('移除这一行').click()
  await page.click('#settings')
  assert.equal(await page.locator('#defaults [aria-label="模型"]').inputValue(), 'claude-opus-5-6')
  assert.equal(await page.locator('#defaults [aria-label="推理强度"]').inputValue(), 'xhigh')
  await page.selectOption('#defaults [aria-label="模型"]', 'test')
  await page.selectOption('#defaults [aria-label="推理强度"]', 'max')
  await page.click('#apply')
  assert.equal(await page.locator('.task [aria-label="模型"]').inputValue(), 'test')
  await page.locator('.task textarea').evaluate((node) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', '弹跳小球\n一起堆积木\nhttps://example.org/video')
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true, bubbles: true }))
  })
  assert.equal(await page.locator('.task').count(), 3)
  await page.locator('.task [aria-label="模型"]').nth(1).selectOption('claude-opus-5-5')
  await page.locator('.task [data-act="link"]').nth(1).click()
  await page.locator('.task input').nth(1).fill('https://example.org/2')
  await page.setInputFiles('#file', [
    { name: '样本.mp4', mimeType: 'video/mp4', buffer: Buffer.from('fixture-a') },
    { name: '示例.mov', mimeType: 'video/quicktime', buffer: Buffer.from('fixture-b') },
  ])
  await page.click('#submit')
  await page.waitForSelector('.card[data-id="0001"] .shot')
  assert.equal(jobs.length, 3)
  assert.equal(jobs[0].effort, 'max')
  assert.equal(jobs[1].model, 'claude-opus-5-5')
  assert.equal(jobs[0].prompt, '弹跳小球')
  assert.equal(jobs[1].prompt, '一起堆积木\nhttps://example.org/2')
  assert.equal(jobs[2].prompt, 'https://example.org/video')
  assert.equal(readFileSync(base + '/games/0001/reference.mp4', 'utf8'), 'fixture-a')
  assert.equal(readFileSync(base + '/games/0002/reference.mov', 'utf8'), 'fixture-b')
  assert.equal(existsSync(base + '/games/0003/reference.mov'), false)
  assert.equal(new Set(jobs.map((j) => j.cwd)).size, 3)
  await page.waitForTimeout(250)
  if (process.env.PLAYDESK_SHOTS) await page.screenshot({ path: '/tmp/playdesk-grid.png' })
  await page.click('#playall')
  const content = page.frameLocator('#screen iframe')
  await content.getByRole('button').click()
  assert.equal(await content.getByRole('button').textContent(), '1')
  await page.keyboard.press('Alt+ArrowRight')
  await page.waitForFunction(() => document.querySelector('#number').textContent === '0002')
  await content.getByRole('button').waitFor()
  assert.match(await content.locator('body').innerText(), /TEST 0002/)
  assert.equal(
    await content.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(209, 218, 252)',
  )
  await page.click('#pstar')
  await page.fill('#question', '只改第二款')
  await page.click('#next')
  await page.waitForFunction(() => document.querySelector('#number').textContent === '0001')
  assert.equal(await page.locator('#question').inputValue(), '')
  await page.click('#prev')
  await page.waitForFunction(() => document.querySelector('#number').textContent === '0002')
  assert.equal(await page.locator('#question').inputValue(), '只改第二款')
  await page.waitForSelector('#screen iframe')
  if (process.env.PLAYDESK_SHOTS) await page.screenshot({ path: '/tmp/playdesk-trial.png' })
  await page.click('#send')
  await page.locator('#jobline').filter({ hasText: '已发送，等待回复' }).waitFor()
  jobs.at(-1).update('第二轮处理中')
  await page.getByText('第二轮处理中').waitFor()
  followUp.resolve()
  await page.getByText('第二轮已完成').waitFor()
  assert.equal(await page.locator('.message.assistant').count(), 2)
  assert.equal(await page.getByText('第二轮处理中').count(), 0)
  assert.equal(await page.locator('#send').isEnabled(), true)
  assert.equal(await page.getByText('只改第二款', {exact:true}).count(), 1)
  assert.equal(jobs.at(-1).prompt, '只改第二款')
  assert.equal(jobs.at(-1).session.threadId, 'test-0002')
  assert.equal(jobs.at(-1).id, '0002')
  await page.click('#back')
  await page.click('[data-tab="star"]')
  await page.waitForSelector('.card[data-id="0002"]')
  assert.equal(await page.locator('.card').count(), 1)
  await page.click('.card [data-act="copy"]')
  await page.selectOption('.task [aria-label="模型"]', 'test')
  await page.click('#submit')
  await page.waitForSelector('.card[data-id="0004"] .ready')
  assert.equal(jobs.at(-1).session, undefined)
  assert.equal(jobs.at(-1).id, '0004')
  assert.equal(jobs.at(-1).prompt, jobs[1].prompt)
  assert.equal(readFileSync(base + '/games/0004/reference.mov', 'utf8'), 'fixture-b')
  assert.deepEqual(folders, [base + '/games'])
  await page.reload()
  await page.waitForSelector('.card')
  assert.equal(await page.locator('.card').count(), 4)
  assert.equal(await page.locator('.task [aria-label="模型"]').inputValue(), 'test')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})
