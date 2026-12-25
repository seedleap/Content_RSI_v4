import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  appendFileSync,
  rmSync,
  realpathSync,
  symlinkSync,
} from 'node:fs'
import { Desk } from '../desk.mjs'
import { claudeClient, claudeModels } from '../claude.mjs'
import { runCodex } from '../codex.mjs'
import { copyGame } from '../fork-files.mjs'
import { chromium } from 'playwright-core'
import { start } from '../server.mjs'

const choices = [
  ...claudeModels,
  { id: 'test-codex', provider: 'codex', name: 'Codex Test', default: 'high', levels: ['high', 'max'] },
]
const cc = { model: claudeModels[0].id, effort: 'xhigh' }
const cx = { model: 'test-codex', effort: 'max' }
const configuration = (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pd-fork-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'games'),
    data = join(base, 'data')
  for (const dir of [root, data]) mkdirSync(dir, { mode: 0o700 })
  return { base, root, data }
}
const batch = (...rows) => ({ token: randomUUID(), rows })
const read = (path) => readFileSync(path, 'utf8')
const mockSession = (j) =>
  j.provider === 'codex'
    ? { threadId: 'thread' + j.id }
    : { sessionId: 'session' + j.id, slotId: 'm', established: true }
function runner(jobs) {
  return async (j) => {
    jobs.push(j)
    j.saveSession(j.session ?? mockSession(j))
    writeFileSync(join(j.cwd, 'index.html'), j.prompt)
    return '回复 ' + j.id
  }
}
test('批量分叉保留最新文件与原对话，来源不变，分支可继续、再分叉，批次重试不重复', async (t) => {
  const dirs = configuration(t),
    jobs = []
  const options = { ...dirs, models: choices, run: runner(jobs) }
  const desk = new Desk(options)
  const ids = desk.batch(batch({ ...cc, text: '原版一' }, { ...cx, text: '原版二' }))
  await tick()
  const first = desk.project(ids[0])
  desk.chat(first, { ...cc, text: '单机版第二次修改' })
  await tick()
  const src = desk.cwd(first)
  mkdirSync(join(src, 'src'))
  writeFileSync(join(src, 'src/game.js'), 'v2')
  writeFileSync(join(src, 'reference.mp4'), 'a')
  for (const n of ['.claude', '.codex', '.git', 'node_modules']) mkdirSync(join(src, n))
  writeFileSync(join(src, '.claude/settings.local.json'), 'foreign settings')
  writeFileSync(join(src, '.env'), 'fixture')
  const before = JSON.stringify(first)
  const texts = ['  第二轮只发原文  ', '另一条\n指令']
  const req = {
    token: randomUUID(),
    parents: ids.map((id) => ({ id, version: desk.project(id).version })),
    rows: texts.map((text) => ({ text, models: { claude: cc, codex: cx } })),
  }
  const forks = desk.fork(req, '9.88')
  assert.deepEqual(forks, ['0003', '0004', '0005', '0006'])
  assert.deepEqual(desk.fork(req, '9.77'), forks)
  await tick()
  assert.deepEqual(
    jobs.slice(3).map((j) => j.prompt),
    [...texts, ...texts],
  )
  assert.deepEqual(
    jobs.slice(3).map((j) => j.forkOf.cwd),
    ids.flatMap((id) => [join(dirs.root, id), join(dirs.root, id)]),
  )
  assert.equal(JSON.stringify(first), before)
  assert.equal(read(join(src, 'index.html')), '单机版第二次修改')
  const child = desk.project('0003'),
    other = desk.project('0004')
  assert.equal(child.forkedFrom, '0001')
  assert.equal(child.forkVersion, 2)
  assert.equal(child.device, '9.88')
  assert.deepEqual(child.messages.slice(0, 4), first.messages)
  assert.equal(child.messages[4].text, texts[0])
  assert.equal(child.messages[5].text, '回复 0003')
  assert.notEqual(child.session.sessionId, other.session.sessionId)
  assert.equal(read(join(desk.cwd(child), 'reference.mp4')), 'a')
  for (const file of ['.env', '.claude', '.codex', 'node_modules', '.git'])
    assert.equal(existsSync(join(desk.cwd(child), file)), false)
  writeFileSync(join(desk.cwd(child), 'src/game.js'), 'changed')
  for (const p of [first, other]) assert.equal(read(join(desk.cwd(p), 'src/game.js')), 'v2')
  assert.equal(desk.public(child, true).session, undefined)
  assert.ok(desk.public(child).autoTags.includes('分支来源:0001'))
  desk.chat(child, { ...cc, text: '调整分支' })
  await tick()
  assert.equal(jobs.at(-1).forkOf, undefined)
  assert.equal(jobs.at(-1).session.sessionId, 'session0003')
  desk.fork({ ...batch({ ...cc, text: '继续分叉' }), parents: [{ id: '0003', version: 2 }] })
  await tick()
  assert.equal(jobs.at(-1).forkOf.session.sessionId, 'session0003')
  await desk.close()
  const reopened = new Desk(options)
  assert.deepEqual(reopened.fork(req), forks)
  assert.equal(reopened.project('0007').forkedFrom, '0003')
  await reopened.close()
})

