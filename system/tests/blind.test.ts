// Blind play in a production and on a signed game, with stand-in sessions and a stand-in game
// launcher that serves a real local page. No model, package manager or platform runs here:
// the real game and CLI are covered by the workflow test.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { blindExisting, latestBlind } from '../blind/standalone.ts'
import type { Launch } from '../blind/session.ts'
import { codexArgs, resumeCheck, runTurns, type Request } from '../workshop/codex.ts'
import { digestSource, gamePath, repo, writeJSON } from '../workshop/files.ts'
import { create } from '../workshop/game.ts'
import { logState, readGame, readMethod, type Evidence } from '../workshop/ledger.ts'
import { resumePoint, resumeTurns } from '../workshop/resume.ts'
import { SetupError } from '../workshop/runtime.ts'
import { noteViewing } from '../review/record.ts'
import { revise, revisionState } from '../revision.ts'

const A = 'ab000000-1234-1234-1234-123456789abc'
const B = 'bb000000-1234-1234-1234-123456789abc'
const C = 'cc000000-1234-1234-1234-123456789abc'
const actor = {model: 'test-model', effort: 'high'}
const link = 'https://example.org/review'
const sentence = '请你从竖屏手机玩家视角（400*580）试玩这个游戏，给出你的修改建议。核心是单人视角，补充一点多人视角即可。'
const report = '1. 首屏不知道点哪里，建议给开始按钮加高亮。\n2. 按钮离底边太近，容易误触。'
const signal = new AbortController().signal
const noop = () => {}
const verified:Evidence = {core: 'verified', action: 'tap', steps: 1}
const passed = async () => verified
const inside = (path:string, root:string) => path === root || path.startsWith(root + sep)
const note = (req:Request) => {
  const arg = codexArgs(req.cwd, req.actor, req.thread, req.phase, req.images, req.resumed, undefined, req.game)
    .find(s => s.startsWith('developer_instructions='))!
  return JSON.parse(arg.slice(arg.indexOf('=') + 1)) as string
}

// Stands in for the workshop's game launcher: an intact copy goes in, a local page comes out.
function launcher(t:TestContext, how:'ok'|'broken'|(() => never) = 'ok') {
  const launches:{source:string, digest:string, url:string}[] = []
  let closed = 0
  const launch:Launch = async (source, digest) => {
    assert.equal(digestSource(source), digest)
    if (typeof how === 'function') how()
    const server = createServer((_, res) => {
      res.statusCode = how === 'broken' ? 500 : 200
      res.end(how === 'broken' ? 'Internal error' : '<!doctype html><title>game</title><button>开始</button>')
    })
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
    t.after(() => { server.close() })
    const url = 'http://127.0.0.1:' + (server.address() as {port:number}).port + '/'
    launches.push({source, digest, url})
    return {url, close: async () => { closed++; server.close() }}
  }
  return {launch, launches, closed: () => closed}
}

type Play = {thread?:string, report?:string}
// The original session (A) and the blind sessions it never meets.
function sessions(plays:Play[] = [{}], edit?:(req:Request) => void) {
  const calls:Request[] = []
  const engine = async (req:Request) => {
    calls.push(req)
    if (req.phase === 'blind') {
      const play = plays.shift() ?? {}
      const id = play.thread ?? B
      req.onThread(id)
      // The tester may play however it likes. The game is really there.
      assert.match(await (await fetch(req.game!)).text(), /<button>开始<\/button>/)
      return {id, result: play.report ?? report, tokens: {input_tokens: 7, output_tokens: 3}}
    }
    req.onThread(A)
    if (!req.thread) {
      noteViewing(req.review!.record, {tool: 'review_watch', frames: 4, from: 0, to: 40, duration: 95})
      writeFileSync(join(req.cwd, 'index.html'), '<button>Tap</button>')
    } else edit?.(req)
    return {id: A, result: 'ok', tokens: undefined}
  }
  return {engine, calls}
}

function production(t:TestContext, blind = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-blind-')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const g = create(root, link, actor, {id: 'sample', blind, localOnly: true})
  const dir = gamePath(root, g.gameId)
  const reports = join(dir, 'runs', g.run.runId)
  return {root, g, dir, reports, events: () => readFileSync(join(reports, 'events.jsonl'), 'utf8')}
}
const isReply = (req:Request) => req.thread === A && req.prompt.includes('试玩会话 ID')

