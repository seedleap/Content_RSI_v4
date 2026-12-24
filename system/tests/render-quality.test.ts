// 底座的画面清晰度：渲染倍率取设备原生像素比并限定在 2 到 3，WebGL 一律开抗锯齿。
// 浏览器部分用与 three.js r187 构造方式相同的替身，在真实 Chrome 的不同像素比下核对。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'
import { chromium } from 'playwright'
import { clampRenderScale } from '../../method/foundation/1214/src/renderQuality.ts'

const base = join(import.meta.dirname, '../../method/foundation/1214')
const binary = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(existsSync) ?? ''
const skip = (!existsSync(binary) || process.platform === 'win32') && '需要本机 Chrome'

test('render scale keeps the native ratio between 2 and 3', () => {
  const cases:[number, number][] = [[1, 2], [1.5, 2], [2, 2], [2.625, 2.625], [2.75, 2.75], [3, 3], [3.5, 3], [4, 3], [0, 2], [NaN, 2]]
  for (const [native, scale] of cases) assert.equal(clampRenderScale(native), scale, String(native))
})

test('the entry loads render quality before anything else', () => {
  const main = readFileSync(join(base, 'src/main.tsx'), 'utf8')
  assert.match(main, /^(?:\/\/.*\n)*import '\.\/renderQuality'\n/, 'main.tsx 的第一条导入必须是 renderQuality')
  assert.match(readFileSync(join(base, 'src/App.tsx'), 'utf8'), /maxPixelRatio: MAX_RENDER_SCALE/)
})

const harness = `
class Three {
  constructor() {
    const canvas = document.createElement('canvas')
    this.isWebGLRenderer = true
    this.domElement = canvas
    const gl = canvas.getContext('webgl2', { antialias: false })
    let width = canvas.width, height = canvas.height, ratio = 1
    this.getContext = () => gl
    this.getPixelRatio = function () { return ratio }
    this.setPixelRatio = function (value) { if (value === undefined) return; ratio = value; this.setSize(width, height, false) }
    this.setSize = function (w, h, style = true) {
      width = w; height = h
      canvas.width = Math.floor(w * ratio); canvas.height = Math.floor(h * ratio)
      if (style) canvas.style.width = w + 'px'
    }
    this.setDrawingBufferSize = function (w, h, r) {
      width = w; height = h; ratio = r
      canvas.width = Math.floor(w * r); canvas.height = Math.floor(h * r)
    }
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve))
const out = { dpr: devicePixelRatio, scale: renderScale() }

const capped = new Three()
capped.setPixelRatio(Math.min(devicePixelRatio, 1.5))
capped.setSize(390, 844)
await settle()
out.capped = [capped.getPixelRatio(), capped.domElement.width, capped.domElement.height, capped.getContext().getContextAttributes().antialias]

const plain = new Three()
plain.setSize(300, 200)
await settle()
out.plain = [plain.getPixelRatio(), plain.domElement.width]
plain.setDrawingBufferSize(100, 50, 1)
out.buffer = [plain.getPixelRatio(), plain.domElement.width]
plain.setPixelRatio(4)
out.raised = plain.getPixelRatio()

const other = {}
other.setPixelRatio = 5
out.other = [other.setPixelRatio, Object.keys(other).join(','), ({}).setPixelRatio]
out.twoD = document.createElement('canvas').getContext('2d') instanceof CanvasRenderingContext2D
window.result = out
`

test('three.js renders at the clamped native ratio with antialiasing', {skip, timeout: 60000}, async t => {
  const source = readFileSync(join(base, 'src/renderQuality.ts'), 'utf8')
  const module = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020}}).outputText
  const browser = await chromium.launch({executablePath: binary})
  t.after(() => browser.close())
  for (const [native, scale] of [[1, 2], [2.625, 2.625], [3.5, 3]]) {
    const context = await browser.newContext({viewport: {width: 390, height: 844}, deviceScaleFactor: native, isMobile: true, hasTouch: true})
    const page = await context.newPage()
    const errors:string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await page.setContent(`<!doctype html><meta charset=utf-8><body style="margin:0"><script type="module">${module}\n${harness}</script>`)
    const out = await (await page.waitForFunction(() => (window as any).result, null, {timeout: 10000})).jsonValue()
    assert.deepEqual(errors, [])
    const label = '原生像素比 ' + native
    assert.equal(out.dpr, scale, label)
    assert.equal(out.scale, scale, label)
    assert.deepEqual(out.capped, [scale, Math.floor(390 * scale), Math.floor(844 * scale), true], label + ' three.js 封顶与关闭抗锯齿不生效')
    assert.deepEqual(out.plain, [scale, Math.floor(300 * scale)], label + ' three.js 未设像素比')
    assert.deepEqual(out.buffer, [scale, Math.floor(100 * scale)], label + ' setDrawingBufferSize')
    assert.equal(out.raised, scale, label + ' 不超过 3')
    assert.deepEqual(out.other, [5, 'setPixelRatio', undefined], label + ' 其他对象照常赋值')
    assert.equal(out.twoD, true)
    await context.close()
  }
})
