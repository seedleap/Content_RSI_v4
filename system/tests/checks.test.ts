import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { audit, shareVerdict, verify, verifyShare, verifyShop } from '../workshop/check.ts'
import { installBase, pinnedFiles, restorePinned } from '../workshop/foundation.ts'
import { repo, sha } from '../workshop/files.ts'
import { RoomCheckError, installedRoomCheck, roomIssues, verifyRoom } from '../workshop/roomCheck.ts'
import { SetupError, environmentFailure, isLate, run, safeLine } from '../workshop/runtime.ts'
import { writeProbe } from './probe.ts'

function fresh(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-check-'))
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  installBase(dir)
  return join(dir, 'loopit')
}

test('an untouched 1214 template fails on its missing release materials before pnpm or a browser can start', async t => {
  const cwd = fresh(t)
  const log:string[] = []
  await assert.rejects(verify(cwd, new AbortController().signal, s => log.push(s)), /README\.md/)
  assert.deepEqual(log, [])
  writeProbe(cwd)
  audit(cwd)
  assert.throws(() => writeProbe(cwd), /空底座/)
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

// Gameplay, wording, controls and how the session writes its tests are left to the creator.
test('audit checks only the pinned foundation, the release materials and the standard build entry', t => {
  const cwd = fresh(t)
  writeProbe(cwd)
  const game = join(cwd, 'src/Game.tsx')
  writeFileSync(game, readFileSync(game, 'utf8')
    .replace("game.milestone('pair')", 'void 0')
    .replace('data-lp-core="tap"', 'data-hint="Use WASD or the arrow keys, click with the mouse"'))
  rmSync(join(cwd, 'server/probe.test.ts'))
  audit(cwd)
  const manifest = join(cwd, 'package.json'), original = readFileSync(manifest, 'utf8')
  writeFileSync(manifest, original.replace('&& pnpm test ', '&& '))
  assert.throws(() => audit(cwd), /构建与测试入口/)
  writeFileSync(manifest, original)
  for (const part of ['src/continuity.ts','src/presence.ts','server/presence.ts','server/shared/pose.ts',
    'backend/src/handler.ts','backend/dock.indexes.json','server/cloudSave.ts']) {
    const file = join(cwd, part), body = readFileSync(file)
    rmSync(file)
    assert.throws(() => audit(cwd), /1214 底座缺少或改动了/, part)
    writeFileSync(file, body)
  }
  audit(cwd)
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

test('changed foundation files are compared byte for byte and restored in place, never outside the copy', t => {
  const cwd = fresh(t)
  writeProbe(cwd)
  assert.deepEqual(restorePinned(cwd), [])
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
  // A link in place of a pinned file is replaced, its target outside the copy stays untouched.
  const outside = join(cwd, '..', 'outside.ts')
  writeFileSync(outside, 'outside')
  rmSync(join(cwd, 'src/presence.ts'))
  symlinkSync(outside, join(cwd, 'src/presence.ts'))
  const game = readFileSync(join(cwd, 'src/Game.tsx'), 'utf8')
  assert.throws(() => audit(cwd), /1214 底座缺少或改动了/)
  const files = [...edits.map(([file]) => file), 'server/room/persist.ts', 'src/presence.ts'].sort()
  assert.deepEqual(restorePinned(cwd).sort(), files)
  assert.equal(readFileSync(outside, 'utf8'), 'outside')
  assert.ok(lstatSync(join(cwd, 'src/presence.ts')).isFile())
  assert.equal(readFileSync(join(cwd, 'src/Game.tsx'), 'utf8'), game)
  audit(cwd)
  // A linked folder is never followed.
  rmSync(join(cwd, 'server/room'), { recursive:true })
  mkdirSync(join(cwd, '..', 'elsewhere'))
  symlinkSync(join(cwd, '..', 'elsewhere'), join(cwd, 'server/room'))
  assert.throws(() => restorePinned(cwd), /server\/room 被替换/)
  assert.deepEqual(readdirSync(join(cwd, '..', 'elsewhere')), [])
})

test('each game sets its own room size: nothing in the foundation or its guide fixes or checks a number', t => {
  const cwd = fresh(t), rules = join(cwd, 'server/rules.ts'), body = readFileSync(rules, 'utf8')
  writeProbe(cwd)
  for (const size of ['1', '3', '40']) {
    writeFileSync(rules, body.replace('maxPlayers: 255,', 'maxPlayers: ' + size + ','))
    assert.ok(readFileSync(rules, 'utf8').includes('maxPlayers: ' + size + ','))
    audit(cwd)
  }
  assert.ok(!existsSync(join(cwd, 'server/capacity.test.ts')))
  for (const file of [join(cwd, 'INTEGRATION.md'), ...['create', 'integrate', 'merged'].map(name => join(repo, 'method/prompts', name + '.md'))])
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\d+ 人|\d+ 个(座位|独立客户端)|\d+[- ](?:players?|people|persons?|seats?|clients?)\b|MAX_PLAYERS_PER_ROOM/i, file)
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

// 昵称、连接和房间都用平台原版。升级时整套替换，同时改这里的摘要和 README 里的版本。
test('both RoomKits are the platform originals shipped with Creator 0.2.19', () => {
  const base = join(repo, 'method/foundation/1214')
  const rows = ['server/room', 'src/room'].flatMap(dir => readdirSync(join(base, dir)).sort()
    .map(file => dir + '/' + file + ' ' + sha(readFileSync(join(base, dir, file)))))
  assert.equal(sha(rows.join('\n')), '54ea193111370b04132f2dada38de422b12993298c1f63267ce261cd6f8511e4')
})

test('INTEGRATION.md points to the shop and experiment guides instead of repeating them', () => {
  const base = join(repo, 'method/foundation/1214')
  const doc = readFileSync(join(base, 'INTEGRATION.md'), 'utf8')
  for (const [file, detail] of [['guides/commerce.md', 'withCommerce'], ['guides/experiment.md', 'nativeTrialData']]) {
    assert.ok(doc.includes('](' + file + ')'), file)
    assert.ok(readFileSync(join(base, file), 'utf8').includes(detail), detail)
    assert.ok(!doc.includes(detail), detail)
  }
  assert.doesNotMatch(doc, /data-lp-(stick|action|single)/)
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

test('a failed room check hands the repair redacted errors, game stack frames and source lines', async t => {
  const { dir, work, use } = roomTool(t)
  const signal = new AbortController().signal
  mkdirSync(join(work, 'server'))
  writeFileSync(join(work, 'server/game.ts'), 'export class Game {\n  onJoin(client) {\n    this.players.get(client.id).seat = 1\n  }\n}\n')
  writeFileSync(join(work, 'vite.config.ts'), 'export default {}\n')
  const root = realpathSync(work)
  use('stack', `const root = ${JSON.stringify(root)}
console.error("TypeError: Cannot set properties of undefined (setting 'seat') token=private-value")
console.error('    at Game.onJoin (' + root + '/server/game.ts:3:35)')
console.error('    at Room._onJoin (' + root + '/node_modules/@colyseus/core/build/Room.js:500:12)')
console.error('    at file://' + ${JSON.stringify(dir)} + '/toolkit/vite.config.ts:9:1')
console.error('    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)')
console.error('    at Game.onJoin (' + root + '/server/game.ts:3:35)')
console.error('Error: client B could not read /Users/someone/.loopit/profile.json')
console.log('seat ready')
console.log('TWO-PLAYER CHECK FAILED')
process.exit(1)`)
  const failed = await verifyRoom(work, signal, () => {}).catch(e => e)
  assert.ok(failed instanceof RoomCheckError)
  assert.match(failed.message, /^Loopit 官方房间检查未通过。\[room_check_failed\]/)
  assert.equal(failed.detail, [
    "TypeError: Cannot set properties of undefined (setting 'seat') token [已隐藏]",
    '  at Game.onJoin (server/game.ts:3:35)',
    '    > 3 | this.players.get(client.id).seat = 1',
    'Error: client B could not read …/profile.json',
    'TWO-PLAYER CHECK FAILED',
    '  （省略 3 条依赖或运行时内部的调用）',
  ].join('\n'))
  for (const hidden of [root, dir, '/Users/someone', 'private-value', 'node_modules', 'seat ready'])
    assert.ok(!failed.detail.includes(hidden), hidden)

  // Rule findings keep their summary and also hand over the located source line.
  use('rule', `console.error('[room_set_interval] server/game.ts:2 setInterval in room')
console.log('TWO-PLAYER CHECK FAILED')
process.exit(1)`)
  const rule = await verifyRoom(work, signal, () => {}).catch(e => e)
  assert.match(rule.message, /\[room_set_interval\] server\/game\.ts:2 /)
  assert.match(rule.detail, /^\[room_set_interval\] server\/game\.ts:2 setInterval in room\n    > 2 \| onJoin\(client\) \{/)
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

test('a command that runs out of time is marked late, an ordinary failure is not', async () => {
  const signal = new AbortController().signal
  const seen = async (code:string, timeout:number) => run(process.execPath, ['-e', code], tmpdir(), signal, () => {}, { timeout }).then(() => undefined, e => e)
  const [slow, broken] = await Promise.all([seen('setInterval(() => {}, 1000)', 300), seen('process.exit(3)', 20000)])
  assert.match(slow.message, /执行超时/)
  assert.ok(isLate(slow) && !environmentFailure(slow))
  assert.match(broken.message, /退出 3/)
  assert.ok(!isLate(broken))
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

test('a shop is only signed off by the workshop’s own suite, and the copy cannot replace or skip it', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-shop-gate-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  for (const dir of ['qa/suites', 'server', 'public']) mkdirSync(join(cwd, dir), {recursive:true})
  const gate = () => verifyShop(cwd, new AbortController().signal, () => {})
  writeFileSync(join(cwd, 'qa/run.mjs'), "console.log('shop 通过（1 秒）')")
  writeFileSync(join(cwd, 'qa/suites/shop.mjs'), 'export default async () => {}')
  writeFileSync(join(cwd, 'server/dev.mjs'), 'process.exit(1)')
  // Without a catalogue there is no shop to check, so nothing is reported as passed.
  await assert.rejects(gate(), /退出 1/)
  writeFileSync(join(cwd, 'public/commerce.json'), '{}')
  writeFileSync(join(cwd, 'qa/game.mjs'), "export default { skip: { shop: '不想测' } }")
  await assert.rejects(gate(), /内购自测未通过.*shop 跳过：不想测/)
  writeFileSync(join(cwd, 'qa/game.mjs'), 'export default {}')
  await assert.rejects(gate(), /内购自测未通过.*本机房间已退出/)
})

test('the guest share check accepts only an explicit pass, and a new game must describe its interaction', async t => {
  shareVerdict('share 通过（9 秒）')
  assert.throws(() => shareVerdict('share 跳过：不想测'), /不能公开.*跳过/)
  assert.throws(() => shareVerdict(''), /不能公开/)
  const verdict = (line:string) => { try { shareVerdict(line) } catch (e) { return e } }
  assert.ok(isLate(verdict('share 未通过：第一位玩家没登录，从分享页打不开正式局：50 秒内没有进入正式局')))
  assert.ok(!isLate(verdict('share 未通过：第一位玩家已进正式局，但画面只有一种颜色')))
  const quiet = 'share 通过（9 秒） 未提供 together，没有核对同房互动'
  assert.throws(() => shareVerdict(quiet), /qa\/game\.mjs 写 together/)
  // A build that can no longer be edited, or a rollback, is not asked for a new hook.
  shareVerdict(quiet, false)
  // The workshop runs its own suite on the copy. The copy cannot replace it with an easier one.
  const cwd = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-share-gate-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  mkdirSync(join(cwd, 'qa/suites'), {recursive:true})
  mkdirSync(join(cwd, 'server'))
  writeFileSync(join(cwd, 'qa/run.mjs'), "console.log('share 通过（1 秒）')")
  writeFileSync(join(cwd, 'qa/suites/share.mjs'), 'export default async () => {}')
  writeFileSync(join(cwd, 'qa/game.mjs'), "export default { skip: { share: '不想测' } }")
  writeFileSync(join(cwd, 'server/dev.mjs'), 'process.exit(1)')
  await assert.rejects(verifyShare(cwd, new AbortController().signal, () => {}), /不能公开.*share 跳过：不想测/)
  writeFileSync(join(cwd, 'qa/game.mjs'), 'export default {}')
  await assert.rejects(verifyShare(cwd, new AbortController().signal, () => {}), /不能公开.*本机房间已退出/)
})

test('a game is restored to its own kept foundation, and a file that foundation never had is left out', t => {
  const cwd = fresh(t), own = join(fresh(t), '..', 'loopit')
  writeFileSync(join(own, 'src/commerce.ts'), '// older')
  for (const dir of [own, cwd]) rmSync(join(dir, 'qa/suites/shop.mjs'))
  assert.deepEqual(restorePinned(cwd, own), ['src/commerce.ts'])
  assert.equal(readFileSync(join(cwd, 'src/commerce.ts'), 'utf8'), '// older')
  assert.ok(!existsSync(join(cwd, 'qa/suites/shop.mjs')))
  assert.deepEqual(restorePinned(cwd, own), [])
  writeProbe(cwd)
  audit(cwd, own)
  assert.throws(() => audit(cwd), /1214 底座缺少或改动了/)
})