test('make records the verbatim blind prompt with the method, and older productions have no blind step', t => {
  assert.equal(readFileSync(join(repo, 'method/prompts/blind.md'), 'utf8').trim(), sentence)
  const on = production(t), off = production(t, false)
  assert.equal(readMethod(on.dir, on.g.run.methodId).blind, sentence)
  assert.equal(readMethod(off.dir, off.g.run.methodId).blind, undefined)
})

test('after integration a new session plays the running game, and its report and ID go to the original session before the checks', async t => {
  const {root, g, dir, reports, events} = production(t)
  const game = launcher(t)
  const {engine, calls} = sessions([{}], req => {
    if (isReply(req)) writeFileSync(join(req.cwd, 'loopit', 'README.md'), '按盲玩反馈加了高亮')
  })
  const checked:string[] = []
  const done = await runTurns(dir, g, signal, noop, engine, async cwd => {
    checked.push(readFileSync(join(cwd, 'README.md'), 'utf8'))
    return verified
  }, game.launch)
  assert.deepEqual(calls.map(c => [c.phase, c.thread]), [['create', undefined], ['integrate', A], ['blind', undefined], ['integrate', A]])
  const [, , blind, reply] = calls

  // A new session in an empty folder: the exact sentence and where the game runs, nothing else.
  assert.equal(blind.prompt, sentence)
  assert.ok(!blind.resumed)
  assert.equal(blind.review, undefined)
  assert.deepEqual(blind.actor, actor)
  assert.ok(blind.timeout && blind.timeout < 60 * 60 * 1000, '盲玩须在游戏副本停止前结束')
  assert.equal(blind.game, game.launches[0].url)
  assert.equal(note(blind), '试玩的游戏已在本机运行：' + blind.game + ' 。请不要查看当前工作目录以外的文件。')
  for (const base of [repo, root]) assert.ok(!inside(blind.cwd, base), '盲玩目录位于 ' + base)
  assert.ok(!existsSync(dirname(blind.cwd)), '盲玩目录用完即删')
  // The game it played was a copy of the integrated work, started once and stopped again.
  assert.deepEqual(game.launches.map(l => l.source), [join(dir, 'work', 'loopit')])
  assert.equal(game.closed(), 1)

  // The original session gets the prompt, the blind session's ID and the report as written, and decides.
  assert.equal(reply.cwd, join(dir, 'work'))
  assert.ok(!reply.resumed)
  assert.equal(reply.prompt, '工坊另开了一个全新的 AI 会话试玩本作当前版本，它收到的提示词是「' + sentence + '」。\n\n' +
    '试玩会话 ID：' + B + '\n\n试玩报告：\n-----\n' + report + '\n-----\n\n是否据此优化由你决定。')

  // Saved, and the existing checks ran on whatever the original session left.
  assert.equal(readFileSync(join(reports, 'blind.md'), 'utf8'), report)
  assert.equal(readFileSync(join(reports, 'reply.md'), 'utf8'), 'ok')
  assert.deepEqual(done.blind, {runId: g.run.runId, status: 'played', thread: B, changed: true})
  assert.deepEqual(checked, ['按盲玩反馈加了高亮'])
  assert.equal(done.status, 'ready')
  assert.equal(done.threadId, A, '盲玩会话不会成为制作会话')
  assert.equal(done.run.inputTokens, 7)
  assert.match(events(), /盲玩会话 bb000000.*盲玩报告已保存，交给原会话处理.*原会话按盲玩反馈改动了作品/s)
})

test('the original session may keep the game as it is, and the checks run unchanged', async t => {
  const {g, dir, events} = production(t)
  const {engine, calls} = sessions()
  const done = await runTurns(dir, g, signal, noop, engine, passed, launcher(t).launch)
  assert.equal(calls.length, 4)
  assert.equal(done.blind?.changed, false)
  assert.equal(done.status, 'ready')
  assert.match(events(), /原会话看过盲玩反馈，未改动作品/)
})

test('a production made before blind play keeps its old turns', async t => {
  const {g, dir} = production(t, false)
  const game = launcher(t)
  const {engine, calls} = sessions()
  const done = await runTurns(dir, g, signal, noop, engine, passed, game.launch)
  assert.deepEqual(calls.map(c => c.phase), ['create', 'integrate'])
  assert.equal(game.launches.length, 0)
  assert.equal(done.blind, undefined)
})

