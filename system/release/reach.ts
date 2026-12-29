import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { platformAccounts } from './accounts.ts'
import { latest, type Receipt } from './index.ts'
import { check, commands, parse } from './loopit.ts'

// 看平台现在能不能联系上：只读查询最近一款已公开的作品，测试号和正式号都算，不建项目，不改任何回执。
// 还没有公开过的作品时无从查起，不拦。
export async function ping(library:string, signal:AbortSignal, {accounts,binary}=platformAccounts()) {
  const homes = new Map(accounts.map(a => [a.profile,a.home]))
  const last = readdirSync(library,{withFileTypes:true}).filter(d => d.isDirectory() && !d.name.startsWith('.')).flatMap(d => {
    try { return (['staging','prod'] as const).flatMap(target => latest(join(library,d.name),target) ?? []) } catch { return [] }
  }).filter((r):r is Receipt&{projectId:string} => r.status==='live' && homes.has(r.profile) && !!r.projectId)
    .sort((a,b) => Date.parse(b.checkedAt)-Date.parse(a.checkedAt))[0]
  if (!last) return {reached:null}
  const temp = realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-ping-')))
  try {
    const doc = parse(await commands(homes.get(last.profile)!,temp,signal,binary).call(temp,'release-status','--project',last.projectId))
    const rows = Array.isArray(doc) ? doc : doc?.results ?? doc?.games
    check(Array.isArray(rows) && rows.length===1 && !rows[0]?.error,'平台没有给出已公开作品的状态')
    return {reached:true}
  } finally { rmSync(temp,{recursive:true,force:true}) }
}