test('跨服务、版本冲突、链接或不完整会话都不会生成空白替代会话', async (t) => {
  const jobs = [],
    dirs = configuration(t),
    desk = new Desk({ ...dirs, models: choices, run: runner(jobs) })
  const [id] = desk.batch(batch({ ...cc, text: '原版' }))
  await tick()
  const req = { ...batch({ ...cc, text: '联机版' }), parents: [{ id, version: 1 }] }
  assert.throws(() => desk.fork({ ...req, rows: [{ ...cx, text: '新' }] }), /跨服务/)
  assert.throws(() => desk.fork({ ...req, parents: [{ id, version: 0 }] }), /版本/)
  assert.throws(() => desk.fork({ ...req, parents: [{ id: '../0001' }] }), /编号/)
  assert.throws(() => desk.fork({ ...req, rows: [{ ...cc, text: '   ' }] }), /消息/)
  const source = desk.project(id)
  symlinkSync(dirs.data, join(desk.cwd(source), 'other'))
  assert.throws(() => desk.fork(req), /复制失败/)
  assert.deepEqual(readdirSync(dirs.root), [id])
  delete source.session
  assert.throws(() => desk.fork(req), /状态/)
  assert.equal(jobs.length, 1)
  await desk.close()
})

function claudeFixture(t, firstPrompt = '游戏', subdir = '') {
  const { base, root, data } = configuration(t)
  const parent = randomUUID(),
    user = randomUUID()
  const from = join(root, '0001')
  mkdirSync(from, { mode: 0o700 })
  if (subdir) mkdirSync(join(from, subdir), { recursive: true })
  writeFileSync(join(from, 'index.html'), 'play')
  const path = (cwd, id) =>
    join(base, '.claude-slot8', 'projects', cwd.replace(/[^a-z0-9]/gi, '-'), id + '.jsonl')
  const source = path(from, parent)
  mkdirSync(dirname(source), { recursive: true })
  const history = [
    { type: 'user', uuid: user, parentUuid: null, message: { role: 'user', content: firstPrompt } },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: user,
      message: { role: 'assistant', content: [{ type: 'text', text: '第一轮' }], stop_reason: 'end_turn' },
    },
  ]
    .map(
      (message) =>
        JSON.stringify({
          ...message,
          sessionId: parent,
          cwd: message.type === 'user' ? from : join(from, subdir),
          timestamp: new Date(Date.now() - 10000).toISOString(),
        }) + '\n',
    )
    .join('')
  writeFileSync(source, history)
  const calls = [],
    sent = [],
    sessions = []
  const create = (id, alter = false) => {
    const cwd = join(root, id)
    mkdirSync(cwd, { mode: 0o700 })
    const stamp = copyGame(from, cwd)
    if (alter) writeFileSync(join(cwd, 'stray.js'), 'unexpected')
    const job = {
      id,
      cwd,
      root,
      data,
      prompt: '做成联机版',
      ...cc,
      forkStamp: stamp,
      signal: new AbortController().signal,
      saveSession(s) {
        job.saved = { ...s }
      },
      forkOf: { cwd: from, session: { slotId: 's', sessionId: parent, established: true } },
    }
    let term,
      ready = false
    const client = claudeClient(async (url, opts) => {
      const p = url.split('/api/')[1],
        body = opts.body && JSON.parse(opts.body)
      const ok = (payload) => Response.json({ ok: true, ...payload })
      calls.push(p)
      if (p === 'slots') return ok({ slots: [{ id: 's', internalSlot: 8 }] })
      if (p === 'slots/s/start') {
        const sessionId = body.resumeSessionId
        assert.notEqual(sessionId, parent)
        assert.equal(body.cwd, cwd)
        assert.equal(body.args, undefined)
        const fork = read(path(cwd, sessionId))
          .trim()
          .split('\n')
          .map((x) => JSON.parse(x))
        const messages = fork.filter((m) => m.message)
        assert.equal(messages.length, 2)
        assert.notEqual(messages[0].uuid, user)
        assert.equal(messages[1].parentUuid, messages[0].uuid)
        assert.ok(messages.every((m) => m.sessionId === sessionId))
        assert.deepEqual(messages.map((m) => m.cwd), [cwd, join(cwd, subdir)])
        assert.equal(messages[0].message.content, firstPrompt)
        assert.equal(messages[1].message.content[0].text, '第一轮')
        term = { sessionId, cwd, termId: 'T', slotId: 's', status: 'waiting' }
        sessions.push(sessionId)
        return ok({ ...term, term })
      }
      const screen = [
        'Accessing workspace:',
        cwd,
        '❯ 1. Yes, I trust this folder',
        '2. No, exit',
        'Enter to confirm',
      ].join('\r\n')
      if (p === 'terms/T/ready') return ok({ term, ready })
      if (p === 'terms/T') return ok({ term, recentText: ready ? 'auto mode' : screen })
      if (p === 'terms/T/stream' && !ready)
        return new Response(
          'data: ' + JSON.stringify({ term, bufferText: screen, recentText: screen }) + '\n\n',
        )
      if (p === 'terms/T/send') {
        assert.equal(body.data, '\r')
        ready = true
        return ok({})
      }
      if (p === 'terms/T/prompt') {
        assert.ok(ready)
        sent.push(body.text)
        for (const role of ['user', 'assistant'])
          appendFileSync(
            path(cwd, term.sessionId),
            JSON.stringify({
              type: role,
              sessionId: term.sessionId,
              cwd: role === 'user' ? cwd : join(cwd, subdir),
              timestamp: new Date().toISOString(),
              message: { role, content: role === 'user' ? body.text : '新回复', stop_reason: 'end_turn' },
            }) + '\n',
          )
        return ok({})
      }
      if (p === 'terms/T/stream') return new Response('data: {"status":"waiting"}\n\n')
      if (p === 'terms/T/stop') return ok({})
      assert.fail(p)
    }, base)
    return client.run(job)
  }
  return { create, source, from, history, sessions, sent, calls }
}

