import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, appendFileSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Busy, claudeClient, guard } from '../claude.mjs'

const model = 'claude-opus-5-6'
const idle = '❯ \n──────────\n ⏵⏵ auto mode on (shift+tab to cycle)'
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'playdesk-chat-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'games', '0008')
  mkdirSync(cwd, { recursive: true })
  const sessionId = randomUUID()
  const term = { termId: 'T', slotId: 'm', sessionId, cwd, status: 'waiting', model }
  const slot = { id: 'm', internalSlot: 1, activeTerms: [term] }
  const file = join(home, '.claude-slot1/projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl')
  mkdirSync(dirname(file), { recursive: true })
  const calls = [],
    live = []
  const job = {
    id: '0008',
    cwd,
    model,
    effort: 'xhigh',
    prompt: '继续',
    session: { sessionId, slotId: 'm', established: true, sentAt: Date.now() - 30000 },
    signal: new AbortController().signal,
    update: (x) => live.push(x),
    saveSession: (link) => {
      job.saved = { ...link }
    },
  }
  const send = (type, text, stop_reason, extra = {}) => {
    const row = {
      type,
      sessionId,
      cwd,
      timestamp: new Date().toISOString(),
      message: { content: [{ type: 'text', text }], stop_reason },
      ...extra,
    }
    appendFileSync(file, JSON.stringify(row) + '\n')
  }
  const settings = { screen: idle, history: [] }
  let controller
  const frame = (status) =>
    controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ status }) + '\n\n'))
  const client = claudeClient(async (url, opt) => {
    const path = new URL(url).pathname.slice(4)
    const body = opt.body && JSON.parse(opt.body)
    calls.push([path, body])
    const ok = (data) => Response.json({ ok: true, ...data })
    if (path === '/slots') return ok({ slots: [slot] })
    if (path === '/terms/T') return ok({ term, recentText: settings.screen })
    if (path === '/terms/T/ready') return ok({ term, ready: true })
    if (path === '/terms/T/prompt') {
      settings.inject?.(body.text)
      return ok({})
    }
    if (path === '/terms/T/stream')
      return new Response(
        new ReadableStream({
          start(stream) {
            controller = stream
            frame('running')
            frame('waiting')
            settings.stream?.(frame)
            if (!settings.hold) stream.close()
          },
        }),
      )
    if (path === '/slots/m/history') return ok({ activeSessionId: sessionId, messages: settings.history })
    if (path === '/terms/T/stop') return ok({})
    assert.fail(path)
  }, home)
  return { job, term, slot, settings, send, calls, live, frame, run: () => client.run(job) }
}

test('第二轮复用同目录的空闲原会话，进度不当作最终答复，只发一次，保留原终端', async (t) => {
  const f = fixture(t)
  const old = { timestamp: new Date(Date.now() - 50000).toISOString() }
  f.send('user', '继续', null, old)
  f.send('assistant', '旧回复', 'end_turn', old)
  f.settings.hold = true
  f.settings.inject = (text) => {
    f.send('user', '<pasted_content id="1">\n' + text + '\n</pasted_content>')
    f.send('assistant', '正在修改', 'tool_use')
    f.send('assistant', '其他会话', 'end_turn', { sessionId: randomUUID() })
    f.send('assistant', '其他目录', 'end_turn', { cwd: dirname(f.job.cwd) })
    f.send('user', '压缩记录', null, { isCompactSummary: true })
  }
  const seen = Promise.withResolvers()
  f.job.update = (text) => seen.resolve(text)
  const pending = f.run()
  assert.equal(await seen.promise, '正在修改')
  f.send('assistant', '本轮完成', 'end_turn')
  f.frame('waiting')
  assert.equal(await pending, '本轮完成')
  assert.equal(f.job.saved.sessionId, f.job.session.sessionId)
  assert.equal(f.job.saved.termId, undefined)
  assert.deepEqual(
    f.calls.filter(([p]) => p.endsWith('/prompt')).map(([, body]) => body.text),
    ['继续'],
  )
  assert.ok(!f.calls.some(([p]) => /\/(start|stop|send|pick)$/.test(p)))
})

