import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { start } from '../server.mjs'
import { claudeModels } from '../claude.mjs'
import { cli, request } from '../cli.mjs'
import { tagFile, tagStore } from '../tags.mjs'

const sample = { model: claudeModels[0].id, effort: 'high', text: '模拟第一行\n  第二行' }
async function fixture(t, run) {
  const base = mkdtempSync(join(process.cwd(), '.playdesk-test-'))
  const dir = join(base, 'private')
  const jobs = []
  const config = {
    root: join(base, 'games'), data: join(base, 'data'), tagsPath: tagFile(dir),
    models: claudeModels, status: { claude: true, codex: false },
    capture: async () => null,
    openFolder: () => assert.fail('no desktop calls'),
    run: async (job) => {
      jobs.push(job)
      if (run) await run(job)
      writeFileSync(join(job.cwd, 'index.html'), '<b>fixture</b>')
      return 'ok'
    },
  }
  let app = await start(config)
  const api = (path, data) => request(path, data, app.origin)
  const call = (argv, body) => cli(argv, { api, dir, stdin: [Buffer.from('\uFEFF' + JSON.stringify(body))] })
  const reopen = async () => {
    await app.close()
    app = await start(config)
    return app
  }
  t.after(async () => {
    await app.close()
    rmSync(base, { recursive: true, force: true })
  })
  return { app, dir, api, call, jobs, reopen }
}

test('同源 HTTP、并发重试、在办时只改标签、更新冲突与重启后回读', async t => {
  const gate = Promise.withResolvers()
  const { app, api, call, jobs, reopen } = await fixture(t, () => gate.promise)
  const params = { token: randomUUID(), tags: ['批次'], rows: [{ ...sample, tags: ['方案一'] }, sample] }
  await assert.rejects(api('batch', { ...params, tags: ['a\nb'] }), /单行/)
  assert.equal(app.desk.records.size, 0)
  const [a, b] = await Promise.all([call(['batch'], params), call(['batch'], params)])
  assert.deepEqual(a.ids, b.ids)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[0].prompt, sample.text)
  assert.equal('tags' in jobs[0], false)
  const p = app.desk.project('0001')
  assert.equal(app.desk.public(p, false, false).batch, undefined)
  const before = structuredClone(p)
  assert.equal(before.status, 'working')
  const edit = await call(['tags', 'add', '0001', '新增'])
  assert.deepEqual(edit.tags, ['批次', '方案一', '新增'])
  assert.equal(edit.autoTags.includes('来源:主机'), true)
  assert.equal(edit.batch, params.token)
  await assert.rejects(api('0001/tags', { tags: [], expected: ['批次'] }), /标签已变更/)
  const forbidden = await fetch(app.origin + '/api/0001/tags', {
    method: 'POST', headers: { 'X-Playdesk': '1', Origin: 'https://example.org' },
  })
  assert.equal(forbidden.status, 403)
  assert.deepEqual(p, before)
  assert.deepEqual(readdirSync(jobs[0].cwd), [])
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await api('0001/star', { favorite: true })
  await reopen()
  const projects = (await call(['list', '--batch', params.token.toUpperCase(), '--tag', '新增'])).projects
  assert.equal(projects.length, 1)
  assert.equal(projects[0].status, 'ready')
  assert.deepEqual(projects[0].tags, edit.tags)
  const detail = await api('0001')
  assert.equal(detail.favorite, true)
  assert.equal(detail.messages.length, 2)
  assert.equal(detail.messages[0].text, sample.text)
  assert.deepEqual(readdirSync(jobs[0].cwd), ['index.html'])
  assert.deepEqual((await api('batch', params)).ids, a.ids)
  assert.equal(jobs.length, 2)
})

