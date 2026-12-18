// Optional end-to-end check. Installs the actual foundation in a temporary
// directory and adds a tiny input, so the untouched template cannot pass.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installBase } from '../workshop/foundation.ts'
import { verify } from '../workshop/check.ts'
import { verifyPlay } from '../workshop/touch.ts'
import { repo } from '../workshop/files.ts'
import { spellTitle } from '../release/cover.ts'
import { testPng } from './png.ts'

// The cover session runs in an empty studio with the attached live screenshots only.
function mockCover(args:string[], prompt:string) {
  const shots = args.filter(a => a.startsWith('--image=')).map(a => a.slice('--image='.length))
  assert.ok(shots.length >= 1 && shots.length <= 3)
  assert.ok(args.includes('sandbox_workspace_write.network_access=false'))
  assert.deepEqual(readdirSync(process.cwd()), ['refs'])
  for (const file of shots) {
    assert.equal(dirname(file), join(process.cwd(), 'refs'))
    const png = readFileSync(file)
    assert.equal(png.readUInt32BE(16), 1080)
    assert.equal(png.readUInt32BE(20), 1920)
  }
  for (const part of ['《Tap Together》', spellTitle('Tap Together'), 'Tap to score with friends.',
    'Tap the counter and watch the score change', '附带 ' + shots.length + ' 张实机竖屏截图'])
    assert.ok(prompt.includes(part), part)
  writeFileSync('cover.png', testPng(1024, 1536))
  return {thread:'22222222-2222-2222-2222-222222222222', text:JSON.stringify({ok:true,file:'cover.png',text:'TAP TOGETHER'})}
}

// The blind session: a new read-only session in an empty folder with the verbatim prompt.
// It starts the phone exactly as Codex would from the arguments, and plays the real game.
const blindThread = '33333333-3333-3333-3333-333333333333'
export const blindReport = '1. 首屏只有一个数字按钮，不知道它的作用，建议加一句提示。\n2. 按钮偏小，建议放大。'
async function mockBlind(args:string[], prompt:string, turns:string) {
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
  assert.ok(!args.includes('resume'), '盲玩必须新开会话')
  assert.ok(!args.some(a => a.startsWith('mcp_servers.content_rsi_review.')), '盲玩会话不应看测评')
  assert.equal(prompt, readFileSync(join(repo, 'method/prompts/blind.md'), 'utf8').trim())
  assert.deepEqual(readdirSync(process.cwd()), [])
  const value = (name:string) => {
    const arg = args.find(a => a.startsWith('mcp_servers.content_rsi_game.' + name + '='))
    assert.ok(arg, '缺少试玩工具配置 ' + name)
    return arg.slice(arg.indexOf('=') + 1)
  }
  const env = Object.fromEntries([...value('env').matchAll(/([A-Z0-9_]+)=("(?:[^"\\]|\\.)*")/g)].map(m => [m[1], JSON.parse(m[2])]))
  const phone = spawn(JSON.parse(value('command')), JSON.parse(value('args')), {
    env: {PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env}, stdio: ['pipe', 'pipe', 'inherit']})
  const waiting = new Map<number, (r:any) => void>()
  createInterface({input: phone.stdout!}).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m.result) })
  let id = 0
  const call = (name:string, input:object) => new Promise<any>(ok => {
    waiting.set(++id, ok)
    phone.stdin!.write(JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {name, arguments: input}}) + '\n')
  })
  const shot = (r:any) => {
    assert.ok(!r.isError, JSON.stringify(r.content))
    const jpeg = Buffer.from(r.content.find((c:any) => c.type === 'image').data, 'base64')
    assert.equal(jpeg.readUInt16BE(0), 0xffd8)
    return jpeg
  }
  // The real game copy is served by the workshop. Look, tap the screen, look again.
  shot(await call('game_look', {wait: 3}))
  shot(await call('game_touch', {action: 'tap', x: 195, y: 422, wait: 1}))
  shot(await call('game_look', {}))
  const closed = new Promise(ok => phone.once('exit', ok))
  phone.stdin!.end()
  await closed
  appendFileSync(turns, 'blind\n')
  console.log(JSON.stringify({type:'thread.started',thread_id:blindThread}))
  completeTurn(blindReport)
}

