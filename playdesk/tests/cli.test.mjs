import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync, linkSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { cli } from '../cli.mjs'
import { claudeModels } from '../claude.mjs'
import { Desk } from '../desk.mjs'

const models = [...claudeModels, { id: 'test', provider: 'codex', levels: ['high'] }]
function mockBatch() {
  return {
    token: randomUUID(), tags: ['批次 A'],
    rows: Array.from({ length: 8 }, (_, i) => ({
      model: i % 2 ? 'test' : models[0].id, effort: 'high',
      text: '模拟\r\n第二行\n\n' + '长文'.repeat(20000) + i, tags: ['策略 ' + i],
    })),
  }
}
function fixture(t) {
  const base = mkdtempSync(join(process.cwd(), '.playdesk-test-'))
  const dir = join(base, 'private'), root = join(base, 'games'), jobs = []
  const desk = new Desk({ models, root, data: join(base, 'data'), run: async (job) => {
    jobs.push(job)
    writeFileSync(join(job.cwd, 'index.html'), '<b>mock</b>')
    return 'mock'
  } })
  const api = async (path, body) => {
    if (path === 'state') return { local: true, root, models, projects: [...desk.records.values()].map(p => desk.public(p)) }
    assert.equal(path, 'batch')
    return { ids: desk.batch({ ...body, rows: body.rows.map(({model, effort, text}) => ({model, effort, text})) }) }
  }
  t.after(async () => {
    await desk.close()
    rmSync(base, { recursive: true, force: true })
  })
  const call = (args, data, request = api) => cli(args.split(' '), { dir, api: request, stdin: [JSON.stringify(data)] })
  return { dir, jobs, call, desk, api }
}

test('8 行长文本 dry-run 和错误输入均不创建文件或任务', async t => {
  const { dir, jobs, call } = fixture(t)
  const batch = mockBatch()
  assert.equal((await call('batch --dry-run --expect 8', batch)).rows.length, 8)
  await assert.rejects(call('batch --expect 7', batch), /行数/)
  await assert.rejects(call('batch', { ...batch, token: 'bad' }), /UUID/)
  for (const bad of [{ effort: 'ultra' }, { model: 'unknown' }, { text: 'control hub' },
    { text: 'x'.repeat(50001) }, { text: ' ' }, { tags: ['a\nb'] }, { source: '1234' }])
    await assert.rejects(call('batch', { ...batch, rows: [{ ...batch.rows[0], ...bad }] }), /第 1 行/)
  assert.equal(existsSync(dir), false)
  assert.equal(jobs.length, 0)
})

test('旧服务丢失回执、原 UUID 重试、筛选、自定义标签和自动标签', async t => {
  const { jobs, call, api } = fixture(t)
  const batch = mockBatch()
  await assert.rejects(call('batch', batch, async (...args) => {
    const result = await api(...args)
    if (args[0] === 'batch') throw Error('lost')
    return result
  }), /原 UUID/)
  const result = await call('batch --expect 8', batch)
  assert.equal(result.rows[7].id, '0008')
  assert.deepEqual(jobs.map(j => j.prompt), batch.rows.map(r => r.text))
  assert.deepEqual(result.rows.map(r => r.model), batch.rows.map(r => r.model))
  assert.equal((await call('list --batch ' + batch.token + ' --status ready --model test --tag 推理:high')).count, 4)
  await call('tags add 0001 新')
  await call('tags remove 0001 新')
  await call('tags set 0001 测试')
  assert.equal((await call('batch', batch)).replay, true)
  assert.equal(jobs.length, 8)
  assert.deepEqual((await call('tags get 0001')).tags, ['测试'])
  assert.equal((await call('list --tag 测试')).count, 1)
  assert.equal((await call('status 0001 0002')).projects.length, 2)
  await assert.rejects(call('batch', { ...batch, tags: ['不同'] }), /UUID/)
})

test('仅定位完成作品，导出隔离静态文件，拒绝链接和越界', async t => {
  const { call, desk } = fixture(t)
  await call('batch', mockBatch())
  const p = desk.project('0001'), src = desk.cwd(p)
  p.status = 'working'
  await assert.rejects(call('locate 0001'), /已完成/)
  p.status = 'ready'
  await assert.rejects(call('export ../0001'), /编号/)
  assert.equal((await call('locate 0001')).dir, src)
  mkdirSync(join(src, 'dist'))
  const dir = join(src, 'dist')
  for (const name of ['index.html', '.hidden.js', 'reference.mp4', 'package.json', 'credentials.json', 'main.js'])
    writeFileSync(join(dir, name), 'mock')
  const out = await call('export 0001')
  assert.deepEqual(readdirSync(out.dir).sort(), ['index.html', 'main.js'])
  linkSync(join(src, 'index.html'), join(dir, 'hard.js'))
  await assert.rejects(call('export 0001'), /链接/)
  symlinkSync(src, join(dir, 'alias'))
  await assert.rejects(call('export 0001'), /符号链接/)
})

test('拒绝导出目标链接，导出期间重新制作会清理本次副本', async t => {
  const { call, dir, api, desk } = fixture(t)
  await call('batch', mockBatch())
  let reads = 0
  await assert.rejects(call('export 0001', null, async (path) => {
    if (++reads === 2) desk.project('0001').status = 'working'
    return api(path)
  }), /发生变化/)
  assert.deepEqual(readdirSync(join(dir, 'exports')), [])
  const other = join(dir, 'mock-private')
  mkdirSync(other, { mode: 0o700 })
  const target = desk.cwd(desk.project('0002'))
  symlinkSync(target, join(other, 'exports'))
  await assert.rejects(cli(['export', '0002'], { dir: other, api }), /目录不安全/)
  assert.deepEqual(readdirSync(target), ['index.html'])
})