test('旧数据库和 CLI 映射自动衔接，缺失来源不推断，不回写旧作', async t => {
  const { app, dir, api, jobs, reopen } = await fixture(t)
  const old = {
    id: '0041', created: 1735732800000, text: '旧作', favorite: true, messages: [],
    model: sample.model, effort: 'high', status: 'ready', ready: true, screenshot: 2,
  }
  const token = randomUUID()
  const body = JSON.stringify(old)
  app.desk.db.prepare('INSERT INTO projects VALUES (?,?)').run(old.id, body)
  app.desk.db.prepare('INSERT INTO batches VALUES (?,?)').run(token, JSON.stringify([old.id]))
  const store = tagStore(tagFile(dir))
  store.finish(token, [{ tags: ['旧版标签'] }], [old.id])
  store.close()
  const next = await reopen()
  const result = (await api('state')).projects[0]
  assert.deepEqual(result.tags, ['旧版标签'])
  assert.equal(result.batchFirst, old.id)
  assert.equal(result.batch, token)
  assert.deepEqual(result.autoTags.map(s => s.split(':')[0]), ['模型', '推理', '日期'])
  assert.equal(next.desk.db.prepare('SELECT body FROM projects').get().body, body)
  assert.equal(jobs.length, 0)
})

test('游戏库批次和多标签筛选、编辑、快捷键隔离、旧服务降级、窄屏', async t => {
  const { app, api, jobs } = await fixture(t)
  const special = '<img src=x onerror=alert(1)>'
  await api('batch', { token: randomUUID(), tags: ['实验'], rows: [
    { ...sample, tags: [special] }, { ...sample, model: claudeModels[1].id },
  ] })
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(app.origin)
  await page.waitForSelector('.card')
  await page.fill('.task textarea', '新模拟')
  await page.fill('#batchTags', '实验，第三款')
  await page.click('#submit')
  await page.waitForSelector('.card[data-id="0003"]')
  assert.equal(jobs[2].prompt, '新模拟')
  assert.deepEqual((await api('0003')).tags, ['实验', '第三款'])
  assert.equal(await page.locator('.tagChip img').count(), 0)
  await page.selectOption('#groupBy', 'batch')
  assert.equal(await page.locator('.groupTitle').count(), 2)
  await page.selectOption('#tagFilter', JSON.stringify(['tags', '实验']))
  await page.selectOption('#tagFilter', JSON.stringify(['autoTags', '模型:' + sample.model]))
  assert.equal(await page.locator('.card').count(), 2)
  await page.locator('.card[data-id="0001"] .tagChip').last().click()
  assert.equal(await page.locator('.card').count(), 1)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
  await page.click('#clearTags')
  await page.fill('.task textarea', '保留草稿')
  await page.click('.card[data-id="0001"] [data-act=tags]')
  await page.fill('#tagText', '策略:B\n共享')
  await page.keyboard.press('Control+Enter')
  await page.click('#saveTags')
  await page.waitForSelector('.tagChip:text-is("策略:B")')
  assert.equal(jobs.length, 3)
  assert.equal(await page.inputValue('.task textarea'), '保留草稿')
  assert.deepEqual((await api('0001')).tags, ['策略:B', '共享'])
  await page.reload()
  await page.waitForSelector('.tagChip:text-is("策略:B")')
  await page.route('**/api/state', async route => {
    const state = await api('state')
    delete state.tagAPI
    for (const p of state.projects) {
      for (const key of ['autoTags', 'tags', 'batch', 'batchFirst']) delete p[key]
    }
    await route.fulfill({ json: state })
  })
  await page.reload()
  await page.waitForSelector('.card')
  assert.equal(await page.isVisible('#batchLabels'), false)
  await page.selectOption('#groupBy', '模型')
  assert.equal(await page.locator('.groupTitle').count(), 2)
  await page.locator('[data-act=tags]').first().click()
  assert.equal(await page.isVisible('#saveTags'), false)
  assert.equal(await page.locator('#autoLabels .tagChip').count(), 4)
  assert.deepEqual(errors, [])
})
