import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { repo } from '../workshop/files.ts'
import { cleanEnv } from '../workshop/runtime.ts'
import { sandboxArgs, sessionEnv } from '../workshop/sandbox.ts'

// Optional: runs the real Codex macOS sandbox with the environment a writing turn
// gets. No model is called. Needs the Codex CLI and Playwright's Headless Shell.
const skip = process.env.CONTENT_RSI_V4_TEST_SANDBOX !== '1' ? '设置 CONTENT_RSI_V4_TEST_SANDBOX=1 运行'
  : process.platform !== 'darwin' && '只在 macOS 上运行'

const play = `import { createRequire } from 'node:module'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
const { chromium } = createRequire(${JSON.stringify(join(repo, 'package.json'))})('playwright')
const args = JSON.parse(process.argv[2])
const report = data => console.log('RESULT ' + JSON.stringify(data))
mkdirSync(process.env.npm_config_cache, {recursive: true})
writeFileSync(process.env.npm_config_cache + '/probe', 'ok')
let browser
try {
  browser = await chromium.launch({executablePath: process.env.PLAYWRIGHT_HEADLESS_SHELL, headless: true,
    args, timeout: 30000})
} catch (e) {
  report({launched: false, error: String(e.message).slice(0, 300)})
  process.exit(0)
}
const page = await browser.newPage({viewport: {width: 400, height: 650}, hasTouch: true, isMobile: true})
await page.setContent('<canvas width="200" height="200"></canvas><button style="font-size:40px">0</button>' +
  '<script>const gl=document.querySelector("canvas").getContext("webgl2");if(gl){gl.clearColor(1,0,0,1);gl.clear(gl.COLOR_BUFFER_BIT)}' +
  'window.webgl2=Boolean(gl);document.querySelector("button").addEventListener("click",e=>e.target.textContent++)</script>')
await page.tap('button')
await page.tap('button')
await page.screenshot({path: 'shot.png'})
report({launched: true, webgl2: await page.evaluate(() => window.webgl2), taps: await page.textContent('button'),
  shot: statSync('shot.png').size})
await browser.close()
`

test('a writing turn plays its build in the real Codex sandbox with the noted Headless Shell flags', {skip}, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-sandbox-')))
  try {
    const work = join(root, 'work')
    mkdirSync(work)
    writeFileSync(join(work, 'play.mjs'), play)
    const run = (args:string[]) => {
      const result = spawnSync('codex', ['sandbox', '-c', 'sandbox_mode="workspace-write"',
        '-c', 'sandbox_workspace_write.network_access=true', '--', process.execPath, 'play.mjs', JSON.stringify(args)], {
        cwd: work, encoding: 'utf8', timeout: 120000, env: {...cleanEnv(), ...sessionEnv(work)},
      })
      assert.ifError(result.error)
      const line = result.stdout.split('\n').find(l => l.startsWith('RESULT '))
      assert.ok(line, '沙箱内脚本没有结果：' + result.stderr.slice(-800))
      return JSON.parse(line.slice(7))
    }
    // The default multi-process mode must still crash, otherwise the sandbox did not apply.
    const multi = run([])
    assert.equal(multi.launched, false, '多进程模式未崩溃，沙箱可能未生效或已放宽，请复核调度说明')
    const single = run(sandboxArgs)
    assert.deepEqual({launched: single.launched, webgl2: single.webgl2, taps: single.taps}, {launched: true, webgl2: true, taps: '2'})
    assert.ok(single.shot > 1000)
    assert.ok(existsSync(join(work, '.npm', 'probe')), '会话工作目录内的 npm 缓存不可写')
  } finally { rmSync(root, {recursive: true, force: true}) }
})