test('同会话只认本项目内的子目录，拒绝链接、相邻编号及跳转路径', async (t) => {
  const f = fixture(t)
  const base = f.job.cwd
  symlinkSync(dirname(base), join(base, 'linked'))
  f.settings.inject = (text) => {
    f.send('user', text)
    for (const cwd of [base + '0', base + '/../0009', base + '/linked/0009', base + '/x/../y'])
      f.send('assistant', '其他目录', 'end_turn', { cwd })
    f.send('assistant', '本轮完成', 'end_turn', { cwd: join(base, '已清理的临时目录') })
  }
  assert.equal(await f.run(), '本轮完成')
})

test('正在执行、其他会话、有草稿及更改模型或强度时不抢占终端', async (t) => {
  for (const kind of [
    'busy',
    'session',
    'draft',
    'changed',
    'protected',
    'different-slot',
    'another',
    'effort',
  ]) {
    const f = fixture(t)
    if (kind === 'busy') f.term.status = 'running'
    if (kind === 'session') f.term.sessionId = randomUUID()
    if (kind === 'draft') f.settings.screen = idle.replace('❯', '❯ 尚未发送的文字')
    if (kind === 'changed') f.job.settingsChanged = true
    if (kind === 'protected') f.slot.isProtected = true
    if (kind === 'different-slot') f.term.slotId = 'other'
    if (kind === 'another') f.slot.activeTerms.push({ ...f.term, termId: 'T2' })
    if (kind === 'effort') f.term.effort = 'max'
    await assert.rejects(f.run(), Busy, kind)
    assert.ok(!f.calls.some(([p]) => /\/(prompt|start|stop|send)$/.test(p)), kind)
  }
})

test('服务重连只接收已发送的本轮回复，不重发，不把工具记录或上轮消息当成回复', async (t) => {
  const f = fixture(t)
  f.job.reconnect = true
  Object.assign(f.job.session, { sent: true, termId: 'T' })
  f.send('user', '继续')
  f.send('assistant', '工具过程', 'tool_use')
  f.send('assistant', '新回复', 'end_turn')
  assert.equal(await f.run(), '新回复')
  assert.equal(f.calls.filter(([p]) => p.endsWith('/prompt')).length, 0)
  assert.equal(f.calls.filter(([p]) => p.endsWith('/stop')).length, 1)
})

test('只有旧历史、不同问题或没有回复时不返回上一轮，也不伪造已结束', async (t) => {
  for (const history of [
    [
      { role: 'user', text: '继续', ts: 1 },
      { role: 'assistant', text: '上次回答', ts: 2 },
    ],
    [
      { role: 'user', text: '别的问题' },
      { role: 'assistant', text: '无关回答' },
    ],
    [{ role: 'user', text: '继续' }],
  ]) {
    const f = fixture(t)
    f.settings.history = history
    await assert.rejects(f.run(), /连接已中断/)
  }
})

test('复用会话仍受用量保护，行号和真正的 HTTP 访问错误分开处理', async (t) => {
  const f = fixture(t)
  const pool = { slots: [f.slot] }
  f.slot.usage = { official: { fiveHour: { percent: 78 } } }
  assert.throws(() => guard(pool, 'm', model, f.job.cwd, f.job.session), Busy)
  delete f.slot.usage
  f.settings.screen = 'Read 403 lines · 401 tokens\n' + idle
  f.settings.history = [
    { role: 'user', text: '继续' },
    { role: 'assistant', text: '已回复' },
  ]
  assert.equal(await f.run(), '已回复')
  const g = fixture(t)
  g.settings.screen = 'API Error: 403 Forbidden\n' + idle
  await assert.rejects(g.run(), /访问限制/)
  assert.ok(!g.calls.some(([p]) => p.endsWith('/prompt')))
  assert.ok(g.calls.some(([p]) => p.endsWith('/stop')))
})