test('a blind session without a report stops the production, and resume plays again in a new session', async t => {
  const {g, dir, reports} = production(t)
  const game = launcher(t)
  const first = sessions([{report: '  '}])
  await assert.rejects(runTurns(dir, g, signal, noop, first.engine, passed, game.launch), /盲玩未完成：试玩会话没有给出报告/)
  const blocked = readGame(dir)
  assert.equal(blocked.status, 'blocked')
  assert.ok(!existsSync(join(reports, 'blind.json')))
  assert.deepEqual(resumePoint(dir, blocked), {step: 'blind', resumed: undefined})
  // check never starts the blind session or the reply on its own.
  await assert.rejects(resumeCheck(dir, blocked, signal, noop, first.engine, passed), /盲玩.*尚未完成，请用 resume 续作/)
  const second = sessions([{thread: C}])
  const done = await resumeTurns(dir, blocked, signal, noop, second.engine, passed, game.launch)
  assert.deepEqual(second.calls.map(c => [c.phase, c.thread]), [['blind', undefined], ['integrate', A]])
  assert.ok(second.calls[1].prompt.includes('试玩会话 ID：' + C))
  assert.equal(done.blind?.thread, C)
  assert.equal(done.status, 'ready')
  assert.equal(game.launches.length, 2)
  assert.equal(game.closed(), 2)
})

test('a game that cannot start or open is not played blind, and the checks decide', async t => {
  for (const how of [() => { throw new Error('预览服务已退出') }, 'broken'] as const) {
    const {g, dir, events} = production(t)
    const game = launcher(t, how)
    const {engine, calls} = sessions()
    let checks = 0
    const done = await runTurns(dir, g, signal, noop, engine, async () => { checks++; return verified }, game.launch)
    assert.deepEqual(calls.map(c => c.phase), ['create', 'integrate'])
    assert.equal(checks, 1)
    assert.equal(done.blind?.status, 'skipped')
    assert.match(done.blind!.problem!, how === 'broken' ? /游戏未能正常打开，未进行盲玩：游戏地址返回 500/ : /游戏未能启动，未进行盲玩：预览服务已退出/)
    assert.equal(game.closed(), game.launches.length, '打开失败的游戏也要停掉')
    assert.match(events(), /未进行盲玩.*照常验收/)
  }
})

test('a machine problem while starting the game costs nothing and resume plays it once fixed', async t => {
  const {g, dir} = production(t)
  const missing = Object.assign(new Error('spawn pnpm ENOENT'), {code: 'ENOENT', syscall: 'spawn pnpm'})
  const {engine} = sessions()
  await assert.rejects(runTurns(dir, g, signal, noop, engine, passed, launcher(t, () => { throw missing }).launch), SetupError)
  const blocked = readGame(dir)
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.problem!, /盲玩所需的本机环境异常.*spawn pnpm ENOENT/)
  assert.equal(blocked.run.repairs, 0)
  const again = sessions()
  const done = await resumeTurns(dir, blocked, signal, noop, again.engine, passed, launcher(t).launch)
  assert.deepEqual(again.calls.map(c => c.phase), ['blind', 'integrate'])
  assert.equal(done.status, 'ready')
})

test('an interrupted reply continues in the original thread without playing blind again', async t => {
  const {g, dir} = production(t)
  const game = launcher(t)
  const halt = new AbortController()
  const {engine} = sessions([{}], req => {
    if (isReply(req)) { halt.abort(); throw new Error('任务已停止') }
  })
  await assert.rejects(runTurns(dir, g, halt.signal, noop, engine, passed, game.launch), /任务已停止/)
  const stopped = readGame(dir)
  assert.equal(stopped.status, 'interrupted')
  assert.deepEqual(resumePoint(dir, stopped), {step: 'reply', resumed: 'reply'})
  const later = sessions()
  const done = await resumeTurns(dir, stopped, signal, noop, later.engine, passed, game.launch)
  assert.equal(later.calls.length, 1)
  const [reply] = later.calls
  assert.equal(reply.thread, A)
  assert.equal(reply.resumed, true)
  assert.match(reply.prompt, /^本轮此前可能已部分执行[\s\S]*试玩会话 ID：bb000000/)
  assert.equal(game.launches.length, 1)
  assert.equal(done.status, 'ready')
})

