// Blind play in a production and on a signed game, with stand-in sessions, game launcher
// and checks. No model, browser, package manager or platform runs here: the phone itself is
// covered by blind-phone.test.ts, the real game and CLI by the workflow test.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { notePlay } from '../blind/record.ts'
import { blindExisting, blindStatus } from '../blind/standalone.ts'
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
const sentence = '请你从竖屏手机玩家视角试玩这个游戏，给出你的修改建议。'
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

// A stand-in for the workshop's game launcher. It checks it was handed an intact copy.
function launcher(fail?:() => never) {
  const launches:{source:string, digest:string}[] = []
  let closed = 0
  const launch:Launch = async (source, digest) => {
    launches.push({source, digest})
    assert.equal(digestSource(source), digest)
    if (fail) fail()
    return {url: 'http://127.0.0.1:5999/', close: async () => { closed++ }}
  }
  return {launch, launches, closed: () => closed}
}

type Play = {thread?:string, looks?:number, touches?:number, report?:string, error?:string}
// The original session (A) and the blind sessions it never meets. A blind session writes
// to its play record as the phone would, then returns its report.
function sessions(plays:Play[] = [{}], edit?:(req:Request) => void) {
  const calls:Request[] = []
  const engine = async (req:Request) => {
    calls.push(req)
    if (req.phase === 'blind') {
      const play = plays.shift() ?? {}
      const id = play.thread ?? B
      req.onThread(id)
      const {record, session} = req.game!
      if (play.error) notePlay(record, {session, tool: 'game_look', error: play.error})
      if (play.looks ?? 2) notePlay(record, {session, tool: 'game_look', frames: play.looks ?? 2})
      if (play.touches ?? 1) notePlay(record, {session, tool: 'game_touch', frames: 1, touches: play.touches ?? 1})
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
  assert.notEqual(on.g.run.methodId, off.g.run.methodId)
})

test('after integration a new session plays the game blind, and its report goes to the original session before the checks', async t => {
  const {root, g, dir, reports, events} = production(t)
  const game = launcher()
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

  // The blind session: a new session in an empty folder, the exact sentence, the phone, no review.
  assert.equal(blind.prompt, sentence)
  assert.ok(!blind.resumed && !blind.thread, "盲玩总是新会话")
  assert.equal(blind.review, undefined)
  assert.deepEqual(blind.actor, actor)
  assert.ok(blind.timeout && blind.timeout <= 60 * 60 * 1000, '盲玩须在游戏副本关闭前结束')
  assert.equal(blind.game!.url, 'http://127.0.0.1:5999/')
  assert.equal(blind.game!.record, join(reports, 'blind.jsonl'))
  for (const base of [repo, root]) assert.ok(!inside(blind.cwd, base), '盲玩目录位于 ' + base)
  assert.ok(!existsSync(blind.cwd), '盲玩目录用完即删')
  assert.match(note(blind), /game_look/)
  assert.doesNotMatch(blind.prompt + note(blind), /测评|loopit|README|1214/i)
  // The game it played is a copy of the integrated work, launched once and closed again.
  assert.deepEqual(game.launches.map(l => l.source), [join(dir, 'work', 'loopit')])
  assert.equal(game.closed(), 1)

  // The original session gets the report as written and the blind session's ID, in its own thread and work copy.
  assert.equal(reply.cwd, join(dir, 'work'))
  assert.equal(reply.resumed, false)
  assert.ok(reply.prompt.includes('试玩会话 ID：' + B))
  assert.ok(reply.prompt.includes(report))
  assert.ok(reply.prompt.includes('「' + sentence + '」'))
  assert.match(reply.prompt, /自主决定是否优化.*只修改 loopit\/ 下的本作源码/)
  assert.deepEqual(reply.review, calls[1].review, '原会话照常可回看测评')

  // Saved: the report, the reply and what changed. The checks ran on the changed work.
  assert.equal(readFileSync(join(reports, 'blind.md'), 'utf8'), report)
  assert.equal(readFileSync(join(reports, 'reply.md'), 'utf8'), 'ok')
  assert.deepEqual(done.blind, {runId: g.run.runId, status: 'played', thread: B, frames: 3, touches: 1, changed: true})
  assert.deepEqual(checked, ['按盲玩反馈加了高亮'])
  assert.equal(done.status, 'ready')
  assert.equal(done.threadId, A, '盲玩会话不会成为制作会话')
  assert.equal(done.run.inputTokens, 7)
  assert.equal(done.run.repairs, 0)
  assert.match(events(), /盲玩会话 bb000000.*盲玩完成：看到画面 3 张，触控 1 次.*盲玩报告已保存.*原会话按盲玩反馈改动了作品/s)
})

test('the original session may keep the game as it is, and the checks run unchanged', async t => {
  const {g, dir, events} = production(t)
  const {engine, calls} = sessions()
  const done = await runTurns(dir, g, signal, noop, engine, passed, launcher().launch)
  assert.equal(calls.length, 4)
  assert.equal(done.blind?.changed, false)
  assert.equal(done.status, 'ready')
  assert.match(events(), /原会话看过盲玩反馈，未改动作品/)
})

test('a production made before blind play keeps its old turns', async t => {
  const {g, dir} = production(t, false)
  const game = launcher()
  const {engine, calls} = sessions()
  const done = await runTurns(dir, g, signal, noop, engine, passed, game.launch)
  assert.deepEqual(calls.map(c => c.phase), ['create', 'integrate'])
  assert.equal(game.launches.length, 0)
  assert.equal(done.blind, undefined)
})

test('a blind session that never touched the game stops the production, and resume plays again in a new session', async t => {
  const {g, dir, reports} = production(t)
  const game = launcher()
  const first = sessions([{touches: 0, report: '看起来不错'}])
  await assert.rejects(runTurns(dir, g, signal, noop, first.engine, passed, game.launch), /盲玩未完成：试玩会话没有触控游戏/)
  const blocked = readGame(dir)
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.problem!, /没有触控/)
  assert.ok(!existsSync(join(reports, 'blind.json')))
  assert.deepEqual(resumePoint(dir, blocked), {step: 'blind', resumed: undefined})
  // check never starts the blind step or the reply on its own.
  await assert.rejects(resumeCheck(dir, blocked, signal, noop, first.engine, passed), /盲玩.*尚未完成，请用 resume 续作/)
  const second = sessions([{thread: C}])
  const done = await resumeTurns(dir, blocked, signal, noop, second.engine, passed, game.launch)
  assert.deepEqual(second.calls.map(c => [c.phase, c.thread]), [['blind', undefined], ['integrate', A]])
  assert.ok(second.calls[1].prompt.includes('试玩会话 ID：' + C))
  assert.notEqual(second.calls[0].game!.session, first.calls[2].game!.session, '重新盲玩只按新会话的记录判定')
  assert.equal(done.blind?.thread, C)
  assert.equal(done.status, 'ready')
  assert.equal(game.launches.length, 2)
})

