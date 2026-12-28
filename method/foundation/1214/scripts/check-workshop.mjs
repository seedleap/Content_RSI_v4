// 用 Vite 实际打进成品的模块检查入口，防止生成游戏时意外换成独立网页。
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(process.argv[2] ?? '.')
const graph = JSON.parse(readFileSync(resolve(root, 'dist/.vite/loopit-modules.json'), 'utf8'))
const built = new Set(graph.modules.map(module => module.path))
const missing = [
  'src/main.tsx', 'src/App.tsx', 'src/useSession.ts', 'src/room/useGameRoom.ts',
  'src/events.ts', 'src/activity.ts', 'src/loopitLayout.ts', 'src/prejoinPractice.ts',
  'src/startupTiming.ts',
].filter(file => !built.has(file))

if (graph.mode === 'external') {
  for (const name of ['ensureUserId', 'reportCustomProjectEvent', 'useGameReady', 'setGameMenu']) {
    if (!graph.runtime_imports.includes(name)) missing.push(name)
  }
}
if (missing.length) {
  throw new Error('构建入口缺少工坊模块或 Runtime 调用，请检查入口及构建清单。' + missing.join(', '))
}
// 只有开启内购的作品才核对商品表和接线。
if (existsSync(resolve(root, 'public/commerce.json')) || built.has('src/commerce.ts')) {
  const { check, priceNote } = await import('./commerce.mjs')
  const problems = check(root, built)
  if (built.has('src/commerce.ts') && !existsSync(resolve(root, 'public/commerce.json'))) problems.push('页面接了商店，但缺少 public/commerce.json')
  if (problems.length) throw new Error('内购没有接完整。' + problems.join('；'))
  console.log(priceNote(JSON.parse(readFileSync(resolve(root, 'public/commerce.json'), 'utf8'))))
}
console.log('Workshop entry checked')