test('a failed first check after blind play still gets the one repair, and blind play is not repeated', async t => {
  const {g, dir} = production(t)
  const game = launcher(t)
  const {engine, calls} = sessions()
  let checks = 0
  const done = await runTurns(dir, g, signal, noop, engine, async () => {
    if (checks++ === 0) throw new Error('build failed')
    return verified
  }, game.launch)
  assert.deepEqual(calls.map(c => c.phase), ['create', 'integrate', 'blind', 'integrate', 'integrate'])
  assert.match(calls[4].prompt, /在原接入范围内修复以下验收问题[\s\S]*build failed/)
  assert.equal(done.run.repairs, 1)
  assert.equal(game.launches.length, 1)
})

// A signed game published on both accounts. The original session is A.
function signed(t:TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-blind-game-')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const g = create(root, link, actor, {id: 'game_1217_0001'})
  const dir = join(root, g.gameId), cur = join(dir, 'current')
  mkdirSync(join(cur, 'src'), {recursive: true})
  writeFileSync(join(cur, 'index.html'), 'baseline')
  writeFileSync(join(cur, 'src', 'app.ts'), 'export {}')
  const base = {runId: g.run.runId, methodId: g.run.methodId, digest: digestSource(cur)}
  Object.assign(g, {threadId: A, current: base, status: 'ready', run: {...g.run, phase: 'done'}})
  logState(dir, g, 'accepted')
  mkdirSync(join(dir, 'releases'))
  for (const target of ['staging', 'prod'])
    writeJSON(join(dir, 'releases', target + '.json'), {...base, target, gameId: g.gameId, projectId: randomUUID(), profile: target,
      releaseId: randomUUID(), taskId: randomUUID(), coverDigest: 'a'.repeat(64), step: 'release-status', status: 'live', checkedAt: 'now'})
  // The outer layer decides to revise and prepares the copy itself.
  const prepare = () => revise(dir, ['--plain'], signal, noop)
  return {root, dir, cur, g, base, prepare}
}

test('a signed game is played on the revision copy the outer layer prepared, and nothing is checked or published', async t => {
  const {root, dir, cur, base, prepare} = signed(t)
  const {work} = await prepare()
  const game = launcher(t)
  const {engine, calls} = sessions([{}], req => {
    if (req.phase === 'revise') writeFileSync(join(req.cwd, 'index.html'), 'improved')
  })
  const result = await blindExisting(dir, signal, noop, {engine, launch: game.launch})
  assert.deepEqual(calls.map(c => [c.phase, c.thread]), [['blind', undefined], ['revise', A]])
  const [blind, reply] = calls
  assert.equal(blind.prompt, sentence)
  assert.deepEqual(game.launches.map(l => [l.source, l.digest]), [[work, base.digest]])
  assert.equal(blind.game, game.launches[0].url)
  assert.equal(blind.review, undefined)
  for (const path of [repo, root]) assert.ok(!inside(blind.cwd, path))
  // The original session continues in its own thread on that copy, with its original model.
  assert.equal(reply.cwd, work)
  assert.deepEqual(reply.actor, actor)
  assert.ok(reply.prompt.includes('试玩会话 ID：' + B) && reply.prompt.includes(report))
  assert.match(note(reply), /同作改版副本/)
  assert.deepEqual(reply.review, {url: link, record: join(dir, 'blind', result.id, 'review.jsonl')})
  // The outer layer decides what comes next: the copy is still being edited and the signed build is untouched.
  assert.equal(revisionState(dir)?.phase, 'editing')
  assert.equal(revisionState(dir)?.next, undefined)
  assert.equal(digestSource(cur), base.digest)
  assert.deepEqual(readGame(dir).current, base)
  assert.deepEqual(result, {gameId: 'game_1217_0001', id: result.id, revision: revisionState(dir)!.id, status: 'played',
    thread: B, problem: undefined, report: join(dir, 'blind', result.id, 'blind.md'), reply: join(dir, 'blind', result.id, 'reply.md'), changed: true})
  assert.equal(readFileSync(result.report!, 'utf8'), report)
  const {gameId: _, ...rest} = result
  assert.deepEqual(latestBlind(dir), rest)
})

test('a reply that changes nothing leaves the copy as the outer layer prepared it', async t => {
  const {dir, prepare} = signed(t)
  await prepare()
  const result = await blindExisting(dir, signal, noop, {engine: sessions().engine, launch: launcher(t).launch})
  assert.equal(result.changed, false)
  assert.equal(revisionState(dir)?.phase, 'editing')
})

