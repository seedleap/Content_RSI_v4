import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { audit, desktopHint, instructionInSource, verify } from '../workshop/check.ts'
import { installBase } from '../workshop/foundation.ts'
import { run, safeLine } from '../workshop/runtime.ts'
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