test('a phone that cannot start Chrome is the machine\'s problem, not a verdict on the game', async t => {
  const {g, dir} = production(t)
  const {engine} = sessions([{looks: 0, touches: 0, error: "browserType.launch: Chromium distribution 'chrome' is not found"}])
  await assert.rejects(runTurns(dir, g, signal, noop, engine, passed, launcher().launch), SetupError)
  const blocked = readGame(dir)
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.problem!, /盲玩所需的本机环境异常.*chrome/)
  assert.equal(blocked.run.repairs, 0)
  assert.equal(resumePoint(dir, blocked).step, 'blind')
})

test('a game that cannot start is not played blind and goes on to the checks, which decide', async t => {
  const {g, dir, events} = production(t)
  const game = launcher(() => { throw new Error('预览服务已退出') })
  const {engine, calls} = sessions()
  let checks = 0
  const done = await runTurns(dir, g, signal, noop, engine, async () => { checks++; return verified }, game.launch)
  assert.deepEqual(calls.map(c => c.phase), ['create', 'integrate'])
  assert.equal(checks, 1)
  assert.equal(done.blind?.status, 'skipped')
  assert.match(done.blind!.problem!, /游戏未能启动，未进行盲玩：预览服务已退出/)
  assert.match(events(), /未进行盲玩.*照常验收/)
})

test('a machine problem while starting the blind game costs nothing and resume plays it once fixed', async t => {
  const {g, dir} = production(t)
  const missing = Object.assign(new Error('spawn pnpm ENOENT'), {code: 'ENOENT', syscall: 'spawn pnpm'})
  const {engine} = sessions()
  await assert.rejects(runTurns(dir, g, signal, noop, engine, passed, launcher(() => { throw missing }).launch), SetupError)
  const blocked = readGame(dir)
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.problem!, /盲玩所需的本机环境异常.*spawn pnpm ENOENT/)
  assert.equal(blocked.run.repairs, 0)
  const again = sessions()
  const done = await resumeTurns(dir, blocked, signal, noop, again.engine, passed, launcher().launch)
  assert.deepEqual(again.calls.map(c => c.phase), ['blind', 'integrate'])
  assert.equal(done.status, 'ready')
})

