import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { dockPath } from '../release/loopit.ts'

const kit = resolve(process.argv[2] ?? join(homedir(), '.loopit-ops/toolkits/current'))
process.env.LOOPIT_SKILLS_ROOT = join(kit, 'skills')
delete process.env.LOOPIT_SKIP_DENO_CHECK
const { deployDock } = await import(pathToFileURL(join(kit, 'runtime/dist/localkit/local-publisher.js')).href)

test('Creator 在发送请求前能解析 Dock SDK，仍会拦截类型错误', async t => {
  t.diagnostic('Creator ' + JSON.parse(readFileSync(join(kit, 'runtime/package.json'), 'utf8')).version)
  const dir = mkdtempSync(join(tmpdir(), 'v4-dock-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // 和正式发布共用 SDK 缓存。每次重新下载容易超过 Creator 的 60 秒上限，误报成没通过。
  process.env.PATH = dockPath(dir).path
  mkdirSync(join(dir, 'backend/src'), { recursive: true })
  const env = {
    LOOPIT_USER_ID: 'mock', LOOPIT_TASK_ID: 'test', LOOPIT_PROJECT_ID: 'demo',
    SUPABASE_DEPLOY_URL: 'https://deploy.invalid/*', SUPABASE_FUNCTION_URL: 'https://dock.invalid/*',
  }
  const stopped = new Error('模拟请求，禁止上传')
  const check = (code: string) => {
    writeFileSync(join(dir, 'backend/src/handler.ts'), code)
    return deployDock(dir, env, async () => { throw stopped })
  }
  await assert.rejects(check('const wrong: number = "oops"'), /TS2322/)
  const valid = 'import "../../_shared/project_runtime.ts"\nimport "../../_shared/server_progress.ts"'
  await assert.rejects(check(valid), (error: unknown) => error === stopped)
})
