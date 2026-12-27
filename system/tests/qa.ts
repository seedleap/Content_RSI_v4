import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkMotion } from './motion.ts'

// 只用于 writeProbe 的样例游戏：补上它的钩子和一个自写套件，实跑底座的通用自测。
const hooks = `const score = page => page.locator('[data-probe-tap]').innerText()
export default {
  dom: true,
  async loop(page, kit) {
    const before = Number(await score(page))
    await kit.tap(page, '[data-probe-tap]')
    await kit.until(async () => Number(await score(page)) === before + 1, '点按后分数没有增加')
  },
  async practice(page, kit) {
    await kit.tap(page, '[data-probe-tap]')
    await page.waitForTimeout(300)
  },
  ledger: page => score(page),
  async together({ a, b }, kit) {
    const total = () => b.locator('[data-probe-tap]').getAttribute('data-probe-total').then(Number), before = await total()
    await kit.tap(a, '[data-probe-tap]')
    await kit.until(async () => await total() === before + 1, '对方没有看到得分')
  },
  screens: [{ name: 'counter', open: async (page, kit) => { await kit.tap(page, '[data-probe-tap]') } }],
}
`
// 通用套件之外的玩法检查由作品自己写。这里用多指接口、里程碑事件和宿主语言代表这类检查。
const own = `export default async function pair(kit) {
  setInterval(() => {}, 1000) // 得出结论后不肯退出，仍要按结论算通过。
  const page = await kit.enter(await kit.phone({ locale: 'id-ID' }))
  const box = await page.locator('[data-probe-tap]').boundingBox()
  const touch = await kit.fingers(page)
  await touch.start({ id: 1, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) })
  await touch.end()
  await touch.close()
  // 样例按分数变化上报，两次点按之间要等第一次结算回来。
  const first = await kit.until(async () => (await kit.events(page, 'first_core_action'))[0], '多指接口的点按没有计分')
  kit.assert.equal(first.element_id, 'tap')
  await kit.tap(page, '[data-probe-tap]')
  await kit.until(async () => (await kit.events(page, 'round_or_milestone')).length === 1, '第二次得分没有记录里程碑')
  kit.assert.equal((await kit.stage(page)).lang, 'id-ID')
  kit.note('自写套件可用')
}
`

// 分享页套件要拦下的坏作品：等一个没有账号的玩家读档、带着网关不认的票据进房、画面全黑、邀请按钮被拿掉、邀请链接没带房间。
type Result = {status:number|null, stdout:string}
function checkShare(project:string, run:(...suites:string[]) => Result) {
  const broken = (edits:Record<string, [string, string]>, expected:RegExp, also?:() => void) => {
    const kept = Object.keys(edits).map(file => [join(project, file), readFileSync(join(project, file), 'utf8')])
    try {
      for (const [file, [from, to]] of Object.entries(edits)) {
        const path = join(project, file), source = readFileSync(path, 'utf8')
        assert.ok(source.includes(from), file)
        writeFileSync(path, source.replace(from, to))
      }
      const result = run('share')
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stdout.split('\n')[0], expected)
      also?.()
    } finally { for (const [path, source] of kept) writeFileSync(path, source) }
  }
  // 操作键多在屏幕最下方。自测浏览器的启动参数不对时，分享页里这一带点不动，好作品会被误判。
  const game = join(project, 'src/Game.tsx'), source = readFileSync(game, 'utf8')
  try {
    const low = source.replace('top:"calc(var(--safe-top) + 8px)", left:8,', 'bottom:4, right:4,')
    assert.notEqual(low, source)
    writeFileSync(game, low)
    const result = run('share')
    assert.equal(result.status, 0, result.stdout)
  } finally { writeFileSync(game, source) }
  // 线上房间有云端而游客没有 uid。本机房间没有云端，平时的双端自测看不出这个问题。
  broken({
    'server/rules.ts': ['addPlayer() {},', "addPlayer() {},\n  playerJoined(state, player, dock) { state.personal(player.sessionId).save = dock.available && !player.uid ? 'loading' : 'ready' },"],
    'src/view.ts': ["progress: 'ready'", "progress: (_state as any)?.details?.get(_sessionId)?.save === 'ready' ? 'ready' : 'loading'"],
  }, /^share 未通过：第一位玩家没登录，从分享页打不开正式局/, () => assert.equal(run('room').status, 0, '同一作品的双端自测应照常通过'))
  // 带着分享页的旧游客票据进房会被网关拒绝。连续失败后要如实说连不上，不能一直显示连接中。
  broken({'src/guestRoom.ts': ['window.fetch = guestFetch(', 'void guestFetch(']}, /^share 未通过：第一位玩家没登录，从分享页打不开正式局/, () => {
    assert.match(readFileSync(join(project, '.screenshots/qa/share.log'), 'utf8'), /手机 1 \{"mode":"practice","link":"unreachable"/)
    assert.equal(run('room').status, 0, '同一作品的双端自测应照常通过')
  })
  broken({'src/Game.tsx': ['return <><SharedScene', "return <><style>{'[data-game-stage]>*:not([data-lp-web-guest]){filter:brightness(0)}'}</style><SharedScene"]},
    /^share 未通过：第一位玩家已进正式局，但画面只有一种颜色/)
  broken({'src/App.tsx': ['      <InviteButton game={game} />\n', '']}, /^share 未通过：分享页里没有出现邀请按钮/)
  broken({'src/bridge.ts': ["url.searchParams.set('roomId', roomId)", 'void roomId']},
    /^share 未通过：邀请按钮复制的链接没有带上当前房间/)
}

