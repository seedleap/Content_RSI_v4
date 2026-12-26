// 界面语言、文案表和自动翻译。翻译全部用替身，不联网。
import './drafts.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { base, load } from './commerce-kit.ts'
import { fillCopy } from '../workshop/copy.ts'
import { digestSource } from '../workshop/files.ts'
import { bind, check, create, integrate, savePrototype } from '../workshop/game.ts'
import { openDraft } from '../workshop/workspace.ts'

const {languages, matchLanguage, createCopy} = await load('src/locale.ts')
const {baseTexts} = await load('src/baseCopy.ts')
const tool = await import(pathToFileURL(join(base, 'scripts/translate.mjs')).href)
const kitFile = pathToFileURL(join(base, 'qa/kit.mjs')).href

type Texts = Record<string, string>
type Request = {texts:Texts, languages:string[], about?:unknown, signal?:AbortSignal}
const words = {'btn.play':'Play', 'hud.eggs':'{n} eggs left', 'msg.away':'Your nest earned {coins} coins'}
const say = (language:string, text:string) => language + ' ' + text.replace(/Play|eggs left|Your nest earned|coins$/g, 'x')
const answer = ({texts, languages}:Request) => Object.fromEntries(languages.map(language =>
  [language, Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, say(language, text)]))]))

function project(t:TestContext, english:Texts = words) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-copy-')))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  mkdirSync(join(root, 'src/copy'), {recursive:true})
  mkdirSync(join(root, 'server/shared'), {recursive:true})
  const put = (name:string, value:unknown) => writeFileSync(join(root, 'src/copy', name + '.json'), typeof value === 'string' ? value : JSON.stringify(value))
  const made = () => JSON.parse(readFileSync(join(root, 'src/copy/generated.json'), 'utf8'))
  put('en', english); put('fixed', {}); put('generated', {})
  return {root, put, made, inspect:() => tool.inspect(root)}
}

test('the game, the translator and the base texts support the same 15 languages', () => {
  assert.equal(languages.length, 15)
  assert.deepEqual([...tool.languages].sort(), [...languages].sort())
  assert.deepEqual(Object.keys(baseTexts).sort(), [...languages].sort())
  const doc = readFileSync(join(base, 'INTEGRATION.md'), 'utf8')
  assert.ok(doc.includes('支持 15 种语言：' + languages.join('、')))
})

test('every base text exists in every language, in that language', () => {
  const english = baseTexts['en-US']
  for (const language of tool.targets) {
    assert.deepEqual(Object.keys(baseTexts[language]), Object.keys(english), language)
    for (const [key, text] of Object.entries<string>(baseTexts[language])) {
      assert.equal(tool.flaw(english[key], text, language), undefined, language + ' ' + key)
      // 只有外来词可以和英文一样。
      if (/ /.test(english[key])) assert.notEqual(text, english[key], language + ' ' + key)
    }
  }
})

test('system language tags map to a supported language or to none', () => {
  for (const [tag, expected] of Object.entries({'en-GB':'en-US', 'zh-Hant-TW':'zh-CN', pt:'pt-BR', 'pt-BR':'pt-BR', 'pt-PT':'pt-PT', 'pt_MZ':'pt-PT',
    'es-419':'es-ES', in:'id-ID', 'in-ID':'id-ID', ID:'id-ID', 'fr-CA':'fr-FR', 'hi':'hi-IN', 'ar-EG':undefined, '':undefined, 'e':undefined}))
    assert.equal(matchLanguage(tag), expected, tag)
  assert.equal(matchLanguage(undefined), undefined)
})

