// 构建前的类型检查、测试和代码检查只看成品本身，与发到哪个账号无关。同一成品跑通一次就记在作品档案里，
// 另一端、续发和换封面后的重发直接沿用，只重新构建。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readJSON, writeJSON } from '../workshop/files.ts'
import type { Snapshot } from '../workshop/ledger.ts'

type Passed = {schemaVersion:1, digest:string, runId:string, node:string, passedAt:string}
const record = (dir:string) => join(dir,'releases','tested.json')

// 构建前只有底座自带的这几步时才能单独省去。作品另加的步骤可能在生成构建要用的文件，照旧整套重跑。
const known = ['pnpm --dir server install --prod=false --frozen-lockfile','pnpm typecheck','pnpm test','pnpm lint']
export function separable(source:string) {
  try {
    const {scripts} = readJSON<{scripts:Record<string,string>}>(join(source,'package.json'))
    const steps = scripts.prebuild.split('&&').map(step => step.trim())
    return steps.includes('pnpm test') && steps.every(step => known.includes(step)) && scripts.postbuild===undefined
  } catch { return false }
}
// 读不出或对不上都当没测过，重跑一次即可。
export function passedAt(dir:string, {digest,runId}:Snapshot):string|undefined {
  try {
    const r = readJSON<Passed>(record(dir))
    if (r.schemaVersion===1 && r.digest===digest && r.runId===runId && r.node===process.version) return r.passedAt
  } catch { /* 没有记录 */ }
}
export function markPassed(dir:string, {digest,runId}:Snapshot) {
  mkdirSync(join(dir,'releases'),{recursive:true,mode:0o700})
  const passed:Passed = {schemaVersion:1,digest,runId,node:process.version,passedAt:new Date().toISOString()}
  writeJSON(record(dir),passed)
}