test('without a revision copy in flight, standalone blind play refuses before any session', async t => {
  const {dir, prepare} = signed(t)
  const {engine, calls} = sessions()
  const game = launcher(t)
  await assert.rejects(blindExisting(dir, signal, noop, {engine, launch: game.launch}), /没有在途的改版副本.*revise -- game_1217_0001 --plain/)
  assert.equal(revisionState(dir), undefined, '不替外层准备副本')
  const ready = readGame(dir)
  writeJSON(join(dir, 'game.json'), {...ready, threadId: undefined})
  await prepare().catch(noop)
  await assert.rejects(blindExisting(dir, signal, noop, {engine, launch: game.launch}), /缺少原制作会话/)
  writeJSON(join(dir, 'game.json'), {...ready, current: undefined, status: 'integrating', run: {...ready.run, phase: 'integrate'}})
  await assert.rejects(blindExisting(dir, signal, noop, {engine, launch: game.launch}), /还没有签收成品/)
  assert.equal(calls.length, 0)
  assert.equal(game.launches.length, 0)
})

test('an interrupted standalone reply continues where it stopped, without a second blind session', async t => {
  const {dir, prepare} = signed(t)
  await prepare()
  const game = launcher(t)
  const halt = new AbortController()
  const first = sessions([{}], req => {
    if (req.phase === 'revise') { halt.abort(); throw new Error('任务已停止') }
  })
  await assert.rejects(blindExisting(dir, halt.signal, noop, {engine: first.engine, launch: game.launch}), /任务已停止/)
  assert.equal(latestBlind(dir)?.status, 'played')
  assert.equal(latestBlind(dir)?.reply, undefined)
  const later = sessions([])
  const result = await blindExisting(dir, signal, noop, {engine: later.engine, launch: game.launch})
  assert.deepEqual(later.calls.map(c => [c.phase, c.resumed]), [['revise', true]])
  assert.match(later.calls[0].prompt, /^本轮此前可能已部分执行[\s\S]*试玩会话 ID：bb000000/)
  assert.ok(result.reply)
  assert.equal(game.launches.length, 1)
  // A finished run is not continued: the next call plays again.
  await blindExisting(dir, signal, noop, {engine: sessions().engine, launch: game.launch})
  assert.equal(game.launches.length, 2)
  assert.equal(readdirSync(join(dir, 'blind')).length, 2)
})

test('a signed game that does not open is reported, and nothing is sent to the original session', async t => {
  const {dir, prepare} = signed(t)
  await prepare()
  const {engine, calls} = sessions()
  const result = await blindExisting(dir, signal, noop, {engine, launch: launcher(t, 'broken').launch})
  assert.equal(calls.length, 0)
  assert.equal(result.status, 'skipped')
  assert.match(result.problem!, /游戏未能正常打开/)
  assert.equal(result.reply, undefined)
})

// Through the CLI: status shows where the latest blind report and reply are, and blind
// refuses an unsigned game or extra options before any session.
test('status points to the latest blind report and reply', {skip: process.platform === 'win32'}, async t => {
  const {g, dir, root} = production(t)
  await runTurns(dir, g, signal, noop, sessions().engine, passed, launcher(t).launch)
  const cli = (...args:string[]) => spawnSync(process.execPath, ['--experimental-strip-types', join(repo, 'system/cli.ts'), ...args],
    {encoding: 'utf8', timeout: 20000, env: {HOME: root, PATH: dirname(process.execPath), TMPDIR: root, CONTENT_RSI_V4_GAMES_DIR: root}})
  const status = cli('status', g.gameId)
  assert.equal(status.status, 0, status.stderr)
  const row = JSON.parse(status.stdout)
  assert.equal(row.blind.status, 'played')
  assert.equal(row.blind.thread, B)
  assert.equal(row.blind.changed, false)
  assert.equal(readFileSync(row.blind.report, 'utf8'), report)
  assert.ok(existsSync(row.blind.reply))
  const unsigned = create(root, link, actor, {id: 'other', blind: true})
  const refused = cli('blind', unsigned.gameId)
  assert.equal(refused.status, 1)
  assert.match(JSON.parse(refused.stdout).problem, /还没有签收成品/)
  assert.equal(cli('blind', g.gameId, '--status').status, 1)
})
