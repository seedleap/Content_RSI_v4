import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { codexArgs, invoke, type Request, type Viewer } from '../workshop/codex.ts'
import { repo } from '../workshop/files.ts'
import { SetupError } from '../workshop/runtime.ts'
import { sandboxNote } from '../workshop/sandbox.ts'

const id = '01020304-0102-0304-0506-070809101112'
const other = '01020304-0102-0304-0506-070809101113'
const started = { type:'thread.started', thread_id:id }
const usage = { input_tokens:143, output_tokens:57 }
const finished = { type:'turn.completed', usage }
const message = (text:string) => ({ type:'item.completed', item:{type:'agent_message',text} })
const posix = { skip:process.platform === 'win32' && 'The fake CLI requires a POSIX shebang' }
const note = (args:string[]) => {
  const arg = args.find(s => s.startsWith('developer_instructions='))!
  return JSON.parse(arg.slice(arg.indexOf('=') + 1)) as string
}

// Node runs this file in an isolated test process. Give it only a temporary
// PATH with two entries: the test stub and this exact Node executable.
function fixture(t:TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-fake-codex-')))
  const bin = join(root, 'bin')
  const cwd = join(root, '空 工作区')
  const home = join(root, 'home')
  const shell = join(root, 'headless-shell')
  for (const path of [bin, cwd, home]) mkdirSync(path)
  writeFileSync(shell, '#!/bin/sh\n', { mode:0o700 })
  const original = process.env
  process.env = { PATH:bin, HOME:home, CODEX_HOME:home, TMPDIR:root, CONTENT_RSI_V4_HEADLESS_SHELL:shell }
  t.after(() => {
    process.env = original
    rmSync(root, { recursive:true, force:true })
  })
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs')
const mock = JSON.parse(fs.readFileSync('mock.json','utf8'))
fs.writeFileSync('call.json', JSON.stringify({
  args:process.argv.slice(2), cwd:process.cwd(), prompt:fs.readFileSync(0,'utf8'),
  home:process.env.HOME, path:process.env.PATH, cache:process.env.npm_config_cache,
  store:process.env.npm_config_store_dir, shell:process.env.PLAYWRIGHT_HEADLESS_SHELL
}))
for (const line of mock.lines) console.log(typeof line === 'string' ? line : JSON.stringify(line))
if (mock.stderr) console.error(mock.stderr)
process.exitCode = mock.code
`, { mode:0o700 })

  const ids:string[] = [], logs:string[] = []
  const request: Request = {
    cwd, actor:{ model:'fixture-only', effort:'high' },
    prompt:'第一行\n「空格」 $TEST & --help\n', signal:new AbortController().signal,
    log:s => logs.push(s), onThread:value => ids.push(value),
  }
  function run(lines:unknown[], thread?:string, code=0, stderr='', review?:Viewer, phase?:Request['phase']) {
    writeFileSync(join(cwd, 'mock.json'), JSON.stringify({lines,code,stderr}))
    return invoke({ ...request, thread, review, phase })
  }
  function call() {
    const recorded = JSON.parse(readFileSync(join(cwd, 'call.json'),'utf8'))
    assert.equal(recorded.home, home)
    assert.equal(recorded.path, bin)
    assert.equal(recorded.cwd, cwd)
    assert.equal(recorded.prompt, request.prompt)
    // Package caches live in excluded folders of the workspace, beside the sandbox browser.
    assert.equal(recorded.cache, join(cwd, '.npm'))
    assert.equal(recorded.store, join(cwd, '.pnpm-store'))
    assert.equal(recorded.shell, shell)
    const args:string[] = recorded.args
    assert.equal(args[args.indexOf('-C') + 1], '.')
    assert.ok(!args.includes(cwd))
    assert.equal(args[args.indexOf('-m') + 1], request.actor.model)
    assert.ok(args.includes('model_reasoning_effort="high"'))
    assert.ok(args.includes('--json'))
    assert.equal(args.at(-1), '-')
    return args
  }
  return { run, call, ids, logs, cwd }
}

test('each round gets only its dispatch note and integration resumes the original session', () => {
  const actor = { model:'fixture-only', effort:'high' }
  const first = codexArgs('/draft', actor), next = codexArgs('/work', actor, id, 'integrate')
  assert.ok(!first.includes('resume'))
  assert.deepEqual(next.slice(-3), ['resume', id, '-'])
  assert.doesNotMatch(note(first), /1214|loopit|底座|接入|INTEGRATION/i)
  assert.match(note(next), /封存.*loopit\//)
  // Round one must see the video and stop when it cannot. Later turns may look again.
  assert.match(note(first), /review_watch 和 review_frame 观看测评原视频.*看不到视频画面时停止并说明原因/)
  assert.match(note(next), /需要时可用 review_watch 和 review_frame 回看测评原视频/)
  for (const text of [note(first), note(next)]) assert.doesNotMatch(text, /review_open|review_close/)
  // Both writing rounds learn how to play their build inside the sandbox.
  for (const text of [note(first), note(next)]) assert.ok(text.includes(sandboxNote))
  // The outer layer only dispatches. Neither note repeats a sentence of the prompts.
  const sentences = ['create', 'integrate'].flatMap(name =>
    readFileSync(join(repo, 'method/prompts', name + '.md'), 'utf8').split(/[。\n]/))
    .map(s => s.trim()).filter(s => s.length >= 8)
  assert.ok(sentences.length > 20)
  for (const text of [note(first), note(next)]) for (const s of sentences) assert.ok(!text.includes(s), s)
  assert.throws(() => codexArgs('/draft', actor, id, 'create'), /新开会话/)
  assert.throws(() => codexArgs('/work', actor, undefined, 'integrate'), /原会话/)
  // resume hands an interrupted round one back to its own session, with the same closed note.
  const resumed = codexArgs('/draft', actor, id, 'create', undefined, true)
  assert.deepEqual(resumed.slice(-3), ['resume', id, '-'])
  assert.equal(note(resumed), note(first))
  const redraw = codexArgs('/studio', actor, id, 'cover')
  assert.deepEqual(redraw.slice(-3), ['resume', id, '-'])
  assert.match(note(redraw), /绘制封面/)
  assert.ok(!note(redraw).includes(sandboxNote))
  assert.ok(redraw.includes('sandbox_workspace_write.network_access=false'))
  assert.ok(!redraw.some(arg=>arg.startsWith('--image=')))
  assert.throws(() => codexArgs('/draft', actor, undefined, 'create', undefined, true), /新开会话/)
  assert.deepEqual(codexArgs('/work', actor, id, 'integrate', undefined, true), next)
})

test('new turn delivers stdin, captures the thread, last agent message and JSON usage', posix, async t => {
  const stub = fixture(t)
  const reply = await stub.run(['local banner', started, message('准备中'),
    {type:'item.completed',item:{type:'command_execution',text:'ignored'}}, message('已完成'), finished])
  assert.deepEqual(reply, { id, result:'已完成', tokens:usage })
  assert.deepEqual(stub.ids, [id])
  assert.deepEqual(stub.logs, ['准备中','已完成'])
  assert.ok(!stub.call().includes('resume'))
})

test('a writer turn stops before Codex starts when the sandbox browser is missing', posix, async t => {
  const stub = fixture(t)
  process.env.CONTENT_RSI_V4_HEADLESS_SHELL = join(stub.cwd, 'missing-shell')
  await assert.rejects(stub.run([started, finished]), (e:Error) => e instanceof SetupError && /Headless Shell/.test(e.message))
  assert.ok(!existsSync(join(stub.cwd, 'call.json')))
  assert.deepEqual(stub.ids, [])
})

test('resume uses the exact thread and keeps unavailable usage unknown', posix, async t => {
  const stub = fixture(t)
  const reply = await stub.run([started, message('接入'), {type:'turn.completed'}], id)
  assert.deepEqual(stub.call().slice(-3), ['resume',id,'-'])
  assert.deepEqual(stub.ids, [id])
  assert.equal(reply.tokens, undefined)
})

test('wrong or changing thread is rejected before binding the offending ID', posix, async t => {
  const stub = fixture(t)
  const wrong = {...started,thread_id:other}
  await assert.rejects(stub.run([wrong, finished], id), /会话校验失败/)
  assert.deepEqual(stub.ids, [])
  await assert.rejects(stub.run([started, wrong, finished]), /会话校验失败/)
  assert.deepEqual(stub.ids, [id])
})

test('missing thread or missing completion rejects even with a zero exit', posix, async t => {
  const stub = fixture(t)
  await assert.rejects(stub.run([message('不完整'), finished]), /未收到完整/)
  await assert.rejects(stub.run([started, message('不完整'), '{"type":']), /未收到完整/)
})

test('reported turn failure and nonzero process exit both reject with redacted details', posix, async t => {
  const stub = fixture(t)
  await assert.rejects(stub.run([started, {type:'turn.failed', error:{message:'失败 token=mockvalue'}}]),
    /失败 token \[已隐藏\]/)
  await assert.rejects(stub.run([started, finished], undefined, 7, 'error: failed token=mockvalue'),
    /codex 退出 7 .*\[已隐藏\]/)
  assert.deepEqual(stub.logs, ['error: failed token [已隐藏]'])
})

test('every writing turn gets a review viewer bound to its own link, record and session', posix, async t => {
  const stub = fixture(t)
  const review = {url:'https://www.bilibili.com/video/BV1234567890/?p=2', record:join(stub.cwd, '..', '观看 记录.jsonl')}
  const config = (args:string[]) => args.filter((a, i) => args[i - 1] === '-c' && a.startsWith('mcp_servers.content_rsi_review.'))
  const envOf = (args:string[]) => config(args).find(a => a.includes('.env='))!
  await stub.run([started, finished], undefined, 0, '', review)
  const first = config(stub.call())
  const env = envOf(stub.call())
  assert.ok(env.includes('CONTENT_RSI_V4_REVIEW_URL=' + JSON.stringify(review.url)))
  assert.ok(env.includes('CONTENT_RSI_V4_REVIEW_RECORD=' + JSON.stringify(review.record)))
  const session = env.match(/CONTENT_RSI_V4_REVIEW_SESSION="([0-9a-f-]{36})"/)?.[1]
  assert.ok(session)
  assert.match(env, /CONTENT_RSI_V4_REVIEW_SOCKET="[^"]+review-v4\/broker\.sock"/)
  assert.ok(first.some(a => /\.args=\[.*review\/mcp\.ts"\]$/.test(a)))
  assert.ok(first.includes('mcp_servers.content_rsi_review.tool_timeout_sec=1440'))
  await stub.run([started, finished], undefined, 0, '', review)
  assert.notEqual(envOf(stub.call()), env, '每个回合使用新的观看会话')
  // Integration and repair resume the thread and may look at the same review again.
  await stub.run([started, finished], id, 0, '', review)
  const again = envOf(stub.call())
  assert.ok(again.includes('CONTENT_RSI_V4_REVIEW_URL=' + JSON.stringify(review.url)))
  assert.ok(again.includes('CONTENT_RSI_V4_REVIEW_RECORD=' + JSON.stringify(review.record)))
  assert.notEqual(again, env)
  // The cover session never gets the review, even if one is passed in.
  await stub.run([started, finished], id, 0, '', review, 'cover')
  const cover = JSON.parse(readFileSync(join(stub.cwd, 'call.json'), 'utf8'))
  assert.match(note(cover.args), /绘制封面/)
  assert.deepEqual(config(cover.args), [])
  await stub.run([started, finished])
  assert.deepEqual(config(stub.call()), [])
})
