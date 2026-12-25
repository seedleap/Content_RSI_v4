// 精简已经结束的制作副本和改版证据。只动两样：能按锁文件重新安装的 node_modules，以及证据里成百上千张的连拍帧。
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { readJSON, writeJSON } from './files.ts'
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
      // 没装完的安装目录可能只剩 .pnpm，整个算一处。
      if (e.name!=='node_modules' && e.name!=='.pnpm') walk(path)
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

// 同一文件夹里同名编号的图片满 120 张才算连拍，普通截图到不了这个数。只留首尾和均匀的 24 张。
const burst = 120, sampled = 24
type Series = {dir:string, name:string, files:string[], keep:Set<string>}
function series(root:string) {
  const found:Series[] = []
  const walk = (dir:string) => {
    let entries
    try { entries = readdirSync(dir,{withFileTypes:true}) } catch { return }
    // 带 package.json 的是测试副本，里面的序列图可能是游戏素材。
    if (entries.some(e => e.name==='package.json')) return
    const groups = new Map<string,{file:string,at:number}[]>()
    for (const e of entries) {
      if (e.isDirectory()) { if (e.name!=='node_modules' && e.name!=='.pnpm') walk(join(dir,e.name)); continue }
      const m = e.isFile() && /\.(?:jpe?g|png|webp)$/i.test(e.name) && e.name.match(/^(.*?)(\d+(?:\.\d+)?)(\D*\.\w+)$/)
      if (!m) continue
      const name = m[1]+'*'+m[3], group = groups.get(name) ?? []
      group.push({file:e.name,at:Number(m[2])})
      groups.set(name,group)
    }
    for (const [name,group] of groups) {
      if (group.length<burst) continue
      const files = group.sort((a,b) => a.at-b.at).map(f => f.file)
      const keep = new Set(Array.from({length:sampled},(_,i) => files[Math.round(i*(files.length-1)/(sampled-1))]))
      found.push({dir,name,files,keep})
    }
  }
  if (lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) walk(root)
  return found
}
// 本作各轮反馈、实验卡和其他说明里点过名的画面。结果 JSON 往往列出全部帧，不算点名。
function mentioned(game:string) {
  const names = new Set<string>()
  const walk = (dir:string) => {
    let entries
    try { entries = readdirSync(dir,{withFileTypes:true}) } catch { return }
    for (const e of entries) {
      const path = join(dir,e.name)
      if (e.isDirectory()) { if (!['node_modules','.pnpm','work','previous','accepted'].includes(e.name)) walk(path) }
      else if (e.isFile() && (/\.md$/i.test(e.name) || ['card.json','draft.json'].includes(e.name)))
        for (const word of readFileSync(path,'utf8').split(/[^\p{L}\p{N}_.-]+/u)) names.add(word.replace(/\.+$/,''))
    }
  }
  for (const part of ['revisions','experiments']) walk(join(game,part))
  // 可以写全名，也可以省掉扩展名。纯数字太容易撞上别的数，须写全名。
  return (file:string) => {
    const stem = file.slice(0,-extname(file).length)
    return names.has(file) || (!/^[\d.]+$/.test(stem) && names.has(stem))
  }
}
// 在原处留一份说明，回头看时知道少了哪些、为什么。
function thin({dir,name,files,keep}:Series) {
  const note = join(dir,'thinned.json')
  const before = existsSync(note) ? readJSON<{series:{name:string,total:number,kept:number}[]}>(note).series : []
  const total = Math.max(files.length,before.find(s => s.name===name)?.total ?? 0)
  writeJSON(note,{reason:'改版结束后抽稀连拍帧，录屏、结果数据和反馈点名的画面未动',at:new Date().toISOString(),
    series:[...before.filter(s => s.name!==name),{name,total,kept:keep.size}]})
  for (const file of files) if (!keep.has(file)) rmSync(join(dir,file),{force:true})
}

export type Tidied = {path:string, mb:number}
export type Frames = Tidied & {total:number, keep:number}
// frames 是要抽稀的连拍帧。kept 没有锁文件，删了未必能装回来。busy 里还有服务在运行。
export function tidy(roots:string[], apply:boolean) {
  const found:Tidied[] = [], frames:Frames[] = [], kept:string[] = [], busy:string[] = []
  for (const root of roots) {
    const seen = find(root)
    // 改版证据固定在 <作品>/revisions/<改版编号>/evidence。制作副本里的图片不动。
    const shots = basename(root)==='evidence' ? series(root) : []
    kept.push(...seen.kept)
    if (!seen.removable.length && !shots.length) continue
    const {left,held} = services(root)
    if (left.length || held.length) { busy.push(root); continue }
    for (const path of seen.removable) {
      found.push({path,mb:Math.round(size(path)/2**20)})
      if (apply) rmSync(path,{recursive:true,force:true})
    }
    const named = shots.length ? mentioned(resolve(root,'../../..')) : () => false
    for (const shot of shots) {
      for (const file of shot.files) if (named(file)) shot.keep.add(file)
      const gone = shot.files.filter(file => !shot.keep.has(file))
      if (!gone.length) continue
      const bytes = gone.reduce((sum,file) => sum+(lstatSync(join(shot.dir,file),{throwIfNoEntry:false})?.blocks ?? 0)*512,0)
      frames.push({path:join(shot.dir,shot.name),mb:Math.round(bytes/2**20),total:shot.files.length,keep:shot.keep.size})
      if (apply) thin(shot)
    }
  }
  return {found,frames,kept,busy}
}
// 签收或改版结束时顺手清理。清不掉不影响已经完成的结果。
export function tidyQuietly(roots:string[], log:Report) {
  try {
    const {found,frames} = tidy(roots,true)
    const cut = frames.reduce((sum,f) => sum+f.total-f.keep,0)
    if (found.length || cut) log('已精简：可重新安装的依赖 '+found.length+' 处，连拍帧 '+cut+' 张，共约 '+[...found,...frames].reduce((sum,d) => sum+d.mb,0)+' MB')
  } catch { log('精简未完成，不影响本次结果') }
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
