// 样例作品：一个点了加分的按钮，刚好走完底座要求的每一步。固定样例回归和测试共用。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