test('Claude 使用原生 SDK 分叉模拟会话，再经模拟交互端按新编号续聊，原记录字节不变', async (t) => {
  const f = claudeFixture(t)
  assert.deepEqual(await Promise.all([f.create('0002'), f.create('0003')]), ['新回复', '新回复'])
  assert.equal(new Set(f.sessions).size, 2)
  assert.deepEqual(f.sent, ['做成联机版', '做成联机版'])
  assert.equal(read(f.source), f.history)
  assert.equal(f.calls.includes('slots/pick'), false)
})
test('Claude 原会话跨越多个读取块时仍保留完整首条消息', async (t) => {
  const f = claudeFixture(t, '开头' + '游戏'.repeat(30000) + '结束')
  assert.equal(await f.create('0002'), '新回复')
  assert.deepEqual(f.sent, ['做成联机版'])
  assert.equal(read(f.source), f.history)
})
test('Claude 将原版子目录映射到分支，能接收子目录中的最终回复，原记录不变', async (t) => {
  const f = claudeFixture(t, '游戏', '素材/scene 1')
  assert.equal(await f.create('0002'), '新回复')
  assert.deepEqual(f.sent, ['做成联机版'])
  assert.equal(read(f.source), f.history)
})
test('Claude 拒绝相似编号、其他游戏、回退路径和预填的分支目录，不发送消息', async (t) => {
  const f = claudeFixture(t)
  const cases = [f.from + '0/assets', join(dirname(f.from), '0003'), f.from + '/../0003', join(dirname(f.from), '0005')]
  for (const [i, cwd] of cases.entries()) {
    const rows = f.history.trim().split('\n').map((line) => JSON.parse(line))
    rows[1].cwd = cwd
    writeFileSync(f.source, rows.map((r) => JSON.stringify(r) + '\n').join(''))
    await assert.rejects(f.create(String(i + 2).padStart(4, '0')), /会话目录/)
  }
  assert.deepEqual(f.sent, [])
  assert.ok(!f.calls.some((path) => path.endsWith('/start')))
})
test('Claude 分支目录被替换或历史缺失时不自动信任，不发消息', async (t) => {
  const f = claudeFixture(t)
  await assert.rejects(f.create('0002', true), /信任提示/)
  writeFileSync(f.source, '')
  await assert.rejects(f.create('0003'), /原生分支/)
  assert.equal(f.sent.length, 0)
  assert.equal(f.calls.includes('terms/T/send'), false)
})

