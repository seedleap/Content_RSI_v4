import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'
import { Desk } from '../desk.mjs'
import { claudeClient, guard, Busy, checkPrompt, claudeModels } from '../claude.mjs'
import { runCodex, codexArgs } from '../codex.mjs'
import { start } from '../server.mjs'

function temp(t) {
  const base = mkdtempSync(join(tmpdir(), 'playdesk-fixture-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return { base, root: join(base, 'games'), data: join(base, 'data') }
}
const models = [...claudeModels, { id: 'test', levels: ['high', 'max'], provider: 'codex' }]
const sample = { model: 'test', effort: 'high', text: '测试' }
const single = (row) => ({ token: randomUUID(), rows: [row || sample] })

test('新目录自动避让，批次幂等，30 个独立任务可立即并行，单独停止和续作', async (t) => {
  const config = temp(t),
    jobs = [],
    gates = []
  const desk = new Desk({
    ...config,
    models,
    run: async (j) => {
      jobs.push(j)
      j.saveSession({ threadId: 'thread-' + j.id })
      const gate = Promise.withResolvers()
      gates.push(gate)
      j.signal.addEventListener('abort', () => gate.reject(new Error('aborted')), { once: true })
      return gate.promise
    },
  })
  mkdirSync(join(config.root, '0002'))
  const req = { token: randomUUID(), rows: Array.from({ length: 30 }, () => sample) }
  const ids = desk.batch(req)
  assert.deepEqual(ids, desk.batch(req))
  assert.equal(ids[0], '0003')
  assert.equal(jobs.length, 30)
  assert.equal(new Set(jobs.map((j) => j.cwd)).size, 30)
  assert.ok(jobs.every((j) => !j.session))
  const p = desk.project(ids[0])
  assert.throws(() => desk.chat(p, sample))
  desk.stop(p)
  await tick()
  assert.equal(p.status, 'halted')
  assert.equal(desk.jobs.size, 29)
  desk.resume(p)
  assert.equal(jobs.at(-1).session.threadId, 'thread-0003')
  assert.equal(jobs.at(-1).prompt, sample.text)
  assert.equal(jobs.at(-1).cwd, jobs[0].cwd)
  gates.forEach((g) => g.resolve('ok'))
  await tick()
  assert.equal(desk.jobs.size, 0)
  await desk.close()
  const reopened = new Desk({ ...config, models, run: async () => assert.fail() })
  reopened.recover()
  assert.equal(reopened.records.size, 30)
  assert.equal(reopened.project('0003').messages.length, 2)
  assert.equal(reopened.project('0003').session.threadId, 'thread-0003')
  await reopened.close()
})
test('卡片保留首次提交的电脑，再做一版按新电脑标记，旧记录不补标签', async (t) => {
  const config = { ...temp(t), models, run: async () => 'ok' }
  const desk = new Desk(config)
  const [old] = desk.batch(single())
  const batch = single()
  const [first] = desk.batch(batch, '8.23')
  assert.deepEqual(desk.batch(batch, '9.23'), [first])
  const [copy] = desk.batch(single({ ...sample, source: first }), '9.23')
  await tick()
  desk.chat(desk.project(first), sample)
  await tick()
  await desk.close()
  const reopened = new Desk(config)
  assert.deepEqual(
    [old, first, copy].map((id) => reopened.public(reopened.project(id)).device),
    [undefined, '8.23', '9.23'],
  )
  await reopened.close()
})
test('跨服务换模型只带新消息和已有文件，忙碌时排队可取消', async (t) => {
  const jobs = []
  const desk = new Desk({
    ...temp(t),
    models,
    run: async (j) => {
      jobs.push(j)
      if (j.provider === 'claude') throw new Busy()
      j.saveSession({ threadId: 'saved' })
      writeFileSync(join(j.cwd, 'index.html'), 'test')
      return '只属于前一个模型的消息'
    },
  })
  const [id] = desk.batch(single())
  await tick()
  const p = desk.project(id)
  assert.equal(p.status, 'ready')
  desk.chat(p, { model: models[0].id, effort: 'xhigh', text: '换个颜色' })
  await tick()
  assert.equal(jobs[1].session, undefined)
  assert.equal(jobs[0].prompt, sample.text)
  assert.equal(jobs[1].prompt, '换个颜色')
  assert.equal(jobs[1].cwd, jobs[0].cwd)
  assert.equal(p.status, 'queued')
  desk.stop(p)
  assert.equal(p.status, 'halted')
  assert.equal(p.ready, true)
  assert.throws(() => desk.batch(single({ ...sample, effort: 'invalid' })))
  await desk.close()
})
test('恢复不自动重发进行中的任务，按原线程继续', async (t) => {
  const config = temp(t),
    calls = []
  const options = { ...config, models, run: async (j) => calls.push(j) }
  const first = new Desk(options)
  const [id] = first.batch(single())
  await tick()
  const p = first.project(id)
  Object.assign(p, { status: 'working', pending: { text: '原任务' }, session: { threadId: 'saved' } })
  first.save(p)
  await first.close()
  const next = new Desk(options)
  next.recover()
  assert.equal(next.project(id).status, 'halted')
  assert.equal(calls.length, 1)
  next.resume(next.project(id))
  await tick()
  assert.equal(calls.at(-1).session.threadId, 'saved')
  await next.close()
})
test('Claude 的受保护、预热、容量、用量和目录冲突均不派发', () => {
  for (const flag of [
    { isProtected: true },
    { isAdminOrOwner: true },
    { warmup: { blockFable: true } },
    { activeTermCount: 10 },
    { activeTerms: [{ isFable: true }] },
    { activeTerms: [{ cwd: '/one' }] },
    { usage: { official: { fiveHour: { percent: 78 } } } },
  ]) {
    assert.throws(() => guard({ slots: [{ id: 1, ...flag }] }, 1, 'claude-fable-5-2', '/one'), Busy)
  }
  assert.throws(
    () => guard({ slots: [{ id: 1 }], sentinel: { protectedSlots: [1] } }, 1, models[0].id, '/one'),
    Busy,
  )
  assert.throws(() => checkPrompt('127.0.0.1'))
  assert.doesNotThrow(() => checkPrompt('参考 https://example.org/abc'))
})
test('Claude 仅用交互接口，单项目禁用 Skill，断开后恢复原 ID，异常后及时停止', async (t) => {
  const { base } = temp(t),
    calls = []
  let suspicious = false
  const term = { termId: 'T', slotId: 'm', sessionId: 'S', cwd: base, status: 'waiting' }
  const mock = async (url, opt) => {
    const path = url.replace('http://127.0.0.1:19099/api', '')
    calls.push([path, opt.body && JSON.parse(opt.body)])
    const ok = (body) => Response.json({ ok: true, ...body })
    if (path === '/slots/pick') return ok({ slot: { id: 'm' } })
    if (path === '/slots') return ok({ slots: [{ id: 'm' }] })
    if (path === '/slots/m/start') return ok({ termId: 'T', sessionId: 'S', term })
    if (path === '/terms/T/ready') return ok({ term, ready: true })
    if (path === '/terms/T/prompt' || path === '/terms/T/stop') return ok({})
    if (path === '/terms/T/stream')
      return new Response(
        'event: snapshot\ndata: {"term":{"status":"running"}}\n\nevent: status\ndata: {"status":"waiting"}\n\n',
      )
    if (path === '/terms/T')
      return ok({
        term,
        recentText: suspicious ? 'Account verification' : '',
      })
    if (path === '/slots/m/history?sessionId=S')
      return ok({
        activeSessionId: 'S',
        messages: [
          { role: 'user', text: '题目' },
          { role: 'assistant', text: '完成了' },
        ],
      })
    assert.fail(path)
  }
  let session
  const job = {
    id: '0001',
    cwd: base,
    prompt: '题目',
    signal: new AbortController().signal,
    model: 'claude-opus-5-6',
    effort: 'xhigh',
    saveSession: (s) => (session = { ...s }),
  }
  const cc = claudeClient(mock)
  assert.equal(await cc.run(job), '完成了')
  assert.equal(calls.find(([p]) => p === '/slots/pick')[1].model, 'claude-opus-5-6')
  const launch = calls.find(([p]) => p.endsWith('/start'))[1]
  assert.equal(launch.model, 'claude-opus-5-6')
  assert.equal(launch.effort, 'xhigh')
  assert.equal(launch.passSessionId, true)
  assert.equal(session.established, true)
  assert.equal(
    calls.some(([p]) => p.endsWith('/send')),
    false,
  )
  assert.deepEqual(JSON.parse(readFileSync(join(base, '.claude/settings.local.json'))).permissions.deny, ['Skill'])
  assert.deepEqual(calls.find(([p]) => p.endsWith('/prompt'))[1], {
    text: '题目',
    waitReady: true,
    readyTimeoutMs: 45000,
  })
  assert.equal(calls.at(-1)[0], '/terms/T/stop')
  assert.equal(session.sessionId, 'S')
  await cc.run({ ...job, session })
  assert.equal(calls.filter(([p]) => p === '/slots/pick').length, 1)
  assert.equal(calls.filter(([p]) => p.endsWith('/start')).at(-1)[1].resumeSessionId, 'S')
  suspicious = true
  await assert.rejects(cc.run({ ...job, session }), /验证/)
  assert.equal(calls.at(-1)[0], '/terms/T/stop')
  assert.equal(calls.filter(([p]) => p.includes('/history')).length, 2)
})
function trustFixture(t, opts = {}) {
  const { root } = temp(t)
  const id = '0002',
    cwd = join(root, id)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  writeFileSync(join(cwd, 'reference.mov'), 'fixture')
  const calls = [],
    keys = [],
    prompts = []
  let ready = false,
    selected = opts.selected || 'no',
    saved
  const sessionId = randomUUID(),
    termId = 'T',
    slotId = 'm'
  const term = { termId, sessionId, slotId, cwd, status: 'waiting' }
  const prompt = '一段原文\nhttps://example.org/demo'
  const job = {
    id,
    cwd,
    root,
    firstTurn: true,
    prompt,
    model: models[0].id,
    effort: 'xhigh',
    session: opts.fresh ? undefined : { sessionId, slotId, sentAt: 1111 },
    saveSession: (s) => (saved = { ...s }),
    signal: new AbortController().signal,
  }
  const screen = (cursor = selected) =>
    [
      'Accessing workspace:',
      opts.path || cwd,
      'Quick safety check: Is this a project you trust?',
      (cursor === 'no' ? '❯ ' : '  ') + '1. No, exit',
      (cursor === 'yes' ? '❯ ' : '  ') + '2. Yes, I trust this folder',
      'Enter to confirm · Esc to cancel',
      opts.tail || '',
    ].join('\r\n')
  const client = claudeClient(async (url, o) => {
    const path = url.split('/api/')[1],
      body = o.body && JSON.parse(o.body)
    const ok = (obj) => Response.json({ ok: true, ...obj })
    calls.push([path, body])
    if (path === 'slots/pick') return ok({ slot: { id: slotId } })
    if (path === 'slots') return ok({ slots: [{ id: slotId }] })
    if (path === 'slots/m/start') return ok({ termId, sessionId, term })
    if (path === 'terms/T/ready') return ok({ term, ready })
    const recentText = ready ? 'auto mode' : opts.partial && keys.length ? screen('no') + '\n❯' : screen()
    if (path === 'terms/T') return ok({ term: { ...term, ...opts.term }, recentText })
    if (path === 'terms/T/stream' && !prompts.length) {
      const bufferText = opts.partial && keys.length ? screen('no') + '\x1b[4;1H  \x1b[5;1H❯' : screen()
      return new Response('event: snapshot\ndata: ' + JSON.stringify({ term, bufferText, recentText }) + '\n\n')
    }
    if (path === 'terms/T/send') {
      if (keys.length > 2) assert.fail('repeated keys')
      keys.push(body.data)
      if (body.data === '\x1b[B') selected = opts.afterMove || 'yes'
      if (body.data === '\r' && selected === 'yes') ready = true
      return ok({})
    }
    if (path === 'terms/T/prompt') {
      assert.ok(ready)
      prompts.push(body.text)
      return ok({})
    }
    if (path === 'terms/T/stream')
      return new Response('data: {"status":"running"}\n\ndata: {"status":"waiting"}\n\n')
    if (path === 'terms/T/stop') return ok({})
    if (path === 'slots/m/history?sessionId=' + sessionId) {
      if (!prompts.length && !opts.existing)
        return ok({ sessions: [{ sessionId: 'other', cwd: '/other' }], activeSessionId: 'other', messages: [] })
      return ok({
        sessions: [{ sessionId, cwd }],
        activeSessionId: sessionId,
        messages: [
          { role: 'user', text: prompt },
          { role: 'assistant', text: 'ok' },
        ],
      })
    }
    assert.fail(path)
  })
  return { job, calls, keys, prompts, sessionId, saved: () => saved, run: () => client.run(job) }
}
test('Claude 在原目录恢复未送达的首条消息，核对移动后的选项，原会话编号和原文不变', async (t) => {
  const f = trustFixture(t)
  assert.equal(await f.run(), 'ok')
  const start = f.calls.find(([path]) => path === 'slots/m/start')[1]
  assert.equal(start.passSessionId, true)
  assert.equal(start.sessionId, f.sessionId)
  assert.equal(start.resumeSessionId, undefined)
  assert.equal(f.saved().sessionId, f.sessionId)
  assert.equal(f.saved().established, true)
  assert.deepEqual(f.keys, ['\x1b[B', '\r'])
  assert.deepEqual(f.prompts, [f.job.prompt])
})
test('全新目录默认选中信任时只确认一次，不添加说明或附件名称', async (t) => {
  const f = trustFixture(t, { fresh: true, selected: 'yes' })
  assert.equal(await f.run(), 'ok')
  assert.deepEqual(f.keys, ['\r'])
  assert.deepEqual(f.prompts, [f.job.prompt])
})
test('Claude 只局部重绘一个箭头时，从终端当前画面核对选项', async (t) => {
  const f = trustFixture(t, { partial: true })
  assert.equal(await f.run(), 'ok')
  assert.deepEqual(f.keys, ['\x1b[B', '\r'])
  assert.deepEqual(f.prompts, [f.job.prompt])
})
test('路径不符、其他提示、既有会话、未知光标、额外文件均不会确认或发出任务', async (t) => {
  for (const opts of [
    { path: '/elsewhere/0002' },
    { term: { sessionId: 'other' } },
    { term: { slotId: 'other' } },
    { tail: 'Allow external CLAUDE.md file imports?' },
    { selected: 'unknown' },
    { existing: true },
    { extra: true },
    { symlink: true },
    { tail: 'Account verification' },
  ]) {
    const f = trustFixture(t, opts)
    if (opts.extra) writeFileSync(join(f.job.cwd, 'CLAUDE.md'), 'fixture')
    if (opts.symlink) symlinkSync('/tmp', join(f.job.cwd, 'reference-1-1-12345678.mov'))
    await assert.rejects(f.run(), /信任提示|不匹配|重复发送|验证/)
    assert.deepEqual(f.keys, [])
    assert.deepEqual(f.prompts, [])
  }
  const f = trustFixture(t, { afterMove: 'unknown' })
  await assert.rejects(f.run(), /信任提示/)
  assert.deepEqual(f.keys, ['\x1b[B'])
  assert.deepEqual(f.prompts, [])
  assert.equal(f.saved().sentAt, undefined)
})
test('Codex 按本机清单关闭技能后才发新任务，续接、切强度、接收回复', async () => {
  const commands = []
  const connect = (cwd, disabled, { command, trust }) => {
    let emit
    return {
      init: async () => (disabled.includes('extra') ? [] : ['extra']),
      handlers: (on) => {
        emit = on
      },
      close() {},
      async call(method, body) {
        if (method === 'hooks/list') {
          if (body.threadId) assert.equal(trust.currentHash, 'v1')
          return {
            data: [
              {
                hooks: [
                  {
                    source: 'sessionFlags',
                    eventName: 'preToolUse',
                    handlerType: 'command',
                    enabled: true,
                    key: 'test',
                    command,
                    currentHash: 'v1',
                    trustStatus: trust ? 'trusted' : 'untrusted',
                  },
                ],
              },
            ],
          }
        }
        commands.push([method, body])
        if (method.startsWith('thread/')) return { thread: { id: 'C' }, cwd }
        if (method === 'turn/start') {
          queueMicrotask(() => {
            emit('item/completed', { threadId: 'C', item: { type: 'agentMessage', text: '制作结束' } })
            emit('turn/completed', { threadId: 'C', turn: { id: 'A', status: 'completed' } })
          })
          return { turn: { id: 'A' } }
        }
      },
    }
  }
  let session
  const job = {
    cwd: '/fake',
    update: () => {},
    saveSession: (x) => (session = x),
    prompt: 'test',
    model: 'mock',
    effort: 'max',
    signal: new AbortController().signal,
  }
  assert.equal(await runCodex(job, [], connect), '制作结束')
  assert.equal(commands[0][0], 'thread/start')
  assert.equal(commands[0][1].sandbox, 'danger-full-access')
  assert.equal(commands[1][1].input[0].text, job.prompt)
  assert.match(codexArgs(['a']).join(' '), /name="a",enabled=false/)
  await runCodex({ ...job, session, effort: 'high' }, [], connect)
  assert.equal(commands[2][0], 'thread/resume')
  assert.equal(commands[3][1].effort, 'high')
  await assert.rejects(
    runCodex(job, [], (...args) => ({ ...connect(...args), init: async () => ['residual'] })),
    /未能关闭/,
  )
  await assert.rejects(
    runCodex(job, [], () => ({
      init: async () => [],
      close() {},
      call: async () => ({ data: [{ hooks: [] }] }),
    })),
    /跨游戏访问限制/,
  )
})
test('制作接口仅接受同源请求，预览不能读取配置、目录外文件或其他游戏', async (t) => {
  const cfg = temp(t)
  const app = await start({
    ...cfg,
    models,
    run: async (j) => {
      writeFileSync(join(j.cwd, 'index.html'), 'ok')
      writeFileSync(join(j.cwd, '.private'), 'no')
      symlinkSync(join(j.cwd, '.private'), join(j.cwd, 'alias'))
      return 'ok'
    },
    capture: async () => null,
  })
  t.after(() => app.close())
  const post = (path, body, origin = app.origin) =>
    fetch(app.origin + '/api/' + path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { origin, 'x-playdesk': '1' },
    })
  assert.equal((await post('batch', single(), 'https://example.org')).status, 403)
  assert.equal(app.desk.records.size, 0)
  await post('batch', single())
  const { origin } = await (await post('0001/play', {})).json()
  assert.notEqual(origin, app.origin)
  for (const suffix of ['/.private', '/alias', '/api/state', '/%2e%2e%2fsecret'])
    assert.equal((await fetch(origin + suffix)).status, 404)
  assert.equal((await post('batch', single(), origin)).status, 403)
})

test('仅传视频时保存素材，等用户输入后只派发用户原文', async (t) => {
  const config = temp(t),
    calls = []
  const desk = new Desk({
    ...config,
    models,
    run: async (j) => {
      calls.push(j)
      return 'ok'
    },
  })
  t.after(() => desk.close())
  const clip = randomUUID() + '.mov'
  writeFileSync(join(config.data, 'clips', clip), 'fixture')
  const [id] = desk.batch(single({ ...sample, text: '', clip, filename: '素材.mov' }))
  const p = desk.project(id)
  assert.equal(readFileSync(join(desk.cwd(p), 'reference.mov'), 'utf8'), 'fixture')
  assert.equal(p.status, 'answered')
  desk.chat(p, { ...sample, text: '', videos: [{ clip, filename: '跟进.mov' }] })
  assert.equal(calls.length, 0)
  desk.chat(p, { ...sample, text: '参考这个，做个游戏' })
  await tick()
  assert.deepEqual(
    calls.map((j) => j.prompt),
    ['参考这个，做个游戏'],
  )
})