// 12 月 24 日起的写法优先读 index.html 里写死的 en-US，所有玩家都只看到英文。
test('the player’s own language wins over anything written into the page', () => {
  assert.doesNotMatch(/__Game_Context__ = \{[^}]*\}/.exec(readFileSync(join(base, 'index.html'), 'utf8'))![0], /language/)
  const cases = [['pt-MZ', 'en-US'], ['ar-EG', 'fr-CA', 'en-US'], ['ar-EG'], ['zh-CN']], asked = ['', '', '', '?roomId=1&lang=ja']
  const script = `globalThis.window = globalThis; window.__Game_Context__ = {language:'en-US'}
globalThis.document = {documentElement:{}}
const seen = []
for (const [i, languages] of ${JSON.stringify(cases)}.entries()) {
  Object.defineProperty(globalThis, 'navigator', {value:{languages, language:languages[0]}, configurable:true})
  globalThis.location = {search:${JSON.stringify(asked)}[i]}
  const {language} = await import(${JSON.stringify(pathToFileURL(join(base, 'src/locale.ts')).href)} + '?' + i)
  seen.push([language, document.documentElement.lang])
}
console.log(JSON.stringify(seen))`
  const run = spawnSync(process.execPath, ['--no-warnings', '--experimental-strip-types', '--input-type=module', '-e', script], {encoding:'utf8'})
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(run.stdout), ['pt-PT', 'fr-FR', 'en-US', 'ja-JP'].map(language => [language, language]))
})

test('the test kit uses the browser’s language and names a page that still hard-codes one', t => {
  const {root} = project(t)
  const read = () => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `console.log((await import(${JSON.stringify(kitFile)})).fixedLanguage ?? 'none')`],
      {encoding:'utf8', env:{...process.env, LP_QA_ROOT:root}})
    assert.equal(run.status, 0, run.stderr)
    return run.stdout.trim()
  }
  assert.equal(read(), 'none')
  writeFileSync(join(root, 'index.html'), "<script>window.__Game_Context__ = { language: 'en-US', user_region: 'US' }</script>")
  assert.equal(read(), 'en-US')
  writeFileSync(join(root, 'index.html'), readFileSync(join(base, 'index.html')))
  assert.equal(read(), 'none')
})

test('text lookup prefers fixed wording, ignores outdated translations and never shows a bare code', () => {
  const generated = {source:{'btn.play':'Play', 'hud.eggs':'{n} old eggs'}, 'de-DE':{'btn.play':'Spielen', 'hud.eggs':'alt {n}'}, 'fr-FR':{'btn.play':'Jouer'}}
  const t = createCopy({...words, 'reject.coins':'Not enough coins'}, generated, {'fr-FR':{'btn.play':'On joue'}}, 'de-DE')
  assert.equal(t('btn.play'), 'Spielen')
  assert.equal(t('hud.eggs', {n:3}), '3 eggs left')
  assert.equal(t('msg.away', {other:1}), 'Your nest earned {coins} coins')
  assert.equal(t.maybe('reject.coins'), 'Not enough coins')
  for (const key of ['reject.It is not your turn', 'reject.undefined', 'toString', 'constructor']) assert.equal(t.maybe(key), undefined)
  assert.equal(createCopy(words, generated, {'fr-FR':{'btn.play':'On joue'}}, 'fr-FR')('btn.play'), 'On joue')
  assert.equal(createCopy(words, generated, {}, 'en-US')('btn.play'), 'Play')
  assert.equal(createCopy(words, {}, {}, 'ja-JP')('btn.play'), 'Play')
})

test('the check names bad English, bad fixed wording and sentences sent by the server', t => {
  const {root, put, inspect} = project(t)
  assert.deepEqual([inspect().errors, inspect().missing.length], [[], 14 * 3])
  put('en', {...words, 'btn.中':'Go', 'msg.empty':' ', 'msg.zh':'再来一次'})
  assert.deepEqual(inspect().errors.map((s:string) => s.slice(0, 24)).length, 3)
  assert.match(inspect().errors.join('\n'), /btn\.中 只能用字母[^]*msg\.empty 应是非空字符串[^]*msg\.zh 要写英文/)
  put('en', words)
  put('fixed', {'zh-CN':{'btn.play':'开玩', 'btn.gone':'没有'}, 'de-DE':{'hud.eggs':'Eier übrig'}, 'xx-XX':{}})
  assert.match(inspect().errors.join('\n'), /zh-CN btn\.gone 在 en\.json 里没有[^]*de-DE hud\.eggs 占位符与英文不一致[^]*语言 xx-XX 不在支持范围/)
  put('fixed', {'zh-CN':{'btn.play':'开玩'}, 'de-DE':{'btn.play':'Jetzt sofort losspielen'}})
  assert.equal(inspect().missing.length, 14 * 3 - 2)
  assert.match(inspect().reminders.join('\n'), /de-DE btn\.play 比英文长很多/)
  put('en', '{')
  assert.throws(inspect, /en\.json 不是有效的 JSON/)
  put('en', words); put('fixed', {})
  writeFileSync(join(root, 'server/rules.ts'), "return { reject: 'coins' }\nreturn { reject: 'Need more coins' }\n")
  writeFileSync(join(root, 'server/rules.test.ts'), "return { reject: 'Only in a test' }\n")
  assert.deepEqual(inspect().reminders, ['拒绝原因应只写代码，文案放进 en.json 的 reject.<代码>：server/rules.ts:2 “Need more coins”'])
})

