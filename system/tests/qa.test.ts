import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { digestSource, repo } from '../workshop/files.ts'
import { installBase, pinnedFiles } from '../workshop/foundation.ts'
import { acceptanceViewport } from '../workshop/touch.ts'

// 底座自带的通用自测套件。这里只核对不需要浏览器的部分，套件本身在 test:workflow 里对样例实跑。
const generic = ['core', 'room', 'share', 'full', 'offline', 'layout']
// 只在作品有商品表时列出。
const optional = 'shop'
const hooks = ['loop', 'practice', 'ledger', 'together', 'screens', 'dom', 'shop', 'short', 'skip']
function installed(t:TestContext) {
  const work = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-qa test-'))
  t.after(() => rmSync(work, {recursive:true, force:true}))
  installBase(work)
  return join(work, 'loopit')
}
const run = (cwd:string, ...args:string[]) => spawnSync(process.execPath, ['qa/run.mjs', ...args], {cwd, encoding:'utf8'})

test('every integration starts with the generic suites, their runner and the same Playwright as the workshop', t => {
  const base = installed(t)
  assert.deepEqual(readdirSync(join(base, 'qa')).sort(), ['game.mjs', 'kit.mjs', 'run.mjs', 'share-host.mjs', 'suites'])
  assert.deepEqual(readdirSync(join(base, 'qa/suites')).sort(), [...generic, optional].map(name => name + '.mjs').sort())
  const manifest = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'))
  const workshop = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  assert.equal(manifest.scripts.qa, 'node qa/run.mjs')
  assert.equal(manifest.devDependencies.playwright, workshop.dependencies.playwright)
  assert.match(readFileSync(join(base, 'pnpm-lock.yaml'), 'utf8'), new RegExp('playwright@' + workshop.dependencies.playwright.replaceAll('.', '\\.') + ':'))
})

test('INTEGRATION.md names every suite, every hook and where a game adds its own checks', () => {
  const doc = readFileSync(join(repo, 'method/foundation/1214/INTEGRATION.md'), 'utf8')
  const section = doc.slice(doc.indexOf('## 本机自测套件'), doc.indexOf('## 验收'))
  assert.ok(section.length > 0)
  for (const name of [...generic, ...hooks]) assert.ok(section.includes('`' + name + '`'), name)
  for (const part of ['pnpm -s qa', 'qa/game.mjs', 'qa/own/', '.screenshots/qa/', 'LP_QA_BROWSER', 'LP_QA_TIMEOUT', 'LP_QA_LANGUAGES']) assert.ok(section.includes(part), part)
  // 模板里列出的钩子与文档一致，避免两边各写一套。
  const template = readFileSync(join(repo, 'method/foundation/1214/qa/game.mjs'), 'utf8')
  for (const name of hooks) assert.match(template, new RegExp('^  // (?:async )?' + name + '\\b', 'm'), name)
})

test('the hooks template is empty, so a new integration runs only the generic checks', async () => {
  const template = await import(pathToFileURL(join(repo, 'method/foundation/1214/qa/game.mjs')).href)
  assert.deepEqual(template.default, {})
})

test('the runner lists generic suites first, then the game’s own, without installed dependencies', t => {
  const base = installed(t)
  const listed = run(base, '--list')
  assert.equal(listed.status, 0, listed.stderr)
  assert.deepEqual(listed.stdout.trim().split('\n'), generic)
  writeFileSync(join(base, 'public/commerce.json'), '{}')
  assert.deepEqual(run(base, '--list').stdout.trim().split('\n'), [...generic, optional])
  rmSync(join(base, 'public/commerce.json'))
  mkdirSync(join(base, 'qa/own'))
  writeFileSync(join(base, 'qa/own/cards.mjs'), 'export default async kit => {}\n')
  assert.deepEqual(run(base, '--list').stdout.trim().split('\n'), [...generic, 'cards'])
  const unknown = run(base, 'nope')
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /没有这个套件：nope。可用：core、room、share、full、offline、layout、cards/)
  // 自写套件不能顶替通用套件。
  writeFileSync(join(base, 'qa/own/room.mjs'), 'export default async kit => {}\n')
  const clash = run(base, '--list')
  assert.equal(clash.status, 1)
  assert.match(clash.stderr, /qa\/own\/room\.mjs 与通用套件同名/)
})

test('QA output never changes a sealed digest, and only the shop suite is pinned', t => {
  const base = installed(t)
  const before = digestSource(base)
  mkdirSync(join(base, '.screenshots/qa'), {recursive:true})
  writeFileSync(join(base, '.screenshots/qa/layout-400.jpg'), 'image')
  writeFileSync(join(base, '.screenshots/qa/core.log'), 'log')
  assert.equal(digestSource(base), before)
  // 自测工具不是验收证据：作品可以按玩法改写钩子和自写套件，工坊不会把它们放回原版。
  // 签收会跑 shop，所以只有它固定。
  assert.deepEqual(pinnedFiles.filter(file => file.startsWith('qa/')), ['qa/suites/shop.mjs'])
  writeFileSync(join(base, 'qa/game.mjs'), 'export default { dom: true }\n')
  assert.notEqual(digestSource(base), before)
})

test('a language filter keeps the fixed order and refuses anything unsupported', async () => {
  const kit = await import(pathToFileURL(join(repo, 'method/foundation/1214/qa/kit.mjs')).href)
  assert.equal(kit.chosenLanguages('').length, 15)
  assert.deepEqual(kit.chosenLanguages(''), kit.languages)
  // 主要语言走全部尺寸，必须都在支持范围内。
  assert.deepEqual(kit.mainLanguages, ['en-US', 'zh-CN', 'pt-BR', 'es-ES', 'id-ID'])
  assert.ok(kit.mainLanguages.every((language:string) => kit.languages.includes(language)))
  assert.deepEqual(kit.chosenLanguages('id-ID, en-US'), ['en-US', 'id-ID'])
  assert.throws(() => kit.chosenLanguages('en-US,ar-EG'), /LP_QA_LANGUAGES 只能是 .*收到 ar-EG/)
  assert.equal(kit.sheetColumns(10, 5), 5)
  assert.equal(kit.sheetColumns(3, 5), 3)
  assert.equal(kit.sheetColumns(4), 4)
})

test('the kit’s default phone is the workshop’s acceptance viewport, and the five layout sizes stay', async () => {
  const kit = await import(pathToFileURL(join(repo, 'method/foundation/1214/qa/kit.mjs')).href)
  assert.deepEqual(acceptanceViewport, {width:400, height:580})
  assert.deepEqual(kit.acceptance, [acceptanceViewport.width, acceptanceViewport.height])
  assert.deepEqual(kit.sizes, [[400, 580], [360, 640], [390, 844], [430, 932], [320, 568]])
  assert.equal(kit.sizes.at(-1), kit.smallest)
  const doc = readFileSync(join(repo, 'method/foundation/1214/INTEGRATION.md'), 'utf8')
  const size = acceptanceViewport.width + '×' + acceptanceViewport.height
  const part = (from:string, to:string) => doc.slice(doc.indexOf(from), doc.indexOf(to))
  assert.ok(part('## 首个核心操作回放', '## 实局埋点').includes('工坊签收前用 ' + size + ' 竖屏'))
  assert.ok(part('## 本机自测套件', '## 验收').includes('默认 ' + size))
  assert.ok(part('## 验收', '以下底座文件须与原版逐字节一致').includes('在 400×580、360×640、390×844、430×932、320×568 逐项检查卡片、沉浸首页和全屏'))
})