test('an interrupted reply continues in the original thread without playing blind again', async t => {
  const {g, dir} = production(t)
  const game = launcher()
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
  const game = launcher()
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

// A signed game published on both accounts, made with blind play. The original session is A.
function signed(t:TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-blind-game-')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const room = join(root, 'check-room.mjs')
  writeFileSync(room, "console.log('TWO-PLAYER CHECK PASSED')")
  const saved = process.env.CONTENT_RSI_V4_ROOM_CHECK
  process.env.CONTENT_RSI_V4_ROOM_CHECK = room
  t.after(() => { if (saved === undefined) delete process.env.CONTENT_RSI_V4_ROOM_CHECK; else process.env.CONTENT_RSI_V4_ROOM_CHECK = saved })
  const g = create(root, link, actor, {id: 'game_1217_0001', blind: true})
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
  const checks:string[] = []
  const deps = (verify:(cwd:string) => Promise<Evidence> = async () => verified) => ({
    async verify(cwd:string) { checks.push(readFileSync(join(cwd, 'index.html'), 'utf8')); return verify(cwd) },
    async release():Promise<never> { throw new Error('盲玩不应发布') },
  })
  return {root, dir, cur, g, base, checks, deps}
}
const revisedBy = (body:string) => (req:Request) => {
  if (req.phase === 'revise') writeFileSync(join(req.cwd, 'index.html'), body)
}

test('a signed game is played blind on a same-game revision copy, and changes stop at a checked candidate', async t => {
  const {root, dir, cur, base, checks, deps} = signed(t)
  const game = launcher()
  const {engine, calls} = sessions([{}], revisedBy('improved'))
  const result = await blindExisting(dir, signal, noop, {engine, launch: game.launch, revise: deps()})
  assert.deepEqual(calls.map(c => [c.phase, c.thread]), [['blind', undefined], ['revise', A]])
  const [blind, reply] = calls
  const r = revisionState(dir)!
  const work = join(dir, 'revisions', r.id, 'work')
  // The blind session plays the revision copy, which still equals the signed build.
  assert.equal(blind.prompt, sentence)
  assert.deepEqual(game.launches, [{source: work, digest: base.digest}])
  assert.equal(blind.review, undefined)
  for (const path of [repo, root]) assert.ok(!inside(blind.cwd, path))
  // The original session continues in its own thread, on the revision copy only.
  assert.equal(reply.cwd, work)
  assert.deepEqual(reply.actor, actor)
  assert.ok(reply.prompt.includes('试玩会话 ID：' + B) && reply.prompt.includes(report))
  assert.match(reply.prompt, /只修改当前目录内的本作源码/)
  assert.match(note(reply), /同作改版副本/)
  assert.deepEqual(reply.review, {url: link, record: join(dir, 'blind', result.id, 'review.jsonl')})
  // Checked as a same-game revision. Nothing is published and the signed build is untouched.
  assert.deepEqual(checks, ['improved'])
  assert.equal(r.phase, 'checked')
  assert.equal(result.outcome, 'checked')
  assert.equal(result.next, 'npm run -s revise -- game_1217_0001 --publish')
  assert.equal(result.revision.candidate, digestSource(work))
  assert.equal(result.thread, B)
  assert.equal(readFileSync(result.report!, 'utf8'), report)
  assert.equal(readFileSync(result.reply!, 'utf8'), 'ok')
  assert.equal(digestSource(cur), base.digest)
  assert.deepEqual(readGame(dir).current, base)
  assert.deepEqual(blindStatus(dir), result)
})

test('when the original session changes nothing, the copy it was given is withdrawn', async t => {
  const {dir, checks, deps} = signed(t)
  const {engine} = sessions()
  const result = await blindExisting(dir, signal, noop, {engine, launch: launcher().launch, revise: deps()})
  assert.equal(result.outcome, 'unchanged')
  assert.equal(revisionState(dir)?.phase, 'cancelled')
  assert.deepEqual(checks, [])
})

test('a failed revision check goes back to the original session once, then stays for people to decide', async t => {
  {
    const {dir, checks, deps} = signed(t)
    let n = 0
    const {engine, calls} = sessions([{}], req => {
      if (req.phase === 'revise') writeFileSync(join(req.cwd, 'index.html'), n++ ? 'fixed' : 'broken')
    })
    const result = await blindExisting(dir, signal, noop, {engine, launch: launcher().launch,
      revise: deps(async cwd => {
        if (readFileSync(join(cwd, 'index.html'), 'utf8') === 'broken') throw new Error('首个核心操作回放未通过')
        return verified
      })})
    assert.deepEqual(calls.map(c => c.phase), ['blind', 'revise', 'revise'])
    assert.match(calls[2].prompt, /在本次改版范围内修复以下验收问题[\s\S]*首个核心操作回放未通过/)
    assert.equal(calls[2].resumed, false)
    assert.deepEqual(checks, ['broken', 'fixed'])
    assert.equal(result.outcome, 'checked')
    assert.ok(result.repair)
  }
  const {dir, deps} = signed(t)
  const {engine, calls} = sessions([{}], revisedBy('still broken'))
  const result = await blindExisting(dir, signal, noop, {engine, launch: launcher().launch,
    revise: deps(async () => { throw new Error('build failed') })})
  assert.equal(calls.length, 3)
  assert.equal(result.outcome, 'failed')
  assert.match(result.problem!, /返修后改版验收仍未通过：build failed/)
  assert.equal(revisionState(dir)?.phase, 'editing', '改动保留在副本里，交人工决定')
})

test('an interrupted standalone run continues where it stopped, without a second blind session', async t => {
  const {dir, deps} = signed(t)
  const game = launcher()
  const halt = new AbortController()
  const first = sessions([{}], req => {
    if (req.phase === 'revise') { writeFileSync(join(req.cwd, 'index.html'), 'half'); halt.abort(); throw new Error('任务已停止') }
  })
  await assert.rejects(blindExisting(dir, halt.signal, noop, {engine: first.engine, launch: game.launch, revise: deps()}), /任务已停止/)
  assert.equal(blindStatus(dir).outcome, 'pending')
  const later = sessions([], revisedBy('done'))
  const result = await blindExisting(dir, signal, noop, {engine: later.engine, launch: game.launch, revise: deps()})
  assert.deepEqual(later.calls.map(c => [c.phase, c.resumed]), [['revise', true]])
  assert.match(later.calls[0].prompt, /^本轮此前可能已部分执行[\s\S]*试玩会话 ID：bb000000/)
  assert.equal(game.launches.length, 1)
  assert.equal(result.outcome, 'checked')
  assert.equal(readdirSync(join(dir, 'blind')).length, 1)
})

test('a revision already in flight is played as it is and kept, whatever the reply', async t => {
  const {dir, deps} = signed(t)
  const prepared = await revise(dir, ['--plain'], signal, noop, deps())
  writeFileSync(join(prepared.work, 'index.html'), 'outer edit')
  const game = launcher()
  const {engine} = sessions()
  const result = await blindExisting(dir, signal, noop, {engine, launch: game.launch, revise: deps()})
  assert.equal(game.launches[0].source, prepared.work)
  assert.equal(readFileSync(join(game.launches[0].source, 'index.html'), 'utf8'), 'outer edit')
  assert.equal(result.outcome, 'unchanged')
  assert.equal(result.revision.id, revisionState(dir)!.id)
  assert.equal(revisionState(dir)?.phase, 'editing')
})

test('standalone blind play refuses before any session when there is nothing signed to play or a release is in flight', async t => {
  const {dir, g, deps} = signed(t)
  const {engine, calls} = sessions()
  const ready = readGame(dir)
  writeJSON(join(dir, 'game.json'), {...ready, current: undefined, status: 'integrating', run: {...ready.run, phase: 'integrate'}})
  await assert.rejects(blindExisting(dir, signal, noop, {engine, launch: launcher().launch, revise: deps()}), /还没有签收成品/)
  writeJSON(join(dir, 'game.json'), {...ready, threadId: undefined})
  await assert.rejects(blindExisting(dir, signal, noop, {engine, launch: launcher().launch, revise: deps()}), /缺少原制作会话/)
  writeJSON(join(dir, 'game.json'), ready)
  const r = await revise(dir, ['--plain'], signal, noop, deps())
  writeJSON(join(dir, 'revision.json'), {...revisionState(dir), phase: 'publishing'})
  await assert.rejects(blindExisting(dir, signal, noop, {engine, launch: launcher().launch, revise: deps()}), /改版正在发布/)
  assert.equal(calls.length, 0)
  assert.ok(r.work && g.gameId)
})

test('a signed game that cannot start is reported and its new copy withdrawn', async t => {
  const {dir, deps} = signed(t)
  const {engine, calls} = sessions()
  const result = await blindExisting(dir, signal, noop, {engine, launch: launcher(() => { throw new Error('预览服务已退出') }).launch, revise: deps()})
  assert.equal(calls.length, 0)
  assert.equal(result.outcome, 'skipped')
  assert.match(result.problem!, /游戏未能启动/)
  assert.equal(revisionState(dir)?.phase, 'cancelled')
})

// Through the CLI: status shows the production's blind result, blind --status the latest
// standalone run, and blind refuses an unsigned game before any session.
test('status and blind --status report where the blind report and reply are', {skip: process.platform === 'win32'}, async t => {
  const {g, dir, root} = production(t)
  await runTurns(dir, g, signal, noop, sessions().engine, passed, launcher().launch)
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
  const none = cli('blind', g.gameId, '--status')
  assert.equal(none.status, 1)
  assert.match(none.stderr, /还没有单独盲玩记录/)
  const unsigned = create(root, link, actor, {id: 'other', blind: true})
  const refused = cli('blind', unsigned.gameId)
  assert.equal(refused.status, 1)
  assert.match(JSON.parse(refused.stdout).problem, /还没有签收成品/)
  assert.equal(cli('blind', g.gameId, '--publish').status, 1)
})
