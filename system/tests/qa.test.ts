import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import ts from 'typescript'
import { digestSource, repo } from '../workshop/files.ts'
import { installBase, pinnedFiles } from '../workshop/foundation.ts'
import { acceptanceViewport } from '../workshop/touch.ts'

// 底座自带的通用自测套件。这里只核对不需要浏览器的部分，套件本身在 test:workflow 里对样例实跑。
const generic = ['core', 'room', 'share', 'full', 'offline', 'layout', 'pace']
// 只在作品有商品表时列出。
const optional = 'shop'
const hooks = ['loop', 'practice', 'ledger', 'together', 'screens', 'dom', 'move', 'shop', 'short', 'skip']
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
  assert.match(unknown.stderr, /没有这个套件：nope。可用：core、room、share、full、offline、layout、pace、cards/)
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

// 按每档刷新率回放一段匀速移动。step 为模拟步长，draw 决定画出来的位置取哪一刻。
type Frame = {world?:number[], screen?:number[]}
type Verdict = {hz:number, checked:boolean, ms?:number, px?:number, issue?:string}
async function paceSuite() {
  return await import(pathToFileURL(join(repo, 'method/foundation/1214/qa/suites/pace.mjs')).href) as
    {rates:number[], judge:(frames:Frame[], hz:number) => Verdict, report:(results:Verdict[]) => string[], tapped:(source:string) => string}
}
const step = 1 / 60
function walk(hz:number, frame:(time:number, stepped:number, i:number) => Frame) {
  // 余量从半步开始。从零开始时 60Hz 正好卡在步长边界上，取整误差会让它时走时停，那是另一种情形。
  let left = step / 2, stepped = 0
  return Array.from({length:Math.round(hz * 1.2)}, (_, i) => {
    // 和浏览器一样，帧时刻只精确到 0.1 毫秒。
    const at = (n:number) => Math.round(n * 10000 / hz) / 10000
    left += at(i + 1) - at(i)
    while (left >= step) { left -= step; stepped += step }
    return frame(at(i + 1), stepped, i)
  })
}

test('pace flags a fixed step drawn without interpolation at the rates where it stutters, and nothing else', async () => {
  const {rates, judge} = await paceSuite()
  const issues = (frame:(time:number, stepped:number, i:number) => Frame) => rates.filter(hz => judge(walk(hz, frame), hz).issue)
  assert.deepEqual(rates, [30, 45, 60, 90, 120])
  // 世界坐标的单位各作不同，结论按时间算，与单位无关。
  for (const unit of [.001, 6, 300]) {
    assert.deepEqual(issues((_, stepped) => ({world:[stepped * unit, 0, 0]})), [45, 90, 120])
    assert.deepEqual(issues(time => ({world:[time * unit, 0, 0]})), [])
  }
  const bad = judge(walk(120, (_, stepped) => ({world:[stepped * 6, 0, 0]})), 120)
  assert.ok(bad.ms! > 14 && bad.ms! < 22, String(bad.ms))
})

test('pace does not mistake turning, bobbing, starting, bumps or whole-pixel drawing for uneven movement', async () => {
  const {rates, judge} = await paceSuite()
  for (const hz of rates) {
    const passes = (name:string, frame:(time:number, stepped:number, i:number) => Frame) => {
      const verdict = judge(walk(hz, frame), hz)
      assert.ok(verdict.checked && !verdict.issue, name + ' ' + JSON.stringify(verdict))
    }
    passes('转弯', t => ({world:[Math.sin(t * 3) * 2, 0, Math.cos(t * 3) * 2]}))
    passes('起伏', t => ({world:[t * 6, Math.abs(Math.sin(t * 9)) * .1, 0]}))
    passes('加速', t => ({world:[t * t * 4, 0, 0]}))
    passes('撞一下再走', t => ({world:[t < .5 ? t * 6 : Math.max(3, t * 6 - .6), 0, 0]}))
    passes('取整到像素', t => ({world:[t * 200, 0, 0], screen:[Math.round(t * 200), 100]}))
    passes('发动机抖动', t => ({world:[t * 6, 0, 0], screen:[200, 100 + Math.sin(t * 47) * 2]}))
    passes('震屏一下', (t, _, i) => ({world:[t * 6, 0, 0], screen:[200 + (t > .5 && t < .6 ? (i % 2) * 8 : 0), 100]}))
  }
})

test('pace tells the character, the camera and the reported position apart, and never guesses without steady movement', async () => {
  const {judge, report, tapped} = await paceSuite()
  const at = (frame:(time:number, stepped:number, i:number) => Frame) => judge(walk(120, frame), 120)
  const character = at((t, stepped) => ({world:[stepped * 6, 0, 0], screen:[200 + (t - stepped) * 200, 100]}))
  const camera = at((t, stepped) => ({world:[t * 6, 0, 0], screen:[200 + (t - stepped) * 200, 100]}))
  const sent = at((t, stepped) => ({world:[stepped * 6, 0, 0], screen:[t * 200, 100]}))
  // 镜头牢牢跟着人物时，昵称在屏幕上不动，看不出是画面在顿还是只有上报的位置没插值。
  const either = at((_, stepped) => ({world:[stepped * 6, 0, 0], screen:[200, 100]}))
  assert.deepEqual([character.issue, camera.issue, sent.issue, either.issue], ['step', 'screen', 'sent', 'either'])
  assert.equal(at((_, stepped) => ({world:[stepped * 6, 0, 0]})).issue, 'either')
  // 没有上报世界坐标时看屏幕位置。
  assert.equal(at((_, stepped) => ({screen:[stepped * 200, 100]})).issue, 'step')
  for (const still of [at(() => ({})), at(() => ({world:[1, 2, 3]})), at(t => ({world:[Math.min(t, .2), 0, 0]}))]) assert.equal(still.checked, false)
  assert.match(report([character, camera, sent]).join('\n'), /^提醒：120Hz 下人物或昵称移动忽快忽慢，误差约 \d+ 毫秒.*插值.*\n提醒：120Hz 下人物走得匀，镜头或画面在抖.*\n提醒：120Hz 下自己画面是匀的/)
  assert.deepEqual(report([{hz:60, checked:true}, {hz:90, checked:true}, {hz:120, checked:false}]), ['60、90Hz 下移动均匀', '120Hz 移动不够久，没有核对'])
  assert.match(report([{hz:60, checked:false}]).join(), /^没有核对移动是否均匀.*写 move$/)
  assert.match(report([]).join(), /^没有核对移动是否均匀/)
  // 读数加在底座的这两个方法里。改名或改参数时要同步，否则会一直读不到位置。
  const presence = ts.transpileModule(readFileSync(join(repo, 'method/foundation/1214/src/presence.ts'), 'utf8'), {compilerOptions:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ES2022}}).outputText
  const read = tapped(presence)
  assert.match(read, /publish\(pose, send\) \{ window\.__lp_pace__\?\.pose\(pose\);/)
  assert.match(read, /draw\(room, heads\) \{ window\.__lp_pace__\?\.head\(room, heads\);/)
  // Vite 输出的方法名后面带空格。
  assert.equal(tapped('publish (pose, send) {\ndraw (room, heads) {').split('__lp_pace__').length, 3)
})