test('Codex 先 fork 再仅向子线程发原文，目录和线程 ID 都要匹配', async () => {
  const requests = []
  const job = {
    ...cx,
    cwd: '/mock/0002',
    signal: new AbortController().signal,
    forkOf: { cwd: '/mock/0001', session: { threadId: 'original' } },
    prompt: '  我写的第二轮  ',
    saveSession: (s) => {
      job.saved = s
    },
    update: () => {},
  }
  let returnedId = 'forked',
    returnedDir = job.cwd
  const connect = (cwd, disabled, { command }) => {
    let emit
    return {
      init: async () => [],
      close() {},
      handlers(fn) {
        emit = fn
      },
      async call(method, body) {
        if (method === 'hooks/list')
          return {
            data: [
              {
                hooks: [
                  {
                    eventName: 'preToolUse',
                    handlerType: 'command',
                    enabled: true,
                    command,
                    trustStatus: 'trusted',
                    currentHash: 'mock',
                    key: 'mock',
                    source: 'sessionFlags',
                  },
                ],
              },
            ],
          }
        requests.push([method, body])
        if (method === 'thread/fork')
          return { thread: { id: returnedId, forkedFromId: 'original' }, cwd: returnedDir }
        if (method === 'turn/start') {
          queueMicrotask(() => {
            emit('item/completed', {
              threadId: 'forked',
              item: { type: 'agentMessage', text: 'done', phase: 'final_answer' },
            })
            emit('turn/completed', { threadId: 'forked', turn: { id: 'turn', status: 'completed' } })
          })
          return { turn: { id: 'turn' } }
        }
        assert.fail(method)
      },
    }
  }
  assert.equal(await runCodex(job, [], connect), 'done')
  assert.equal(job.saved.threadId, 'forked')
  assert.deepEqual(
    requests.map((x) => x[0]),
    ['thread/fork', 'turn/start'],
  )
  assert.equal(requests[0][1].threadId, 'original')
  assert.equal(requests[0][1].cwd, job.cwd)
  assert.equal(requests[1][1].threadId, 'forked')
  assert.deepEqual(requests[1][1].input, [{ type: 'text', text: job.prompt, text_elements: [] }])
  returnedDir = '/mock/0001'
  await assert.rejects(runCodex(job, [], connect), /不匹配/)
  returnedId = 'original'
  returnedDir = job.cwd
  await assert.rejects(runCodex(job, [], connect), /分支/)
  assert.equal(requests.filter(([method]) => method === 'turn/start').length, 1)
})

