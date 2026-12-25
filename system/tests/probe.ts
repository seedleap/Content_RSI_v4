// Optional end-to-end check. Installs the actual foundation in a temporary
// directory and adds a tiny input, so the untouched template cannot pass.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installBase } from '../workshop/foundation.ts'
import { verify, verifyShare } from '../workshop/check.ts'
import { verifyPlay } from '../workshop/touch.ts'
import { repo } from '../workshop/files.ts'
import { spellTitle } from '../release/cover.ts'
import { enableCommerce } from './commerce.ts'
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

// The blind session: a new session in an empty folder with the verbatim prompt, told only
// where the game runs. How it plays is its own call; this one loads the real game page.
const blindThread = '33333333-3333-3333-3333-333333333333'
export const blindReport = '1. 首屏只有一个数字按钮，不知道它的作用，建议加一句提示。\n2. 按钮偏小，建议放大。'
async function mockBlind(args:string[], prompt:string, url:string, turns:string) {
  assert.equal(args[0],'run', '盲玩必须新开会话')
  assert.equal(prompt, readFileSync(join(repo, 'method/prompts/blind.md'), 'utf8').trim())
  assert.deepEqual(readdirSync(process.cwd()), [])
  const page = await fetch(url)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<title>Loopit Playable Project<\/title>/)
  appendFileSync(turns, 'blind\n')
  started(blindThread)
  completeTurn(blindReport,blindThread)
}

function started(sessionId:string) {
  console.error(JSON.stringify({event:'started',sessionId,termId:'test:'+sessionId}))
}
function completeTurn(text:string, sessionId?:string) {
  if(sessionId)return console.log(JSON.stringify({ok:true,status:'completed',sessionId,result:text},null,2))
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}))
  console.log(JSON.stringify({type:'turn.completed'}))
}

// The cover is the only turn that runs on Codex. Every other turn is mockOpus below.
export function mockCodex() {
  const args=process.argv.slice(2)
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6.3-astra')
  assert.ok(args.includes('model_reasoning_effort="max"'))
  assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write')
  const drawn = mockCover(args, readFileSync(0, 'utf8'))
  appendFileSync(join(dirname(process.argv[1]),'turns.log'), 'cover\n')
  console.log(JSON.stringify({type:'thread.started',thread_id:drawn.thread}))
  return completeTurn(drawn.text)
}