export function checkQa(project:string, env:Record<string, string|undefined>) {
  const game = join(project, 'src/Game.tsx')
  const start = (extra:Record<string, string>, ...suites:string[]) => spawnSync(process.execPath, ['qa/run.mjs', ...suites], {
    cwd:project, encoding:'utf8', timeout:600000,
    env:{...env, ...extra, LP_QA_BROWSER:env.CONTENT_RSI_V4_BROWSER || 'chrome'} as NodeJS.ProcessEnv,
  })
  const run = (...suites:string[]) => start({}, ...suites)
  const lines = (text:string) => text.trim().split('\n')

  // 新接入的底座不写任何钩子也能跑完通用检查，结论里写明哪些步骤没有核对。
  writeFileSync(join(project, 'qa/game.mjs'), 'export default {}\n')
  const bare = run('room', 'share', 'offline')
  assert.equal(bare.status, 0, bare.stdout + bare.stderr)
  assert.match(lines(bare.stdout)[0], /^room 通过（\d+ 秒） 未提供 together，没有核对同房互动$/)
  assert.match(lines(bare.stdout)[1], /^share 通过（\d+ 秒） 未提供 together，没有核对同房互动$/)
  assert.match(lines(bare.stdout)[2], /^offline 通过.*未提供 practice.*未提供 loop.*未提供 ledger/)

  writeFileSync(join(project, 'qa/game.mjs'), hooks)
  mkdirSync(join(project, 'qa/own'))
  writeFileSync(join(project, 'qa/own/pair.mjs'), own)
  const all = run()
  assert.equal(all.status, 0, all.stdout + all.stderr)
  const report = lines(all.stdout)
  assert.equal(report.length, 9, all.stdout)
  assert.match(report[0], /^core 通过（\d+ 秒） 1 步触控后记录首个核心操作 tap$/)
  assert.match(report[1], /^room 通过（\d+ 秒）$/)
  assert.match(report[2], /^share 通过（\d+ 秒）$/)
  assert.match(report[3], /^full 通过（\d+ 秒） 可见昵称 \d+\/255$/)
  assert.match(report[4], /^offline 通过（\d+ 秒）$/)
  assert.match(report[5], /^layout 通过（\d+ 秒） 拼图 \.screenshots\/qa\/layout-\*\.jpg/)
  assert.doesNotMatch(report[5], /提醒/, '44×44 的按钮不应提醒')
  // 点一下走到位的样例没有持续移动，如实写没有核对，不算通过了均匀，也不算未通过。
  assert.match(report[6], /^pace 通过（\d+ 秒） 没有核对移动是否均匀：角色没有持续移动/)
  assert.match(report[7], /^pair 通过（\d+ 秒） 自写套件可用$/)
  assert.equal(report[8], '自测合计：8 通过，0 未通过，0 跳过')
  for (const name of ['layout-more', 'layout-400', 'layout-360', 'layout-390', 'layout-430', 'layout-320', 'layout-counter', 'core-ready', 'room-a', 'share-a', 'share-b', 'share-invite', 'full-room', 'offline-back'])
    assert.ok(existsSync(join(project, '.screenshots/qa', name + '.jpg')), name)
  assert.match(readFileSync(join(project, '.screenshots/qa/core.log'), 'utf8'), /^本机房间 http:\/\/127\.0\.0\.1:\d+\/$/m)

  // 每房人数由作品自定，满房自测按它坐满。
  const rules = join(project, 'server/rules.ts'), sized = readFileSync(rules, 'utf8')
  try {
    writeFileSync(rules, sized.replace('maxPlayers: 255,', 'maxPlayers: 2,'))
    const full = run('full')
    assert.equal(full.status, 0, full.stdout + full.stderr)
    assert.match(lines(full.stdout)[0], /^full 通过（\d+ 秒） 可见昵称 2\/2$/)
  } finally { writeFileSync(rules, sized) }

  // 改坏的作品要给出能直接定位的一行，而不是只说失败。
  const source = readFileSync(game, 'utf8')
  try {
    writeFileSync(game, source.replace('score === 1) game.firstAction', 'score === -1) game.firstAction')
      .replace('}}>{score}</button>', '}}>{score} 分</button>'))
    const broken = start({LP_QA_LANGUAGES:'en-US'}, 'core', 'layout')
    assert.equal(broken.status, 1, broken.stdout + broken.stderr)
    const failed = lines(broken.stdout)
    assert.match(failed[0], /^core 未通过：按标记真实触控 8 步后，正式局仍未记录 first_core_action。明细 \.screenshots\/qa\/core\.log，截图 \.screenshots\/qa\/core-fail-1\.jpg$/)
    assert.match(failed[1], /^layout 未通过：\d+ 处布局或语言问题，拼图 \.screenshots\/qa\/layout-\*\.jpg：layout-400-card en-US：出现中文：分/)
    assert.equal(failed[2], '自测合计：0 通过，2 未通过，0 跳过')
    assert.match(readFileSync(join(project, '.screenshots/qa/core.log'), 'utf8'), /手机 1 \{"mode":"live"/)
  } finally { writeFileSync(game, source) }

  checkShare(project, run)
  checkMotion(project, () => run('pace'))

  // 按钮压在平台的胶囊或刘海下面点不到，算未通过。底座退回只在全屏时避让的写法，沉浸首页那一行会报出来。
  const css = join(project, 'src/index.css'), styles = readFileSync(css, 'utf8')
  const layout = () => {
    const result = start({LP_QA_LANGUAGES:'en-US'}, 'layout')
    assert.equal(result.status, 1, result.stdout + result.stderr)
    return lines(result.stdout)[0]
  }
  try {
    const right = source.replace('left:8,', 'right:8,')
    assert.notEqual(right, source)
    writeFileSync(game, right)
    // 五档尺寸各三种形态，加上 screens 钩子打开的界面在两档尺寸各一次。
    assert.match(layout(), /^layout 未通过：17 处布局或语言问题，.*：layout-400-card en-US：按钮 \d+ 压到官方胶囊；layout-400-feed en-US：按钮 \d+ 压到官方胶囊；/)
    writeFileSync(game, source)
    const flat = styles.replace('--safe-top: var(--lp-host-safe-top, env(safe-area-inset-top, 0px));', '--safe-top: 0px;')
    assert.notEqual(flat, styles)
    writeFileSync(css, flat + '\n:root[data-lp-fullscreen] { --safe-top: env(safe-area-inset-top, 0px); }\n')
    assert.match(layout(), /^layout 未通过：5 处布局或语言问题，.*：layout-400-feed en-US：按钮 \d+ 伸进刘海；layout-360-feed en-US：/)
    // 宿主给出的值优先于系统安全区，包括 0。
    writeFileSync(css, styles + '\n:root { --lp-host-safe-top: 0px; }\n')
    assert.match(layout(), /^layout 未通过：10 处布局或语言问题，.*：layout-400-feed en-US：按钮 \d+ 伸进刘海；layout-400-full en-US：/)
  } finally { writeFileSync(game, source); writeFileSync(css, styles) }

  // 玩法区按大屏写死高度，屏幕一矮底部按钮就被切掉或挤出去，不开 dom 也要报出来。
  // 照 INTEGRATION.md 的小屏布局改成弹性后，五档尺寸都完整。中间的列表滑一下能看到，不算在屏外。
  const kept = readFileSync(join(project, 'qa/game.mjs'), 'utf8')
  const farm = (box:string, middle:string, button:string) => {
    const next = source.replace('return <><SharedScene game={game} />', 'return <><SharedScene game={game} />' +
      `<div data-lp-hud="" ${box}>${middle}<button ${button}>+</button></div>`)
    assert.notEqual(next, source)
    writeFileSync(game, next)
  }
  try {
    writeFileSync(join(project, 'qa/game.mjs'), 'export default {}\n')
    farm('', '<div style={{height:513}} />', 'style={{display:"block", width:"100%", height:64}}')
    const fixed = layout()
    assert.match(fixed, /^layout 未通过：\d+ 处布局或语言问题，.*：layout-400-card en-US：按钮 \+ 被挤出屏幕；/)
    const log = readFileSync(join(project, '.screenshots/qa/layout.log'), 'utf8')
    assert.match(log, /layout-360-card en-US：按钮 \+ 被切掉 20%/)
    assert.match(log, /layout-320-card en-US：按钮 \+ 被挤出屏幕/)
    assert.doesNotMatch(log, /layout-(390|430)-card/)
    writeFileSync(join(project, 'qa/game.mjs'), 'export default { dom: true }\n')
    farm('className="flex flex-col"', '<div className="flex-1 min-h-0 overflow-y-auto">{Array.from({length:20}, (_, i) => <button key={i} style={{display:"block", height:60, minWidth:60}}>{i}</button>)}</div>',
      'className="shrink-0" style={{height:64}}')
    const fluid = start({LP_QA_LANGUAGES:'en-US'}, 'layout')
    assert.equal(fluid.status, 0, fluid.stdout + fluid.stderr)
  } finally { writeFileSync(game, source); writeFileSync(join(project, 'qa/game.mjs'), kept) }

  // 触控区偏小只提醒，套件照常通过。
  try {
    const shrunk = source.replace('minWidth:44, minHeight:44', 'width:30, height:36')
    assert.notEqual(shrunk, source)
    writeFileSync(game, shrunk)
    const reminded = start({LP_QA_LANGUAGES:'en-US'}, 'layout')
    assert.equal(reminded.status, 0, reminded.stdout + reminded.stderr)
    assert.match(lines(reminded.stdout)[0], /^layout 通过（\d+ 秒） 拼图 .*；提醒：1 个控件的有效点击区不足 44×44：\d+ 30×36（400-card en-US）/)
  } finally { writeFileSync(game, source) }

  // 译文被窄框裁掉、没走文案表的英文只提醒。占位符没填上、index.html 写死语言算未通过。
  const table = (name:string) => join(project, 'src/copy', name + '.json'), page = join(project, 'index.html'), opening = readFileSync(page, 'utf8')
  const write = (texts:string) => {
    const next = source.replace("import { SharedScene } from './SharedScene'", "import { SharedScene } from './SharedScene'\nimport { t } from './copy'")
      .replace('return <><SharedScene game={game} />', 'return <><SharedScene game={game} /><div style={{position:"absolute", top:120, left:12, fontSize:14}}>' + texts + '</div>')
    assert.ok(next.includes("from './copy'") && next.includes(texts))
    writeFileSync(game, next)
  }
  try {
    writeFileSync(table('en'), JSON.stringify({'btn.up':'Upgrade', 'hud.eggs':'{n} eggs left'}))
    writeFileSync(table('generated'), JSON.stringify({source:{'btn.up':'Upgrade', 'hud.eggs':'{n} eggs left'}, 'de-DE':{'btn.up':'Jetzt verbessern', 'hud.eggs':'Noch {n} Eier'}}))
    write('<p>{t("hud.eggs", {n:3})}</p><p style={{width:64, overflow:"hidden", whiteSpace:"nowrap"}}>{t("btn.up")}</p><p>Made by hand</p>')
    const worded = start({LP_QA_LANGUAGES:'en-US,de-DE'}, 'layout')
    assert.equal(worded.status, 0, worded.stdout + worded.stderr)
    assert.match(lines(worded.stdout)[0], /提醒：1 段文字被裁或伸出屏幕：“Jetzt verbessern”少了 \d+%（[\w-]+ de-DE[^）]*）；提醒：1 段文字换了语言仍是英文，可能漏译：“Made by hand”（de-DE）/)
    write('<p>{t("hud.eggs")}</p>')
    assert.match(layout(), /^layout 未通过：.*文案里有没填上的 \{n\}/)
    // 旧底座的写法：页面写死英文，作品照着它显示。只在这种页面上才替换语言，并且要点出来。
    writeFileSync(game, source)
    writeFileSync(page, opening.replace("__Game_Context__ = { ", "__Game_Context__ = { language: 'en-US', "))
    assert.match(layout(), /^layout 未通过：1 处布局或语言问题，.*：index\.html 把语言写死为 en-US，线上玩家只会看到这一种/)
    const old = run('share')
    assert.equal(old.status, 0, old.stdout + old.stderr)
    assert.match(lines(old.stdout)[0], /^share 通过（\d+ 秒） index\.html 把语言写死为 en-US/)
  } finally {
    writeFileSync(game, source); writeFileSync(page, opening)
    writeFileSync(table('en'), '{}\n'); writeFileSync(table('generated'), '{}\n')
  }

  // 确实不适用的套件写明原因后跳过，不算失败。
  writeFileSync(join(project, 'qa/game.mjs'), "export default { skip: { full: '样例只测跳过' } }\n")
  const skipped = run('full')
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr)
  assert.deepEqual(lines(skipped.stdout), ['full 跳过：样例只测跳过', '自测合计：0 通过，0 未通过，1 跳过'])
  console.log('底座通用自测在样例上通过：就绪与首操、双端同房、满房分房、断线练习、15 种语言和五档布局、移动均匀与不匀的区分，自写套件、失败定位和跳过也按约定输出')
}