test('a translation is refused when it is empty, loses a placeholder or is in the wrong script', () => {
  assert.equal(tool.flaw('{n} left', 'noch {n}', 'de-DE'), undefined)
  assert.match(tool.flaw('{n} left', 'noch', 'de-DE'), /占位符/)
  assert.match(tool.flaw('{n} left', '{n} noch {n}', 'de-DE'), /占位符/)
  assert.match(tool.flaw('Play', ' ', 'de-DE'), /空/)
  assert.match(tool.flaw('Play', '开始', 'de-DE'), /别的语言/)
  assert.match(tool.flaw('Play', 'プレイ', 'zh-CN'), /别的语言/)
  assert.equal(tool.flaw('Play', '開始', 'ja-JP'), undefined)
  assert.equal(tool.width('เล่น'), 3)
  assert.equal(tool.width('开始'), 4)
})

test('batches cover every missing text once and stay small enough to come back whole', () => {
  for (const count of [1, 10, 130]) {
    const missing = tool.targets.flatMap((language:string) => Array.from({length:count}, (_, i) => ({language, key:'k' + i})))
    const jobs:{keys:string[], languages:string[]}[] = tool.batches(missing), seen = jobs.flatMap(job => job.languages.flatMap(l => job.keys.map(k => l + k)))
    assert.equal(new Set(seen).size, missing.length)
    assert.equal(seen.length, missing.length)
    assert.ok(jobs.every(job => job.keys.length <= 60 && job.keys.length * job.languages.length <= 300), String(count))
  }
})

test('filling writes every language, and changed English only sends what changed', async t => {
  const {root, put, made, inspect} = project(t)
  const asked:Request[] = []
  const translate = async (request:Request) => { asked.push(request); return answer(request) }
  const first = await tool.fill(root, {translate})
  assert.deepEqual([first.added, first.missing, first.problems], [42, [], []])
  assert.deepEqual(made().source, words)
  assert.equal(made()['ko-KR']['hud.eggs'], 'ko-KR {n} x')
  asked.length = 0
  const kept = readFileSync(join(root, 'src/copy/generated.json'), 'utf8')
  assert.equal((await tool.fill(root, {translate})).added, 0)
  assert.equal(asked.length, 0)
  assert.equal(readFileSync(join(root, 'src/copy/generated.json'), 'utf8'), kept)
  const {'msg.away':_, ...rest} = words
  put('en', {...rest, 'btn.play':'Start', 'btn.new':'Go'})
  put('fixed', {'ja-JP':{'btn.new':'いくぞ'}})
  await tool.fill(root, {translate})
  assert.deepEqual([...new Set(asked.flatMap(r => Object.keys(r.texts)))].sort(), ['btn.new', 'btn.play'])
  assert.equal(made()['de-DE']['btn.play'], 'de-DE Start')
  assert.equal(made()['ja-JP']['btn.new'], undefined)
  assert.ok(!JSON.stringify(made()).includes('msg.away'))
  assert.deepEqual(inspect().missing, [])
  assert.deepEqual(readdirSync(join(root, 'src/copy')).sort(), ['en.json', 'fixed.json', 'generated.json'])
})