// The workflow fixture must resume the original thread for integration and repair.
// Lines in `interrupts` next to the fixture (`create kill`, `integrate drop`,
// `repair sigint`) stop that round once, after the session is on record and part
// of the work is on disk: the machine dies, the connection drops or Ctrl+C reaches
// the CLI. Only `resume` may finish the round: same thread, same workspace, and the
// original request after a continuation note. A finished round is never sent again.
export function mockOpus(review:string,root:string) {
  const args = process.argv.slice(2)
  if(args[0]==='stop')return
  const input=readFileSync(0,'utf8')
  const at=input.indexOf('\n\n')
  const instructions=input.slice(0,at),prompt=input.slice(at+2)
  const resume = args.indexOf('--session')
  const work = process.cwd()
  assert.equal(args[args.indexOf('--cwd')+1],work)
  assert.equal(args[args.indexOf('--model')+1],'claude-opus-5-6')
  assert.equal(args[args.indexOf('--effort')+1],'xhigh')
  assert.equal(args[0],resume>=0?'reply':'run')
  assert.ok(instructions.endsWith('请不要查看当前工作目录以外的文件。'))
  const game=instructions.match(/试玩地址 (http:\/\/localhost:\d+\/)/)?.[1]
  if(game)return mockBlind(args,prompt,game,join(root,'turns.log'))
  const template = (phase:string) => readFileSync(join(repo, 'method/prompts', phase + '.md'), 'utf8')
  const thread = '11111111-1111-1111-1111-111111111111'
  const project = join(work, 'loopit')
  const component = join(project, 'src/Game.tsx')
  const turns = join(root, 'turns.log')
  const firstRound = !instructions.includes('封存')
  // --merged 的首轮直接在底座上做，之后只有返修。
  const merged = firstRound ? instructions.includes('loopit/') : readFileSync(join(root, 'prompt-create'), 'utf8').includes('1214')
  const viewer=instructions.match(/node (\.tmp\/[^ ]+review.mjs)/)?.[1]
  assert.ok(viewer && existsSync(viewer),'制作回合应能观看测评')
  if(firstRound)execFileSync(process.execPath,[viewer,'frame','2','1'])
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
  // Builds and joins, but never records the first core action and edits a pinned file. The
  // workshop puts the file back, and the one repair fixes the action.
  const events = join(project, 'src/events.ts')
  // make opens a shop by default. The request for one follows the prompt of the round that builds on the foundation.
  const build = (name:string) => {
    const [base, shop] = prompt.split('\n\n本作开启内购。')
    assert.equal(base, template(name).trim().replace('{{review_url}}', review))
    writeProbe(project)
    if (shop) enableCommerce(project)
  }
  const flawed = () => {
    writeFileSync(component, readFileSync(component, 'utf8').replace('score === 1) game.firstAction', 'score === -1) game.firstAction'))
    if (!readFileSync(events, 'utf8').startsWith('// edited\n')) writeFileSync(events, '// edited\n' + readFileSync(events, 'utf8'))
  }
  if (firstRound && merged) {
    assert.match(instructions, /只修改 loopit\/ 内的文件.*TWO-PLAYER CHECK PASSED/)
    if (resumed) assert.ok(existsSync(join(project, 'server/probe.test.ts')), '续作应保留中断前的改动')
    else {
      assert.ok(resume < 0)
      assert.deepEqual(readdirSync(work).sort(), ['.tmp', 'loopit'])
      build('merged')
    }
    flawed()
  } else if (firstRound) {
    // Round one never learns about the foundation, also when it is resumed.
    assert.doesNotMatch(prompt + instructions, /loopit|1214|底座|INTEGRATION|接入/i)
    if (resumed) {
      assert.equal(args[resume + 1], thread)
      assert.equal(readFileSync('index.html', 'utf8'), '<p>draft</p>')
    } else {
      assert.ok(resume < 0)
      assert.deepEqual(readdirSync(work), ['.tmp'])
      assert.equal(prompt, template('create').replace('{{review_url}}', review))
    }
    writeFileSync('index.html', stop ? '<p>draft</p>' :
      '<button>0</button><script>document.querySelector("button").onclick=e=>e.target.innerText++</script>')
    // Round one already hands in a LAN game. Integration follows with no round in between.
    if (!stop) writeFileSync('lan.mjs', 'export {}')
  } else {
    assert.equal(args[resume + 1], thread)
    assert.ok(!prompt.includes(review))
    assert.match(instructions, /封存/)
    assert.ok(existsSync(join(project, 'INTEGRATION.md')))
    if (!merged) assert.ok(existsSync('index.html') && existsSync('lan.mjs'))
    if (phase === 'reply') {
      // The original session reads the blind report with the blind session's ID and decides
      // by itself. Here it adopts one suggestion in the README.
      assert.ok(prompt.includes('试玩会话 ID：' + blindThread))
      assert.ok(prompt.includes(blindReport))
      assert.ok(prompt.includes('「' + template('blind').trim() + '」'))
      appendFileSync(join(project, 'README.md'), '\n\nBlind play: the counter now explains itself.')
    } else if (phase === 'integrate') {
      if (resumed) assert.ok(existsSync(join(project, 'server/probe.test.ts')), '续作应保留中断前的接入改动')
      else build('integrate')
      flawed()
    } else {
      assert.match(prompt, /工坊已把 src\/events\.ts 恢复为 1214 原版/)
      assert.match(prompt, /首个核心操作回放未通过/)
      assert.ok(!readFileSync(events, 'utf8').startsWith('// edited'), '返修前底座文件应已恢复')
      writeFileSync(component, readFileSync(component, 'utf8').replace('score === -1) game.firstAction', 'score === 1) game.firstAction'))
    }
  }
  appendFileSync(turns, phase + (stop ? ' ' + stop : '') + '\n')
  started(thread)
  if (stop) return interrupt(join(root, 'games'), thread, stop)
  completeTurn('Local fixture ' + phase,thread)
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
    data-probe-total={game.room.players.reduce((n, p) => n + p.score, 0)}
    style={{position:"absolute", top:"calc(var(--safe-top) + 8px)", left:8, minWidth:44, minHeight:44}}
    disabled={!game.canAct} onClick={() => { game.send('tap') }}>{score}</button></>
}
`)
  // 新作要写明两人之间的一次互动，否则不能公开。
  writeFileSync(join(cwd, 'qa/game.mjs'), `export default {
  async together({ a, b }, kit) {
    const total = () => b.locator('[data-probe-tap]').getAttribute('data-probe-total').then(Number), before = await total()
    await kit.tap(a, '[data-probe-tap]')
    await kit.until(async () => await total() === before + 1, '对方没有看到得分')
  },
}
`)
  writeFileSync(testPath, `import { test } from 'node:test'
import { openRoom, until } from './tests/kit.js'

test('two clients see both server-side scores', { timeout: 15000 }, async t => {
  const room = await openRoom(t), [a, b] = await room.pair()
  a.send('input', 'tap')
  b.send('input', 'tap')
  await until(() => [a,b].every(c => [a,b].every(p => c.state.players.get(p.sessionId)?.score === 1)), 'scores did not synchronize')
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
    await verifyShare(cwd, signal, console.log)
    console.log('1214 联调通过')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
