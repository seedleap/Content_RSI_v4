import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const repo = resolve(import.meta.dirname, '../..')
// A yearless date may include February 29. Fixture IDs can use short names.
const monthDay = /(?:(?:0[13578]|1[02])31|(?:0[13-9]|1[0-2])30|(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]))/
const numbered = 'game_' + monthDay.source + '_(?!0000)[0-9]{4}'
export const newGameId = new RegExp('^' + numbered + '$')
export const validGame = new RegExp('^(?:' + numbered + '|[a-z0-9][a-z0-9-]{0,63})$')
export function nextGameId(root:string, date=new Date(), reserved:Iterable<string>=[]) {
  if (!Number.isFinite(date.getTime())) throw new Error('游戏编号的日期无效')
  const mm=String(date.getMonth()+1).padStart(2,'0')
  const dd=String(date.getDate()).padStart(2,'0')
  const prefix='game_'+mm+dd+'_'
  const used=new Set([...readdirSync(root),...reserved])
  for(let n=1;n<=9999;n++){
    const id=prefix+String(n).padStart(4,'0')
    if(!used.has(id))return id
  }
  throw new Error(mm+dd+' 的游戏编号 0001 至 9999 已用完')
}
export const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const readJSON = <T>(file: string) => JSON.parse(readFileSync(file, 'utf8')) as T
export function writeJSON(file: string, data: unknown) {
  const tmp = file + '.tmp-' + randomUUID()
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag:'wx', mode:0o600, flush:true })
  renameSync(tmp, file)
}

const exclude = new Set([
  '.git', 'node_modules', 'dist', '.loopit', '.env', '.npmrc', '.DS_Store', '.cache', '.vite',
  '.pnpm-store', '.npm', '.yarn-cache', '.tmp', '.turbo', 'coverage', '.playwright', '.screenshots',
])
function walk(root: string, visit: (path: string, name: string) => void, prefix = '') {
  if (!lstatSync(root).isDirectory()) throw new Error('需要真实的源目录，拒绝软链接')
  for (const entry of readdirSync(root, { withFileTypes:true })) {
    const n = entry.name
    if (/^(?:AGENTS(?:\.override)?\.md|\.agents|\.codex|\.claude|\.cursor)$/i.test(n)) continue
    if (exclude.has(n) || n.startsWith('.env') || /\.(?:tsbuildinfo|log|pem|key|sqlite)$/i.test(n)) continue
    const file = join(root,n)
    if (entry.isDirectory()) walk(file,visit,prefix+n+'/')
    else if (entry.isFile()) visit(file,prefix+n)
    else throw new Error('源目录含软链接或特殊文件 ' + prefix+n)
  }
}

export function copySource(from: string, to: string) {
  mkdirSync(to,{ recursive:true })
  walk(from,(file,name)=>{
    const dest = join(to,name)
    mkdirSync(dirname(dest),{recursive:true})
    copyFileSync(file,dest)
  })
}
function digestFiles(dir:string, include:(name:string)=>boolean) {
  const rows:[string,string][] = []
  walk(dir,(file,name)=>{ if(include(name))rows.push([name,sha(readFileSync(file))]) })
  rows.sort(([a],[b])=>a<b?-1:a>b?1:0)
  return sha(JSON.stringify(rows))
}
export function digestSource(dir:string) {
  return digestFiles(dir,()=>true)
}
// Used only for a reconciled service baseline. Never substitute for a full source digest.
export function nonClientDigest(dir:string) {
  return digestFiles(dir,name=>!name.startsWith('src/') || name.startsWith('src/room/'))
}
export function assertDigest(dir:string, digest:string) {
  if (!existsSync(dir) || digestSource(dir) !== digest) throw new Error('存档与验收记录不符，停止操作：'+dir)
}
export function gamePath(root:string,id:string) {
  if (!validGame.test(id)) throw new Error('游戏编号无效，请使用 game_MMDD_0001 至 game_MMDD_9999 或已有编号')
  const dir = join(root,id)
  if (!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) throw new Error('未找到游戏 '+id)
  return dir
}

// One writer per game, including publication. Never assume a timed-out live writer has stopped.
export async function withLock<T>(dir:string, fn:()=>Promise<T>):Promise<T> {
  const lock=join(dir,'.writer')
  const token=randomUUID()
  try {
    writeFileSync(lock,JSON.stringify({pid:process.pid,token}),{flag:'wx',mode:0o600})
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    throw Object.assign(new Error('此游戏有操作在进行，请先核实原进程和本机记录。'),{code:'EEXIST'})
  }
  try { return await fn() }
  finally { if (readJSON<{token:string}>(lock).token===token) rmSync(lock) }
}
export function recoverLock(dir:string) {
  const lock=join(dir,'.writer')
  if (!existsSync(lock)) return
  const {pid}=readJSON<{pid:number}>(lock)
  if (!Number.isSafeInteger(pid) || pid<1) throw new Error('锁信息损坏，请核对进程和发布记录')
  try { process.kill(pid,0) }
  catch(e) {
    if ((e as NodeJS.ErrnoException).code==='ESRCH') { rmSync(lock); return }
    throw e
  }
  throw new Error('原操作仍在运行，进程号 '+pid)
}