test('good batches survive a failed one, flawed texts are asked again once, and a dead service is not retried', async t => {
  const many = Object.fromEntries(Array.from({length:40}, (_, i) => ['msg.k' + i, 'Text {n}']))
  const {root, made} = project(t, many)
  let calls = 0
  const partial = await tool.fill(root, {translate:async (request:Request) => {
    calls++
    if (request.languages.includes('tr-TR')) throw new Error('quota\nsecret detail')
    const result = answer(request)
    if (calls === 1) result[request.languages[0]]['msg.k0'] = 'lost the number'
    return result
  }})
  assert.deepEqual(partial.problems, ['quota'])
  assert.ok(partial.missing.length > 0 && partial.missing.every((m:{language:string}) => m.language === 'tr-TR' || made()[m.language] === undefined))
  assert.equal(made()['zh-CN']['msg.k0'], 'zh-CN Text {n}')
  const dead = project(t)
  calls = 0
  const nothing = await tool.fill(dead.root, {translate:async () => { calls++; throw new Error('not signed in') }})
  assert.equal(nothing.missing.length, 42)
  assert.equal(calls, tool.batches(nothing.missing).length)
  assert.deepEqual(dead.made(), {})
  assert.match(tool.report(nothing).join('\n'), /还缺 42 条译文，暂时显示英文[^]*原因：not signed in/)
})

test('a deadline keeps finished batches, a cancelled run writes nothing more, and English edited meanwhile waits', async t => {
  const many = Object.fromEntries(Array.from({length:40}, (_, i) => ['msg.k' + i, 'Text ' + 'abcdefgh'[i % 8]]))
  const stopAfterFirst = (reason?:unknown) => {
    const {root, made} = project(t, many), stop = new AbortController()
    let calls = 0
    return tool.fill(root, {signal:stop.signal, parallel:1, translate:async (request:Request) => {
      if (++calls === 2) { stop.abort(reason); return answer(request) }
      return answer(request)
    }}).then(() => Object.keys(made()).length - 1)
  }
  const late = await stopAfterFirst(new DOMException('late', 'TimeoutError')), cancelled = await stopAfterFirst()
  assert.ok(late > cancelled && cancelled > 0, late + ' ' + cancelled)
  const {root, put, made, inspect} = project(t)
  let edited = false
  await tool.fill(root, {translate:async (request:Request) => {
    if (!edited) { edited = true; put('en', {...words, 'btn.play':'Begin'}) }
    return answer(request)
  }})
  assert.equal(made().source['btn.play'], 'Begin')
  assert.equal(made()['de-DE']['btn.play'], 'de-DE Begin')
  assert.deepEqual(inspect().missing, [])
})

