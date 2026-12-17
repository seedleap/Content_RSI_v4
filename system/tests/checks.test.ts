import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { audit, desktopHint, instructionInSource, verify } from '../workshop/check.ts'
import { PinnedFileError, installBase, pinnedFiles, restorePinned } from '../workshop/foundation.ts'
import { repo } from '../workshop/files.ts'
import { installedRoomCheck, roomIssues, verifyRoom } from '../workshop/roomCheck.ts'
import { SetupError, environmentFailure, run, safeLine } from '../workshop/runtime.ts'
import { writeProbe } from './probe.ts'

function fresh(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-check-'))
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  installBase(dir)
  return join(dir, 'loopit')
}

test('an untouched 1214 template fails before pnpm or a browser can start', async t => {
  const cwd = fresh(t)
  const log:string[] = []
  await assert.rejects(verify(cwd, new AbortController().signal, s => log.push(s)), /双端同步/)
  assert.deepEqual(log, [])
  writeProbe(cwd)
  audit(cwd)
  assert.throws(() => writeProbe(cwd), /空底座/)
  writeFileSync(join(cwd, 'server/shared/protocol.ts'), 'export type Input = never')
  assert.throws(() => audit(cwd), /空协议/)
})

test('missing release materials trigger repair before the game becomes immutable', t => {
  const cwd = fresh(t)
  writeProbe(cwd)
  const file = join(cwd,'release.en.json')
  rmSync(file)
  assert.throws(() => audit(cwd), /release.en.json/)
  writeFileSync(file, JSON.stringify({title:'Tap Together',description:'点击得分'}))
  assert.throws(() => audit(cwd), /英文/)
  rmSync(join(cwd,'README.md'))
  assert.throws(() => audit(cwd), /README.md/)
})

test('audit requires the live game events and the 1214 connection code', t => {
  const cwd = fresh(t)
  writeProbe(cwd)
  const game = join(cwd, 'src/Game.tsx')
  const source = readFileSync(game, 'utf8')
  writeFileSync(game, source.replace("game.firstAction('tap')", "void 0 // game.firstAction('tap')"))
  assert.throws(() => audit(cwd), /firstAction/)
  writeFileSync(game, source.replace('ready: true', 'ready: false'))
  assert.throws(() => audit(cwd), /未就绪/)
  writeFileSync(game, source)
  rmSync(join(cwd, 'src/continuity.ts'))
  assert.throws(() => audit(cwd), /1214 底座缺少/)
})

test('a game must retain the multiplayer and cloud save files from the foundation',t=>{
  for(const part of ['src/presence.ts','server/presence.ts','server/shared/pose.ts','server/capacity.test.ts',
    'backend/src/handler.ts','backend/dock.indexes.json','server/cloudSave.ts']){
    const cwd=fresh(t)
    writeProbe(cwd)
    rmSync(join(cwd,part))
    assert.throws(()=>audit(cwd),/1214 底座缺少/)
  }
})

test('desktop hints in multiple languages are rejected, touch controls are allowed', () => {
  for (const hint of ['W/A/S/D', 'Press spacebar', '鼠标', 'Teclado', 'ratón', 'Tombol panah']) {
    assert.match(hint, desktopHint)
  }
  assert.match("const instructions = 'Use WASD to move'", instructionInSource)
  assert.doesNotMatch("if (event.key === 'a') move()", instructionInSource)
  assert.doesNotMatch('触摸屏幕 · Tap to start', desktopHint)
})

test('process cancellation terminates a running worker, logs redact credentials', async () => {
  const control = new AbortController()
  const child = run(process.execPath, ['-e', "console.log('started');setInterval(() => {}, 1000)"],
    tmpdir(), control.signal, line => {
      if (line === 'started') control.abort()
    }, { timeout:5000 })
  await assert.rejects(child, /任务已停止/)
  assert.doesNotMatch(safeLine('token=abc123 https://example.com/?code=private'), /abc123|private/)
})

test('foundation files the creator must keep are compared byte for byte and restored for the repair', t => {
  const cwd = fresh(t)
  writeProbe(cwd)
  audit(cwd)
  // A dropped seat event, a removed save write branch and a renamed save index all used to pass.
  const edits:[string,string,string][] = [
    ['src/events.ts', "emit('room_joined', 'room', { rid: s.roomId })", 'void 0'],
    ['backend/src/handler.ts', "context.path === '/api/base/save' && request.method === 'POST'", "context.path === '/api/base/save' && request.method === 'PUT'"],
    ['backend/dock.indexes.json', 'base_score_v1', 'base_score_v2'],
  ]
  for (const [file, from, to] of edits) {
    const path = join(cwd, file), before = readFileSync(path, 'utf8')
    assert.ok(before.includes(from), file)
    writeFileSync(path, before.replace(from, to))
  }
  rmSync(join(cwd, 'server/room/persist.ts'))
  const game = readFileSync(join(cwd, 'src/Game.tsx'), 'utf8')
  let error:unknown
  try { audit(cwd) } catch (e) { error = e }
  assert.ok(error instanceof PinnedFileError)
  const files = [...edits.map(([file]) => file), 'server/room/persist.ts'].sort()
  assert.deepEqual([...error.files].sort(), files)
  assert.match(error.message, /1214 底座缺少或改动了/)
  assert.deepEqual(restorePinned(cwd, [...error.files, 'src/Game.tsx']).sort(), files)
  assert.equal(readFileSync(join(cwd, 'src/Game.tsx'), 'utf8'), game)
  audit(cwd)
})