function completeTurn(text:string) {
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}))
  console.log(JSON.stringify({type:'turn.completed'}))
}

// The workflow fixture must resume the original thread for integration and repair.
// Lines in `interrupts` next to the fixture (`create kill`, `integrate drop`,
// `repair sigint`) stop that round once, after the session is on record and part
// of the work is on disk: the machine dies, the connection drops or Ctrl+C reaches
// the CLI. Only `resume` may finish the round: same thread, same workspace, and the
// original request after a continuation note. A finished round is never sent again.
export function mockCodex(review:string) {
  const args = process.argv.slice(2)
  const prompt = readFileSync(0, 'utf8')
  const resume = args.indexOf('resume')
  const work = process.cwd()
  const root = dirname(process.argv[1])
  if (args.some(a => a.startsWith('mcp_servers.content_rsi_game.')))
    return mockBlind(args, prompt, join(root, 'turns.log'))
  assert.equal(args[args.indexOf('-C') + 1], '.')
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6.3-astra')
  assert.ok(args.includes('model_reasoning_effort="max"'))
  assert.ok(args.includes('agents.default_subagent_model="gpt-6.3-astra"'))
  assert.ok(args.includes('agents.default_subagent_reasoning_effort="max"'))
  assert.ok(!args.includes(work))
  const template = (phase:string) => readFileSync(join(repo, 'method/prompts', phase + '.md'), 'utf8')
  const thread = '11111111-1111-1111-1111-111111111111'
  const project = join(work, 'loopit')
  const component = join(project, 'src/Game.tsx')
  const turns = join(root, 'turns.log')
  const viewer = args.find(a => a.startsWith('mcp_servers.content_rsi_review.env='))
  if (args.some(a => a.startsWith('--image='))) {
    assert.equal(viewer, undefined, '封面会话不应持有测评工具')
    assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write')
    const drawn = mockCover(args, prompt)
    appendFileSync(turns, 'cover\n')
    console.log(JSON.stringify({type:'thread.started',thread_id:drawn.thread}))
    return completeTurn(drawn.text)
  }
  const instructions = args.find(a => a.startsWith('developer_instructions='))
  assert.ok(instructions, '缺少调度说明')
  // Writing rounds run without a sandbox and pick their own tools to play the build.
  assert.equal(args[args.indexOf('--sandbox') + 1], 'danger-full-access')
  assert.ok(instructions.endsWith('请不要查看当前工作目录以外的文件。"'))
  for (const key of ['PLAYWRIGHT_HEADLESS_SHELL', 'npm_config_cache', 'npm_config_store_dir'])
    assert.equal(process.env[key], undefined, key)
  const firstRound = !existsSync(project)
  // Every writing turn, resumed or not, can look at the original review again.
  assert.ok(viewer?.includes('CONTENT_RSI_V4_REVIEW_URL=' + JSON.stringify(review)), '制作回合应能观看测评')
  // Stands in for the viewer: round one received frames of the review.
  const record = viewer!.match(/CONTENT_RSI_V4_REVIEW_RECORD=("[^"]*")/)?.[1]
  assert.ok(record, '观看工具缺少记录位置')
  if (firstRound) appendFileSync(JSON.parse(record), JSON.stringify({tool: 'review_watch', frames: 12, from: 0, to: 60, duration: 75}) + '\n')
  // Only a repair quotes the failed check, also when it is resumed.
  const phase = firstRound ? 'create' : prompt.includes('在原接入范围内修复以下验收问题') ? 'repair'
    : prompt.includes('试玩会话 ID：') ? 'reply' : 'integrate'
  const earlier = (existsSync(turns) ? readFileSync(turns, 'utf8').split('\n') : []).filter(l => l.split(' ')[0] === phase)
  assert.ok(earlier.every(line => line.includes(' ')), phase + ' 已完成，不应再次派发')
  const resumed = earlier.length > 0
  const sent = join(root, 'prompt-' + phase)
  if (resumed) {
    const original = readFileSync(sent, 'utf8')
    assert.ok(prompt !== original && prompt.endsWith('\n\n' + original), '续作应在续作说明后附本轮原始要求')
    assert.equal(work, readFileSync(join(root, 'cwd-' + phase), 'utf8'))
  } else {
    writeFileSync(sent, prompt)
    writeFileSync(join(root, 'cwd-' + phase), work)
  }
  const plan = join(root, 'interrupts')
  const pending = existsSync(plan) ? readFileSync(plan, 'utf8').split('\n').filter(Boolean) : []
  const stop = pending.find(line => line.startsWith(phase + ' '))?.split(' ')[1]
  if (stop) writeFileSync(plan, pending.filter(line => !line.startsWith(phase + ' ')).map(s => s + '\n').join(''))
  if (firstRound) {
    // Round one never learns about the foundation, also when it is resumed.
    assert.doesNotMatch(prompt + instructions, /loopit|1214|底座|INTEGRATION|接入/i)
    if (resumed) {
      assert.equal(args[resume + 1], thread)
      assert.equal(readFileSync('index.html', 'utf8'), '<p>draft</p>')
    } else {
      assert.ok(resume < 0)
      assert.deepEqual(readdirSync(work), [])
      assert.equal(prompt, template('create').replace('{{review_url}}', review))
    }
    writeFileSync('index.html', stop ? '<p>draft</p>' :
      '<button>0</button><script>document.querySelector("button").onclick=e=>e.target.innerText++</script>')
  } else {
    assert.equal(args[resume + 1], thread)
    assert.ok(!prompt.includes(review))
    assert.match(instructions, /封存/)
    assert.ok(existsSync('index.html') && existsSync(join(project, 'INTEGRATION.md')))
    // Integration builds and joins, but never records the first core action and edits
    // a pinned file. The workshop puts the file back, and the one repair fixes the action.
    const events = join(project, 'src/events.ts')
    if (phase === 'reply') {
      // The original session reads the blind report with the blind session's ID and decides
      // by itself. Here it adopts one suggestion in the README.
      assert.ok(prompt.includes('试玩会话 ID：' + blindThread))
      assert.ok(prompt.includes(blindReport))
      assert.ok(prompt.includes('「' + template('blind').trim() + '」'))
      appendFileSync(join(project, 'README.md'), '\n\nBlind play: the counter now explains itself.')
    } else if (phase === 'integrate') {
      if (resumed) assert.ok(existsSync(join(project, 'server/probe.test.ts')), '续作应保留中断前的接入改动')
      else {
        assert.equal(prompt, template('integrate').trim())
        writeProbe(project)
      }
      writeFileSync(component, readFileSync(component, 'utf8').replace('score === 1) game.firstAction', 'score === -1) game.firstAction'))
      if (!readFileSync(events, 'utf8').startsWith('// edited\n')) writeFileSync(events, '// edited\n' + readFileSync(events, 'utf8'))
    } else {
      assert.match(prompt, /工坊已把 src\/events\.ts 恢复为 1214 原版/)
      assert.match(prompt, /首个核心操作回放未通过/)
      assert.ok(!readFileSync(events, 'utf8').startsWith('// edited'), '返修前底座文件应已恢复')
      writeFileSync(component, readFileSync(component, 'utf8').replace('score === -1) game.firstAction', 'score === 1) game.firstAction'))
    }
  }
  appendFileSync(turns, phase + (stop ? ' ' + stop : '') + '\n')
  console.log(JSON.stringify({type:'thread.started',thread_id:thread}))
  if (stop) return interrupt(join(root, 'games'), thread, stop)
  completeTurn('Local fixture ' + phase)
}

// Wait until the CLI has recorded the session, then crash it, drop the stream or press Ctrl+C.
function interrupt(games:string, thread:string, how:string) {
  const pause = (ms:number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const bound = () => existsSync(games) && readdirSync(games).some(id => {
    try { return JSON.parse(readFileSync(join(games, id, 'game.json'), 'utf8')).threadId === thread }
    catch { return false }
  })
  for (let i = 0; i < 400 && !bound(); i++) pause(25)
  assert.ok(bound(), '会话未写入制作记录')
  if (how === 'kill') {
    process.kill(process.ppid, 'SIGKILL')
    process.exit(0)
  }
  // The stream ends without a completed turn, as when the network drops.
  if (how === 'drop') {
    process.exitCode = 1
    return
  }
  assert.equal(how, 'sigint')
  process.kill(process.ppid, 'SIGINT')
  setTimeout(() => process.exit(3), 30000)
}

export function writeProbe(cwd: string) {
  const rulesPath = join(cwd, 'server/rules.ts')
  const protocol = join(cwd, 'server/shared/protocol.ts')
  const testPath = join(cwd, 'server/probe.test.ts')
  const game = join(cwd, 'src/Game.tsx')
  const rules = readFileSync(rulesPath, 'utf8')
  const input = readFileSync(protocol, 'utf8')
  if (!input.includes('type Input = never') || !rules.includes('applyInput() {}') ||
    !readFileSync(game, 'utf8').includes('useGameReady({ ready: false })') || existsSync(testPath))
    throw new Error('测试仅用于新安装的空底座')

  writeFileSync(join(cwd,'release.en.json'), JSON.stringify({title:'Tap Together',description:'Tap to score with friends.'}))
  writeFileSync(join(cwd,'README.md'), 'Tap the counter and watch the score change in a shared room.')
  writeFileSync(protocol, input.replace('type Input = never', 'type Input = "tap"'))
  writeFileSync(rulesPath, rules
    .replace('(_raw): _raw is Input => false', "(raw): raw is Input => raw === 'tap'")
    .replace('applyInput() {}', 'applyInput(state, id) { state.players.get(id)!.score++ }'))
  writeFileSync(game, `import { useEffect } from 'react'
import { useGameReady } from '@seedleap/loopit-runtime'
import type { Session } from './useSession'
import { SharedScene } from './SharedScene'

export function Game({ game }: { game: Session }) {
  useGameReady({ ready: true })
  const score = game.room.me?.score ?? 0
  useEffect(() => {
    const lang = navigator.language
    document.documentElement.lang = ['en-US', 'zh-CN', 'pt-BR', 'es-ES', 'id-ID'].includes(lang) ? lang : 'en-US'
  }, [])
  useEffect(() => {
    if (score === 1) game.firstAction('tap')
    if (score === 2) game.milestone('pair')
  }, [score, game])
  return <><SharedScene game={game} /><button data-probe-tap data-lp-core="tap"
    style={{position:"relative", minWidth:44, minHeight:44}}
    disabled={!game.canAct} onClick={() => {
      game.setName(game.room.me?.seat === 0 ? '松果🍃' : 'Orbit')
      game.send('tap')
    }}>{score}</button></>
}
`)
  writeFileSync(testPath, `import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Server } from '@colyseus/core'
import { WebSocketTransport } from '@colyseus/ws-transport'
import { Client } from '@colyseus/sdk'
import { gamePlugin } from './game.js'
import { ROOM_NAME } from './rules.js'

test('two clients see both server-side scores', { timeout: 15000 }, async t => {
  const http = createServer()
  const server = new Server({ transport: new WebSocketTransport({ server: http }), greet: false, gracefullyShutdown: false })
  gamePlugin.registerRooms(server)
  await server.listen(0, '127.0.0.1')
  t.after(() => server.gracefullyShutdown(false))
  const addr = http.address()
  assert.ok(addr && typeof addr !== 'string')
  const endpoint = 'ws://127.0.0.1:' + addr.port
  const a = await new Client(endpoint).joinOrCreate(ROOM_NAME)
  const b = await new Client(endpoint).joinById(a.roomId)
  const waitFor = async (ok: () => boolean) => {
    const end = Date.now() + 5000
    while (!ok()) {
      assert.ok(Date.now() < end, 'state did not synchronize')
      await delay(30)
    }
  }
  await waitFor(() => [a,b].every(c => c.state?.phase === 'playing' && c.state.players?.size === 2))
  a.send('input', 'tap')
  b.send('input', 'tap')
  await waitFor(() => [a,b].every(c => [a,b].every(p => c.state.players.get(p.sessionId)?.score === 1)))
  await Promise.all([a.leave(), b.leave()])
})
`, { flag: 'wx' })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const work = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-probe-'))
  try {
    installBase(work)
    const cwd = join(work, 'loopit')
    writeProbe(cwd)
    const signal = new AbortController().signal
    await verify(cwd, signal, console.log)
    const evidence = await verifyPlay(cwd, signal, console.log)
    assert.equal(evidence.core, 'verified')
    console.log('1214 联调通过')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
