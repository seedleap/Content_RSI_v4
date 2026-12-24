import { constants, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { logState, type Game } from './ledger.ts'

// 每次返修派发前，把整个 work/ 存为 snapshots/repair-<次数>/。返修会话不设沙箱，可能改到 loopit/ 以外，
// 所以存整个工作副本。软链接、点文件照原样保留，能让验收失败的内容也要能存下来，不能用封存用的 copySource。
// 只略过可重装的依赖、构建产物和缓存。
const rebuilt = new Set(['node_modules','dist','.pnpm-store','.npm','.yarn-cache','.cache','.vite','.turbo',
  'coverage','.playwright','.screenshots'])
const root = (dir:string) => join(dir,'snapshots')
const present = (path:string) => lstatSync(path,{throwIfNoEntry:false})!==undefined

function copyWork(from:string, to:string) {
  cpSync(from,to,{recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE,filter:path=>{
    const entry = lstatSync(path)
    return entry.isFile() || ((entry.isDirectory() || entry.isSymbolicLink()) && !rebuilt.has(basename(path)))
  }})
}
// 先在旁边写完再改名，有这个名字就是完整的一份。
function place(dir:string, from:string, dest:string) {
  const temp = mkdtempSync(join(dir,'.snapshot-'))
  try {
    copyWork(from,temp)
    renameSync(temp,dest)
  } finally { rmSync(temp,{recursive:true,force:true}) }
}

export function snapshots(dir:string) {
  return present(root(dir)) ? readdirSync(root(dir)).filter(name=>/^(?:repair|replaced)-\d+$/.test(name))
    .sort((a,b)=>a.localeCompare(b,'en',{numeric:true})) : []
}

// 返修中断后续作时工作副本可能已改了一半，已有的快照不再覆盖。
export function keepSnapshot(dir:string, repair:number) {
  const name = 'repair-'+repair, dest = join(root(dir),name)
  if (present(dest)) return
  mkdirSync(root(dir),{recursive:true})
  place(dir,join(dir,'work'),dest)
  return name
}

// 把未签收作品的工作副本换回某份快照。换下的副本整个移到 snapshots/replaced-<序号>/，同样可以再换回来。
// 只换文件，不派发会话，返修次数不变。在作品写锁内调用。
export function restoreSnapshot(dir:string, g:Game, choice?:string) {
  if (g.current || g.run.phase!=='integrate') throw new Error('只有接入后尚未签收的作品可以换回快照，已签收的作品请用 revise')
  const names = snapshots(dir)
  const name = choice===undefined ? names.findLast(n=>n.startsWith('repair-')) : /^\d+$/.test(choice) ? 'repair-'+choice : choice
  if (!name || !names.includes(name))
    throw new Error(names.length ? '没有这份快照，可选 '+names.join('、') : '本作还没有返修快照')
  const work = join(dir,'work'), temp = mkdtempSync(join(dir,'.snapshot-'))
  let replaced:string|undefined
  try {
    copyWork(join(root(dir),name),temp)
    // 上次换到一半时 work/ 可能已经移走，直接放回即可。
    if (present(work)) {
      replaced = 'replaced-'+(Math.max(0,...names.filter(n=>n.startsWith('replaced-')).map(n=>Number(n.slice(9))))+1)
      renameSync(work,join(root(dir),replaced))
    }
    renameSync(temp,work)
  } finally { rmSync(temp,{recursive:true,force:true}) }
  g.run.restored = name
  g.status = 'integrating'
  delete g.problem
  delete g.evidence
  logState(dir,g,'restored')
  return {snapshot:name,replaced}
}