test('the pinned list matches the foundation and INTEGRATION.md and covers both RoomKits', () => {
  const base = join(repo, 'method/foundation/1214')
  const doc = readFileSync(join(base, 'INTEGRATION.md'), 'utf8')
  for (const file of pinnedFiles) {
    assert.ok(existsSync(join(base, file)), file)
    if (!/^(src|server)\/room\//.test(file)) assert.ok(doc.includes(basename(file)), file)
  }
  for (const dir of ['src/room', 'server/room'])
    for (const file of readdirSync(join(base, dir))) assert.ok(pinnedFiles.includes(dir + '/' + file), dir + '/' + file)
  for (const file of ['src/Game.tsx', 'src/view.ts', 'src/App.tsx', 'server/rules.ts', 'server/shared/protocol.ts'])
    assert.ok(!pinnedFiles.includes(file), file)
})

function roomTool(t:TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-room-tool-')))
  const env = {...process.env}
  t.after(() => {
    process.env = env
    rmSync(dir, { recursive:true, force:true })
  })
  const work = join(dir, 'game & demo')
  mkdirSync(work)
  const use = (name:string, body:string) => {
    const script = join(dir, name + '.mjs')
    writeFileSync(script, body)
    process.env.CONTENT_RSI_V4_ROOM_CHECK = script
    return script
  }
  return { dir, work, use }
}

test('the official room check must state a pass and reports only rule names and source locations', async t => {
  const { work, use } = roomTool(t)
  const signal = new AbortController().signal
  const log:string[] = []
  use('room check (official) & pass', `import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
const args = process.argv.slice(2)
assert.equal(args[0], '--workspace')
assert.equal(args[1], realpathSync(process.cwd()))
assert.equal(process.env.CI, 'true')
console.log('TWO-PLAYER CHECK PASSED')`)
  await verifyRoom(work, signal, s => log.push(s))
  assert.match(log.at(-1)!, /官方房间检查通过/)

  use('issues', `console.error('[room_set_interval] server/rules.ts:25 token=private-value')
console.error('[saver_missing_flush] server/secret/key.ts:9')
console.log('TWO-PLAYER CHECK FAILED')
process.exit(1)`)
  const failed = await verifyRoom(work, signal, () => {}).catch(e => e)
  assert.ok(!(failed instanceof SetupError))
  assert.match(failed.message, /\[room_set_interval\] server\/rules\.ts:25 /)
  assert.match(failed.message, /\[saver_missing_flush\] 未能确认/)
  assert.doesNotMatch(failed.message, /private-value|secret/)

  use('crash', `console.error('unexpected'); process.exit(3)`)
  const crashed = await verifyRoom(work, signal, () => {}).catch(e => e)
  assert.ok(!(crashed instanceof SetupError))
  assert.match(crashed.message, /room_check_failed/)

  // A clean exit without a verdict means the toolkit does not match. The game keeps its repair.
  use('silent', `console.log('nothing to report')`)
  await assert.rejects(verifyRoom(work, signal, () => {}), SetupError)

  writeFileSync(join(work, 'check-room.mjs'), "console.log('TWO-PLAYER CHECK PASSED')")
  process.env.CONTENT_RSI_V4_ROOM_CHECK = join(work, 'check-room.mjs')
  await assert.rejects(verifyRoom(work, signal, () => {}), SetupError)
})

test('the room check comes from the toolkit or an absolute override, and missing tools are setup errors', t => {
  const { dir } = roomTool(t)
  const toolkit = join(dir, 'toolkit')
  const script = join(toolkit, 'skills/loopit-game-colyseus/scripts/check-room.mjs')
  mkdirSync(join(toolkit, 'runtime/bin'), { recursive:true })
  mkdirSync(join(script, '..'), { recursive:true })
  writeFileSync(join(toolkit, 'runtime/bin/launch-loopit'), '')
  writeFileSync(script, '')
  delete process.env.CONTENT_RSI_V4_ROOM_CHECK
  process.env.CONTENT_RSI_V4_LOOPIT_BIN = join(toolkit, 'runtime/bin/launch-loopit')
  assert.equal(installedRoomCheck(), script)
  for (const override of ['relative/check-room.mjs', join(dir, 'missing.mjs')]) {
    process.env.CONTENT_RSI_V4_ROOM_CHECK = override
    assert.throws(() => installedRoomCheck(), SetupError)
  }
  delete process.env.CONTENT_RSI_V4_ROOM_CHECK
  process.env.CONTENT_RSI_V4_LOOPIT_BIN = join(dir, 'no-such-loopit')
  assert.throws(() => installedRoomCheck(), /CONTENT_RSI_V4_ROOM_CHECK/)
})

test('only local tool and resource failures are classified as environment problems', () => {
  assert.ok(environmentFailure(new SetupError('tool')))
  assert.ok(environmentFailure(Object.assign(new Error('disk'), { code:'ENOSPC' })))
  assert.ok(environmentFailure(Object.assign(new Error('spawn pnpm ENOENT'), { code:'ENOENT', syscall:'spawn pnpm' })))
  assert.ok(environmentFailure(new Error("browserType.launch: Chromium distribution 'chrome' is not found")))
  assert.ok(!environmentFailure(Object.assign(new Error('missing file'), { code:'ENOENT', syscall:'open' })))
  assert.ok(!environmentFailure(new Error('error TS2304: Cannot find name')))
  assert.deepEqual(roomIssues('TWO-PLAYER CHECK PASSED'), [])
  assert.equal(roomIssues('DB pressure gate failed')[0].code, 'db_pressure_failed')
})
