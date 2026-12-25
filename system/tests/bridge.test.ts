// 分享的兜底规则。平台 Runtime 用替身代替，不需要安装依赖，也不会调用 App。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { pinnedFiles, base } from '../workshop/foundation.ts'

const runtime = {open:async () => {}, url:'https://share.example/game/1' as string|null, copy:true, copied:[] as string[]}
Object.assign(globalThis, {__bridgeRuntime:runtime})
registerHooks({resolve(specifier, context, next) {
  if (specifier !== '@seedleap/loopit-runtime') return next(specifier, context)
  return {shortCircuit:true, url:'data:text/javascript,' + encodeURIComponent(`const r = globalThis.__bridgeRuntime
    export const openGameSharePanel = () => r.open(), getCurrentProjectShareUrl = () => r.url
    export const copyText = async text => { r.copied.push(text); return r.copy }`)}
}})
const {shareGame} = await import(pathToFileURL(join(base, 'src/bridge.ts')).href)
const fail = (code?:string, reason?:string) => async () => { throw Object.assign(new Error('x'), {code, ...(reason ? {details:{reason}} : {})}) }

test('sharing opens the app panel, and copies the link only where the panel does not exist', async () => {
  assert.equal(await shareGame(), 'opened')
  assert.deepEqual(runtime.copied, [])
  // 旧 App、旧原生包和浏览器没有面板。
  for (const [code, reason] of [['UNKNOWN_ACTION'], ['UNKNOWN_MODULE'], ['VERSION_MISMATCH'], ['NO_BRIDGE_VERSION'], ['NOT_SUPPORTED', 'unsupported_native'], ['NOT_AVAILABLE']]) {
    runtime.open = fail(code, reason)
    assert.equal(await shareGame(), 'copied', code)
    assert.equal(runtime.copied.splice(0).join(), runtime.url)
  }
  // App 能打开但这次没打开：游客登录、别的面板开着、作品不可分享、取消、超时。
  for (const [code, reason] of [['PERMISSION_DENIED', 'unauthenticated'], ['NOT_AVAILABLE', 'action_in_progress'], ['NOT_AVAILABLE', 'project_not_shareable'], ['CANCELLED'], ['TIMEOUT'], []]) {
    runtime.open = fail(code, reason)
    assert.equal(await shareGame(), 'none', code)
  }
  assert.deepEqual(runtime.copied, [])
  runtime.open = fail('NOT_AVAILABLE')
  runtime.copy = false
  assert.equal(await shareGame(), 'none')
  runtime.url = null
  runtime.copied = []
  assert.equal(await shareGame(), 'none')
  assert.deepEqual(runtime.copied, [])
})

test('app abilities stay opt-in: nothing in the foundation uses them, and the guide is linked', () => {
  const read = (file:string) => readFileSync(join(base, file), 'utf8')
  for (const file of ['src/App.tsx', 'src/Game.tsx', 'src/main.tsx', 'src/useSession.ts', 'src/loopitLayout.ts'])
    assert.doesNotMatch(read(file), /from '\.\/bridge'|requestOnInteraction|useCamera|useMicrophone|useGyroscope/, file)
  assert.ok(!pinnedFiles.includes('src/bridge.ts'))
  assert.ok(read('INTEGRATION.md').includes('(guides/bridge.md)'))
})
