// Blind play in a production, with stand-in sessions and a stand-in game launcher
// that serves a real local page. No model, package manager or platform runs here:
// the real game and CLI are covered by the workflow test.
import './drafts.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Launch } from '../blind/session.ts'
import { digestSource, gamePath, repo } from '../workshop/files.ts'
import { create } from '../workshop/game.ts'
import { readGame, readMethod, type Evidence } from '../workshop/ledger.ts'
import { brief, type Request } from '../workshop/opus.ts'
import { resumeCheck, runTurns } from '../workshop/produce.ts'
import { resumePoint, resumeTurns } from '../workshop/resume.ts'
import { SetupError } from '../workshop/runtime.ts'
import { noteViewing } from '../review/record.ts'

const A = 'ab000000-1234-1234-1234-123456789abc'
const B = 'bb000000-1234-1234-1234-123456789abc'
const C = 'cc000000-1234-1234-1234-123456789abc'
const actor = {model: 'claude-test', effort: 'high'}
const link = 'https://example.org/review'
const sentence = 'Please playtest this game from the perspective of a player on a portrait phone (400*580) and give your suggestions for changes. Focus on the single-player perspective; just add a little from the multiplayer perspective.'
const report = '1. 首屏不知道点哪里，建议给开始按钮加高亮。\n2. 按钮离底边太近，容易误触。'
const signal = new AbortController().signal
const noop = () => {}
const verified:Evidence = {core: 'verified', action: 'tap', steps: 1}
const passed = async () => verified
const inside = (path:string, root:string) => path === root || path.startsWith(root + sep)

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

function production(t:TestContext, blind = true, merged = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-blind-')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const g = create(root, link, actor, {id: 'sample', blind, merged, localOnly: true})
  const dir = gamePath(root, g.gameId)
  const reports = join(dir, 'runs', g.run.runId)
  return {root, g, dir, reports, events: () => readFileSync(join(reports, 'events.jsonl'), 'utf8')}
}
const isReply = (req:Request) => req.thread === A && req.prompt.includes('Playtest session ID: ')

test('a production records the verbatim blind prompt only when blind play is on', t => {
  assert.equal(readFileSync(join(repo, 'method/prompts/blind.md'), 'utf8').trim(), sentence)
  const on = production(t), off = production(t, false)
  assert.equal(readMethod(on.dir, on.g.run.methodId).blind, sentence)
  assert.equal(readMethod(off.dir, off.g.run.methodId).blind, undefined)
})

test('a merged production is played blind right after round one, and an interrupted reply continues without a new play', async t => {
  const {g, dir} = production(t, true, true)
  const game = launcher(t)
  const first = sessions([{}], req => { if (isReply(req)) throw Error('reply dropped') })
  await assert.rejects(runTurns(dir, g, signal, noop, first.engine, passed, game.launch), /reply dropped/)
  assert.deepEqual(first.calls.map(c => [c.phase, c.thread]), [['create', undefined], ['blind', undefined], ['integrate', A]])
  await assert.rejects(resumeCheck(dir, readGame(dir), signal, noop, first.engine, passed), /盲玩及原会话的处理尚未完成/)
  const second = sessions([])
  const done = await resumeTurns(dir, readGame(dir), signal, noop, second.engine, passed, game.launch)
  assert.deepEqual(second.calls.map(c => [c.phase, c.thread, isReply(c)]), [['integrate', A, true]])
  assert.equal(game.launches.length, 1)
  assert.deepEqual([done.status, done.blind?.status], ['ready', 'played'])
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
  assert.equal(brief(blind), 'Playtest address: ' + blind.game!.replace('127.0.0.1', 'localhost') + '\n')
  for (const base of [repo, root]) assert.ok(!inside(blind.cwd, base), '盲玩目录位于 ' + base)
  assert.ok(!existsSync(dirname(blind.cwd)), '盲玩目录用完即删')
  // The game it played was a copy of the integrated work, started once and stopped again.
  assert.deepEqual(game.launches.map(l => l.source), [join(dir, 'work', 'loopit')])
  assert.equal(game.closed(), 1)

  // The original session gets the prompt, the blind session's ID and the report as written, and decides.
  assert.equal(reply.cwd, join(dir, 'work'))
  assert.ok(!reply.resumed)
  assert.equal(reply.prompt, 'The workshop opened a separate, brand-new AI session to playtest the current version of this game. The prompt it received was: "' + sentence + '"\n\n' +
    'Playtest session ID: ' + B + '\n\nPlaytest report:\n-----\n' + report + '\n-----\n\nWhether to make improvements based on it is up to you.')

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

test('a production without blind play goes from integration straight to the checks', async t => {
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
  assert.ok(second.calls[1].prompt.includes('Playtest session ID: ' + C))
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
  assert.match(reply.prompt, /^This round may already have been partly carried out[\s\S]*Playtest session ID: bb000000/)
  assert.equal(game.launches.length, 1)
  assert.equal(done.status, 'ready')
})

test('a failed first check after blind play still gets a repair, and blind play is not repeated', async t => {
  const {g, dir} = production(t)
  const game = launcher(t)
  const {engine, calls} = sessions()
  let checks = 0
  const done = await runTurns(dir, g, signal, noop, engine, async () => {
    if (checks++ === 0) throw new Error('build failed')
    return verified
  }, game.launch)
  assert.deepEqual(calls.map(c => c.phase), ['create', 'integrate', 'blind', 'integrate', 'integrate'])
  assert.match(calls[4].prompt, /Fix the following acceptance issues within the original integration scope[\s\S]*build failed/)
  assert.equal(done.run.repairs, 1)
  assert.equal(game.launches.length, 1)
})

// Through the CLI: status shows where the production's blind report and reply are.
test('status points to the blind report and reply', {skip: process.platform === 'win32'}, async t => {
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
})