test('浏览器从卡片或多选 Fork，粘贴多行，保留主输入框草稿并按原版查看分支', async (t) => {
  const dirs = configuration(t),
    jobs = [],
    errors = []
  const app = await start({
    ...dirs,
    models: choices,
    status: { claude: true, codex: true },
    run: runner(jobs),
    capture: async () => null,
  })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  t.after(async () => {
    await browser.close()
    await app.close()
  })
  const page = await browser.newPage({ viewport: { width: 1300, height: 810 } })
  page.setDefaultTimeout(5000)
  page.on('pageerror', (e) => errors.push(e.message))
  app.desk.batch(
    batch({ ...cc, text: '测试甲' }, { ...cx, text: '测试乙' }, { ...cc, text: '测试丙' }),
    '8.88',
  )
  await page.goto(app.origin)
  const card = (id) => page.locator('.card[data-id="' + id + '"]')
  await page.fill('#rows textarea', '主输入框的草稿')
  await card('0001').locator('[data-act=fork]').click()
  assert.equal(await page.locator('#forkRows select[aria-label=模型] optgroup').count(), 1)
  assert.equal(await page.locator('#forkRows select[aria-label=模型]').inputValue(), cc.model)
  await page.click('#forkClose')
  await page.click('#forkMany')
  for (const id of ['0001', '0002', '0003']) await card(id).locator('.cover').click()
  assert.equal(await page.locator('.picked').count(), 3)
  await page.click('#forkPicked')
  assert.equal(await page.locator('#forkRows .picker').count(), 2)
  await page.locator('#forkRows textarea').evaluate((el) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', '合作\n竞争\n自由发挥')
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
  assert.equal(await page.locator('#forkRows textarea').count(), 3)
  assert.equal(await page.locator('#forkSubmit').textContent(), '生成 9 个分支')
  await page.locator('.forkRow').last().locator('[aria-label="推理强度"]').first().selectOption('max')
  await page.locator('#forkSubmit:enabled').waitFor()
  if (process.env.PLAYDESK_SHOTS) await page.waitForTimeout(230)
  if (process.env.PLAYDESK_SHOTS) await page.screenshot({ path: join(process.cwd(), '../fork-form.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.locator('#forkDialog').evaluate((d) => d.scrollWidth <= d.clientWidth))
  if (process.env.PLAYDESK_SHOTS) await page.screenshot({ path: join(process.cwd(), '../fork-mobile.png') })
  await page.click('#forkSubmit')
  await page.waitForSelector('.card[data-id="0012"] .ready')
  assert.equal(await page.locator('#rows textarea').inputValue(), '主输入框的草稿')
  assert.equal(jobs.length, 12)
  assert.deepEqual(
    jobs.slice(3).map((j) => j.prompt),
    Array(3).fill(['合作', '竞争', '自由发挥']).flat(),
  )
  assert.equal(jobs[5].effort, 'max')
  assert.equal(await page.locator('.forkSource').count(), 9)
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
  if (process.env.PLAYDESK_SHOTS) await page.screenshot({ path: join(process.cwd(), '../fork-cards.png') })
  await card('0004').locator('.forkSource').click()
  assert.equal(await page.locator('.card').count(), 3)
  await card('0004').locator('.playCta').click()
  await page.click('#togglechat')
  await page.getByText('回复 0004', { exact: true }).waitFor()
  assert.deepEqual(await page.locator('#messages p').allTextContents(), [
    '测试丙',
    '回复 0003',
    '合作',
    '回复 0004',
  ])
  assert.deepEqual(errors, [])
})
