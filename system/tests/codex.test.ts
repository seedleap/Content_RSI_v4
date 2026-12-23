import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { codexArgs, invoke, type Request, type Viewer } from '../workshop/codex.ts'
import { repo } from '../workshop/files.ts'

const id = '01020304-0102-0304-0506-070809101112'
const other = '01020304-0102-0304-0506-070809101113'
const started = { type:'thread.started', thread_id:id }
const usage = { input_tokens:143, output_tokens:57 }
const finished = { type:'turn.completed', usage }
const message = (text:string) => ({ type:'item.completed', item:{type:'agent_message',text} })
const posix = { skip:process.platform === 'win32' && 'The fake CLI requires a POSIX shebang' }
const boundary = '请不要查看当前工作目录以外的文件。'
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
  for (const path of [bin, cwd, home]) mkdirSync(path)
  const original = process.env
  process.env = { PATH:bin, HOME:home, CODEX_HOME:home, TMPDIR:root }
  t.after(() => {
    process.env = original
    rmSync(root, { recursive:true, force:true })
  })
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs')
const mock = JSON.parse(fs.readFileSync('mock.json','utf8'))
if (process.argv[2] === 'app-server') {
  const seen = []
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const msg = JSON.parse(line)
    seen.push(msg)
    fs.writeFileSync('compact.json', JSON.stringify({args:process.argv.slice(2), seen}))
    const reply = value => console.log(JSON.stringify(value))
    if (msg.id === 1) reply({id:1, result:{}})
    if (msg.id === 2) reply(mock.compact === 'missing' ? {id:2, error:{message:'no rollout token=mockvalue'}} : {id:2, result:{}})
    if (msg.id === 3) {
      reply({id:3, result:{}})
      reply({method:'thread/compacted', params:{threadId:msg.params.threadId, turnId:'turn'}})
    }
  })
} else {
fs.writeFileSync('call.json', JSON.stringify({
  args:process.argv.slice(2), cwd:process.cwd(), prompt:fs.readFileSync(0,'utf8'),
  home:process.env.HOME, path:process.env.PATH, keys:Object.keys(process.env), room:process.env.LOOPIT_ROOM_CHECK
}))
for (const line of mock.lines) console.log(typeof line === 'string' ? line : JSON.stringify(line))
if (mock.stderr) console.error(mock.stderr)
process.exitCode = mock.code
}
`, { mode:0o700 })

  const ids:string[] = [], logs:string[] = []
  const request: Request = {
    cwd, actor:{ model:'fixture-only', effort:'high' },
    prompt:'第一行\n「空格」 $TEST & --help\n', signal:new AbortController().signal,
    log:s => logs.push(s), onThread:value => ids.push(value),
  }
  function run(lines:unknown[], thread?:string, code=0, stderr='', review?:Viewer, phase?:Request['phase'], compact?:'ok'|'missing') {
    writeFileSync(join(cwd, 'mock.json'), JSON.stringify({lines,code,stderr,compact}))
    return invoke({ ...request, thread, review, phase, compact:Boolean(compact) })
  }
  function call() {
    const recorded = JSON.parse(readFileSync(join(cwd, 'call.json'),'utf8'))
    assert.equal(recorded.home, home)
    assert.equal(recorded.path, bin)
    assert.equal(recorded.cwd, cwd)
    assert.equal(recorded.prompt, request.prompt)
    // No sandbox browser or workspace package caches: the session chooses its own tools.
    for (const key of ['PLAYWRIGHT_HEADLESS_SHELL', 'npm_config_cache', 'npm_config_store_dir'])
      assert.ok(!recorded.keys.includes(key), key)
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
  const first = codexArgs('/draft', actor), joined = codexArgs('/work', actor, id, 'multiplayer'), next = codexArgs('/work', actor, id, 'integrate')
  assert.ok(!first.includes('resume'))
  assert.deepEqual(next.slice(-3), ['resume', id, '-'])
  assert.doesNotMatch(note(first), /1214|loopit|底座|接入|INTEGRATION/i)
  assert.match(note(next), /封存.*loopit\//)
  // The multiplayer round continues the same session and still hears nothing about the platform.
  assert.deepEqual(joined.slice(-3), ['resume', id, '-'])
  assert.match(note(joined), /封存/)
  assert.doesNotMatch(note(joined), /1214|loopit|底座|接入|INTEGRATION|ROOM_CHECK/i)
  assert.throws(() => codexArgs('/work', actor, undefined, 'multiplayer'), /原会话/)
  // Writers run without a sandbox or play instructions. The original sentence is their reading boundary.
  for (const args of [first, joined, next]) {
    assert.equal(args[args.indexOf('--sandbox') + 1], 'danger-full-access')
    assert.ok(!args.some(arg => arg.startsWith('sandbox_workspace_write.')))
    assert.ok(note(args).endsWith(boundary))
    assert.doesNotMatch(note(args), /沙箱|Headless|PLAYWRIGHT|\.npm|pnpm-store|单进程/)
  }
  // Round one must see the video and stop when it cannot. Later turns may look again.
  assert.match(note(first), /review_watch 和 review_frame 观看测评原视频.*看不到视频画面时停止并说明原因/)
  assert.match(note(next), /需要时可用 review_watch 和 review_frame 回看测评原视频/)
  for (const text of [note(first), note(next)]) assert.doesNotMatch(text, /review_open|review_close/)
  // The outer layer only dispatches. Neither note repeats a sentence of the prompts.
  const sentences = ['create', 'multiplayer', 'integrate'].flatMap(name =>
    readFileSync(join(repo, 'method/prompts', name + '.md'), 'utf8').split(/[。\n]/))
    .map(s => s.trim()).filter(s => s.length >= 8)
  assert.ok(sentences.length > 20)
  for (const text of [note(first), note(joined), note(next)]) for (const s of sentences) assert.ok(!text.includes(s), s)
  assert.throws(() => codexArgs('/draft', actor, id, 'create'), /新开会话/)
  assert.throws(() => codexArgs('/work', actor, undefined, 'integrate'), /原会话/)
  // resume hands an interrupted round one back to its own session, with the same closed note.
  const resumed = codexArgs('/draft', actor, id, 'create', undefined, true)
  assert.deepEqual(resumed.slice(-3), ['resume', id, '-'])
  assert.equal(note(resumed), note(first))
  const redraw = codexArgs('/studio', actor, id, 'cover')
  assert.deepEqual(redraw.slice(-3), ['resume', id, '-'])
  assert.match(note(redraw), /绘制封面/)
  assert.ok(!note(redraw).includes(boundary))
  assert.equal(redraw[redraw.indexOf('--sandbox') + 1], 'workspace-write')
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

test('resume uses the exact thread and keeps unavailable usage unknown', posix, async t => {
  const stub = fixture(t)
  const reply = await stub.run([started, message('接入'), {type:'turn.completed'}], id)
  assert.deepEqual(stub.call().slice(-3), ['resume',id,'-'])
  assert.deepEqual(stub.ids, [id])
  assert.equal(reply.tokens, undefined)
})

test('the first integration turn compacts the original session first and a failed compaction does not block it', posix, async t => {
  const stub = fixture(t)
  await stub.run([started, finished], id, 0, '', undefined, 'integrate', 'ok')
  const compacted = JSON.parse(readFileSync(join(stub.cwd, 'compact.json'), 'utf8'))
  assert.equal(compacted.args[0], 'app-server')
  assert.ok(compacted.args.includes('mcp_servers.loopit.enabled=false'))
  assert.deepEqual(compacted.seen.map((m:{method:string}) => m.method), ['initialize','initialized','thread/resume','thread/compact/start'])
  assert.deepEqual(compacted.seen[2].params, {threadId:id, cwd:stub.cwd, model:'fixture-only'})
  assert.deepEqual(compacted.seen[3].params, {threadId:id})
  assert.deepEqual(stub.call().slice(-3), ['resume',id,'-'])
  assert.deepEqual(stub.logs, ['已压缩原会话上下文'])
  stub.logs.length = 0
  rmSync(join(stub.cwd, 'compact.json'))
  await stub.run([started, finished], id, 0, '', undefined, 'integrate', 'missing')
  assert.deepEqual(stub.logs, ['原会话上下文压缩失败，照常接入：no rollout token [已隐藏]'])
  assert.deepEqual(stub.call().slice(-3), ['resume',id,'-'])
  // Other turns never compact.
  rmSync(join(stub.cwd, 'compact.json'))
  await stub.run([started, finished], id, 0, '', undefined, 'integrate')
  assert.ok(!existsSync(join(stub.cwd, 'compact.json')))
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
  assert.match(env, /CONTENT_RSI_V4_REVIEW_SOCKET="\/tmp\/Content_RSI_v4-review-\d+-[0-9a-f]{12}\/broker\.sock"/)
  assert.match(env, /CONTENT_RSI_V4_REVIEW_PROFILE="[^"]+review-browser"/, '所有回合共用工坊浏览器的资料目录')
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

test('integration and revision turns run the official room check before delivery, round one never hears of it', posix, async t => {
  const stub = fixture(t)
  const script = join(stub.cwd, '..', 'check-room.mjs')
  writeFileSync(script, '')
  process.env.CONTENT_RSI_V4_ROOM_CHECK = script
  const turn = [started, message('ok'), finished]
  await stub.run(turn, id)
  const recorded = () => JSON.parse(readFileSync(join(stub.cwd, 'call.json'), 'utf8'))
  const integration = note(stub.call())
  assert.equal(recorded().room, realpathSync(script))
  assert.match(integration, /只修改 loopit\/ 内的文件。交付前用 CI=true node "\$LOOPIT_ROOM_CHECK" --workspace <loopit\/ 的绝对路径> 直接运行.*TWO-PLAYER CHECK PASSED/)
  assert.ok(integration.endsWith(boundary))
  await stub.run(turn)
  assert.doesNotMatch(note(stub.call()), /LOOPIT_ROOM_CHECK|房间检查/)
  assert.ok(!recorded().keys.includes('LOOPIT_ROOM_CHECK'))
  // Without the toolkit the turn still runs. The workshop check stops the build instead.
  delete process.env.CONTENT_RSI_V4_ROOM_CHECK
  process.env.CONTENT_RSI_V4_LOOPIT_BIN = join(stub.cwd, 'missing')
  await stub.run(turn, id)
  assert.doesNotMatch(note(stub.call()), /LOOPIT_ROOM_CHECK/)
  assert.ok(!recorded().keys.includes('LOOPIT_ROOM_CHECK'))
  const actor = { model:'fixture-only', effort:'high' }
  const revision = note(codexArgs('/work', actor, id, 'revise', [], false, undefined, undefined, true))
  assert.match(revision, /--workspace <当前目录的绝对路径>/)
  assert.ok(revision.endsWith(boundary))
  for (const phase of ['cover', 'create'] as const)
    assert.doesNotMatch(note(codexArgs('/x', actor, phase==='cover'?id:undefined, phase, [], false, undefined, undefined, true)), /LOOPIT_ROOM_CHECK/)
})

test('the blind tester opens a new session told only where the game runs, and the revision turn resumes the original', () => {
  const actor = { model:'fixture-only', effort:'high' }
  const url = 'http://127.0.0.1:5173/'
  const review = {url:'https://example.org/review', record:'/r.jsonl', session:'s', socket:'/tmp/s.sock', profile:'/p'}
  const blind = codexArgs('/play', actor, undefined, 'blind', [], false, review, url)
  assert.ok(!blind.includes('resume'))
  // Like every writer it runs without a sandbox and picks its own way to play in a browser.
  assert.equal(blind[blind.indexOf('--sandbox') + 1], 'danger-full-access')
  assert.ok(!blind.some(arg => arg.startsWith('mcp_servers.content_rsi_')), '盲玩不看测评，也不另配试玩工具')
  assert.equal(note(blind), '试玩的游戏已在本机运行：' + url + ' 。' + boundary)
  assert.throws(() => codexArgs('/play', actor, id, 'blind', [], false, undefined, url), /盲玩必须新开会话/)
  assert.throws(() => codexArgs('/play', actor, undefined, 'blind', [], true, undefined, url), /盲玩必须新开会话/)
  assert.throws(() => codexArgs('/play', actor, undefined, 'blind'), /游戏地址/)
  const revision = codexArgs('/work', actor, id, 'revise', [], false, review)
  assert.deepEqual(revision.slice(-3), ['resume', id, '-'])
  assert.equal(revision[revision.indexOf('--sandbox') + 1], 'danger-full-access')
  assert.ok(revision.some(arg => arg.startsWith('mcp_servers.content_rsi_review.env=')))
  assert.match(note(revision), /同作改版副本.*只修改当前目录内的文件/)
  assert.ok(note(revision).endsWith(boundary))
  assert.throws(() => codexArgs('/work', actor, undefined, 'revise'), /原制作会话/)
  const sentences = ['create', 'integrate'].flatMap(name =>
    readFileSync(join(repo, 'method/prompts', name + '.md'), 'utf8').split(/[。\n]/)).map(s => s.trim()).filter(s => s.length >= 8)
  for (const s of sentences) assert.ok(!note(revision).includes(s), s)
})

test('a blind turn passes the game address and time limit to the CLI and never opens the review', posix, async t => {
  const stub = fixture(t)
  writeFileSync(join(stub.cwd, 'mock.json'), JSON.stringify({lines:[started, message('建议'), finished], code:0}))
  const reply = await invoke({ cwd:stub.cwd, actor:{model:'fixture-only',effort:'high'}, prompt:'第一行\n「空格」 $TEST & --help\n',
    signal:new AbortController().signal, log:() => {}, onThread:() => {}, phase:'blind', game:'http://127.0.0.1:5173/', timeout:60000,
    review:{url:'https://example.org/review', record:join(stub.cwd, '..', 'r.jsonl')} })
  assert.equal(reply.result, '建议')
  const args = stub.call()
  assert.match(note(args), /http:\/\/127\.0\.0\.1:5173\//)
  assert.ok(!args.some(a => a.startsWith('mcp_servers.content_rsi_')))
})