// 假的 codex 只记下收到的参数和环境，按要求的结构回答。
function fakeCodex(t:TestContext, body = '') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-copy-codex-')))
  const kept = process.env
  process.env = {PATH:home, HOME:home, TMPDIR:home, CODEX_HOME:home, OPENAI_API_KEY:'sk-fixture-openai-0000000000', CONTENT_RSI_V4_PROD_HOME:'/fixture/prod'}
  t.after(() => { process.env = kept; rmSync(home, {recursive:true, force:true}) })
  symlinkSync(process.execPath, join(home, 'node'))
  writeFileSync(join(home, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs'), prompt = fs.readFileSync(0, 'utf8')
fs.appendFileSync(${JSON.stringify(join(home, 'calls.jsonl'))}, JSON.stringify({args:process.argv.slice(2), env:Object.keys(process.env), cwd:process.cwd(), prompt}) + '\\n')
const schema = JSON.parse(fs.readFileSync('schema.json', 'utf8'))
${body}
const reply = Object.fromEntries(schema.required.map(l => [l, Object.fromEntries(schema.properties[l].required.map(k => [k, l + ' {n}']))]))
console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:JSON.stringify(reply)}}))
console.log(JSON.stringify({type:'turn.completed'}))
`, {mode:0o700})
  return {home, calls:() => existsSync(join(home, 'calls.jsonl')) ? readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s)) : []}
}

test('the translator runs read-only in an empty folder, without personal settings or secrets', async t => {
  const {calls} = fakeCodex(t)
  const result = await tool.codex({texts:{'hud.eggs':'{n} eggs'}, languages:['de-DE', 'th-TH'], about:{title:'Nest', description:'Hatch eggs.'}})
  assert.deepEqual(result, {'de-DE':{'hud.eggs':'de-DE {n}'}, 'th-TH':{'hud.eggs':'th-TH {n}'}})
  const [{args, env, cwd, prompt}] = calls()
  for (const flag of ['--ignore-user-config', '--ephemeral', '--skip-git-repo-check']) assert.ok(args.includes(flag), flag)
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6-luna')
  assert.ok(!env.some((name:string) => /KEY|PROD_HOME/.test(name)), env.join())
  assert.match(cwd, /loopit-translate-\w+$/)
  assert.ok(!existsSync(cwd))
  assert.match(prompt, /"title": "Nest"[^]*"de-DE": "German"[^]*"hud.eggs": "\{n\} eggs"/)
})

test('a translator that is missing, refuses or is stopped says why', async t => {
  const request = {texts:{'hud.eggs':'{n} eggs'}, languages:['de-DE']}
  const {home} = fakeCodex(t, "console.log(JSON.stringify({type:'turn.failed', error:{message:'usage limit reached'}})); process.exit(1)")
  await assert.rejects(tool.codex(request), /翻译没有完成：usage limit reached/)
  const stop = new AbortController()
  stop.abort()
  await assert.rejects(tool.codex({...request, signal:stop.signal}), /翻译已停止/)
  rmSync(join(home, 'codex'))
  await assert.rejects(tool.codex(request), /找不到 codex/)
})

test('sign-off fills what is missing before sealing, and a failed translation does not block it', async t => {
  const {home, calls} = fakeCodex(t)
  const library = join(home, 'games'), link = 'https://example.org/review', thread = 'ab000000-1234-1234-1234-123456789abc'
  mkdirSync(library)
  const signal = new AbortController().signal
  const integrated = (id:string, english?:Texts) => {
    const g = create(library, link, {model:'claude-test', effort:'high'}, {id}), dir = join(library, id)
    openDraft(dir, g)
    bind(g, thread)
    writeFileSync(join(g.draft!, 'index.html'), '<button>Tap</button>')
    savePrototype(dir, g)
    integrate(dir, g)
    const cwd = join(dir, 'work/loopit')
    if (english) writeFileSync(join(cwd, 'src/copy/en.json'), JSON.stringify(english))
    return {g, dir, cwd}
  }
  const sealed = async ({g, dir}:ReturnType<typeof integrated>, logs:string[] = []) => {
    const done = await check(dir, g, signal, line => logs.push(line), async () => ({core:'verified', action:'tap', steps:1}))
    assert.equal(done.status, 'ready')
    assert.equal(digestSource(join(dir, 'current')), done.current!.digest)
    return JSON.parse(readFileSync(join(dir, 'current/src/copy/generated.json'), 'utf8'))
  }
  // 没有文案的作品不调用模型，成品和原来一样。
  assert.deepEqual(await sealed(integrated('empty')), {})
  assert.equal(calls().length, 0)
  const logs:string[] = [], made = await sealed(integrated('eggs', {'hud.eggs':'{n} eggs'}), logs)
  assert.equal(made['ru-RU']['hud.eggs'], 'ru-RU {n}')
  assert.match(logs.join('\n'), /文案齐全：1 条，15 种语言，本次补了 14 条译文/)
  rmSync(join(home, 'codex'))
  const failed:string[] = []
  assert.deepEqual(await sealed(integrated('offline', {'hud.eggs':'{n} eggs'}), failed), {})
  assert.match(failed.join('\n'), /还缺 14 条译文，暂时显示英文.*找不到 codex/)
  // 停止制作不能被当成翻译失败。旧底座没有文案表，直接略过。
  const stopped = integrated('stopped', {'hud.eggs':'{n} eggs'}), stop = new AbortController()
  stop.abort()
  await assert.rejects(fillCopy(stopped.cwd, stop.signal, () => {}), {name:'AbortError'})
  rmSync(join(stopped.cwd, 'src/copy'), {recursive:true})
  await fillCopy(stopped.cwd, stop.signal, () => {})
})
