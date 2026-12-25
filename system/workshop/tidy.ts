// 清掉可以重新安装的依赖。只认旁边有 package.json 和锁文件的 node_modules，其余材料一律不动。
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readJSON } from './files.ts'
import { readGame } from './ledger.ts'
import { services } from './processes.ts'
import type { Report } from './runtime.ts'

const locks = ['pnpm-lock.yaml','package-lock.json','npm-shrinkwrap.json','yarn.lock','bun.lock','bun.lockb']
function find(root:string) {
  const removable:string[] = [], kept:string[] = []
  const walk = (dir:string) => {
    let entries
    try { entries = readdirSync(dir,{withFileTypes:true}) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const path = join(dir,e.name)
      if (e.name!=='node_modules') walk(path)
      else if (existsSync(join(dir,'package.json')) && locks.some(name => existsSync(join(dir,name)))) removable.push(path)
      else kept.push(path)
    }
  }
  if (lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) walk(root)
  return {removable,kept}
}
function size(dir:string):number {
  let total = 0
  for (const e of readdirSync(dir,{withFileTypes:true})) {
    const path = join(dir,e.name)
    if (e.isDirectory()) total += size(path)
    else total += (lstatSync(path,{throwIfNoEntry:false})?.blocks ?? 0)*512
  }
  return total
}

export type Tidied = {path:string, mb:number}
// kept 没有锁文件，删了未必能装回来。busy 里还有服务在运行。
export function tidy(roots:string[], apply:boolean) {
  const found:Tidied[] = [], kept:string[] = [], busy:string[] = []
  for (const root of roots) {
    const seen = find(root)
    kept.push(...seen.kept)
    if (!seen.removable.length) continue
    const {left,held} = services(root)
    if (left.length || held.length) { busy.push(root); continue }
    for (const path of seen.removable) {
      found.push({path,mb:Math.round(size(path)/2**20)})
      if (apply) rmSync(path,{recursive:true,force:true})
    }
  }
  return {found,kept,busy}
}
// 签收或改版结束时顺手清理。清不掉不影响已经完成的结果。
export function tidyQuietly(roots:string[], log:Report) {
  try {
    const {found} = tidy(roots,true)
    if (found.length) log('已清理可重新安装的依赖 '+found.length+' 处，约 '+found.reduce((sum,d) => sum+d.mb,0)+' MB')
  } catch { log('依赖清理未完成，不影响本次结果') }
}

const ended = (dir:string) => ['completed.json','cancelled.json'].some(name => existsSync(join(dir,name)))
export const revisionRoots = (dir:string) => [join(dir,'work'),join(dir,'evidence')]
// 一款作品里已经结束的部分：签收后的制作副本，以及完成或撤销的改版。进行中的不列。
export function settled(dir:string) {
  const g = readGame(dir), roots:string[] = []
  if (g.status==='ready' && g.current && g.run.phase==='done') roots.push(join(dir,'work'))
  const state = join(dir,'revision.json'), revisions = join(dir,'revisions')
  const active = existsSync(state) ? readJSON<{id:string,phase:string}>(state) : undefined
  if (existsSync(revisions)) for (const id of readdirSync(revisions)) {
    if (active?.id===id && !['done','cancelled'].includes(active.phase)) continue
    if (ended(join(revisions,id))) roots.push(...revisionRoots(join(revisions,id)))
  }
  return roots
}
