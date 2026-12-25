// 只按目录或进程号定点查询，不枚举本机其他进程。工具缺失或查询失败时当作没有找到。
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { hub } from './opus.ts'
import type { Report } from './runtime.ts'

const windows = process.platform === 'win32'
const lsof = existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof'
function query(tool:string, args:string[]) {
  if (windows) return ''
  try {
    return execFileSync(tool,args,{encoding:'utf8',timeout:15000,maxBuffer:16*1024*1024,stdio:['ignore','pipe','ignore']})
  } catch (e) {
    // lsof 和 pgrep 在部分条件没有匹配时也以 1 退出，已查到的结果仍在输出里。
    return String((e as {stdout?:string}).stdout ?? '')
  }
}

// 服务的工作目录可能是源码里的任一层，依赖目录除外。
export function folders(root:string, depth=4) {
  const found:string[] = []
  const walk = (dir:string, left:number) => {
    if (found.length >= 1500) return
    let entries
    try { entries = readdirSync(dir,{withFileTypes:true}) } catch { return }
    found.push(dir)
    if (left) for (const e of entries) if (e.isDirectory() && e.name!=='node_modules' && e.name!=='.git') walk(join(dir,e.name),left-1)
  }
  walk(root,depth)
  return found
}

// 当前目录在 dirs 里的进程，返回进程号到目录的对应。
export function cwdIn(dirs:string[]) {
  const found = new Map<number,string>()
  if (!dirs.length) return found
  let pid = 0
  for (const line of query(lsof,['-w','-a','-d','cwd','-Fpn','--',...dirs]).split('\n')) {
    if (line[0]==='p') pid = Number(line.slice(1))
    else if (line[0]==='n' && pid>1) found.set(pid,line.slice(1))
  }
  return found
}
export type Row = {pid:number, ppid:number, rssMB:number, cpu:number, name:string}
export function rows(pids:Iterable<number>) {
  const list = [...pids], found = new Map<number,Row>()
  if (!list.length) return found
  for (const line of query('/bin/ps',['-o','pid=,ppid=,rss=,pcpu=,ucomm=','-p',list.join(',')]).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*?)\s*$/)
    if (m) found.set(+m[1],{pid:+m[1],ppid:+m[2],rssMB:+m[3]/1024,cpu:+m[4],name:m[5]})
  }
  return found
}
export const children = (pids:number[]) =>
  query('/usr/bin/pgrep',['-P',pids.join(',')]).split('\n').map(Number).filter(pid => pid>1)
// 连同自己的整棵进程树。
function tree(pids:Iterable<number>) {
  const all = new Set(pids)
  for (let level=[...all]; level.length;) {
    level = children(level).filter(pid => !all.has(pid))
    for (const pid of level) all.add(pid)
  }
  return all
}
function listening(pids:Iterable<number>) {
  const list = [...pids]
  if (!list.length) return []
  return query(lsof,['-w','-nP','-a','-iTCP','-sTCP:LISTEN','-Fp','-p',list.join(',')]).split('\n')
    .filter(line => line[0]==='p').map(line => Number(line.slice(1)))
}

// 会话程序和承载它的终端，以及会话启动工具自己的常驻进程。含有它们的进程树一律不动。
const session = /^(?:claude|codex|tmux|screen)|^\d+\.\d+\.\d+$/i
const hosted = (pids:number[]) => [...rows(pids).values()].some(row => session.test(row.name)) || pids.includes(process.pid) ||
  query('/bin/ps',['-o','command=','-p',pids.join(',')]).includes(dirname(dirname(hub())))
// 进程号加启动时刻才能认定是同一个进程。
const startOf = (pid:number) => query('/bin/ps',['-o','lstart=','-p',String(pid)]).trim()

// 本作目录里仍在监听端口的服务。left 已脱离启动它的会话，可以回收，held 还有上级进程管着。
// carried 是之前见过、当时还归会话管的服务，它的目录可能已经随草稿删除，按进程认。
export type Carried = Map<number,string>
export function services(work:string, carried:Carried=new Map()) {
  const own = new Set(cwdIn(folders(work)).keys())
  for (const [pid,start] of carried) if (start && startOf(pid)===start) own.add(pid)
  const table = rows(own), left = new Map<number,number[]>(), held:number[] = []
  for (const pid of listening(table.keys())) {
    let top = table.get(pid)
    for (let up; top && (up = table.get(top.ppid));) top = up
    if (!top || left.has(top.pid)) continue
    const members = top.ppid===1 ? [...tree([top.pid])] : []
    if (members.length && !hosted(members)) left.set(top.pid,members)
    else held.push(pid)
  }
  return {left:[...left.values()],held}
}

const alive = (pid:number) => { try { process.kill(pid,0); return true } catch { return false } }
// 回合结束后关掉会话留在本作目录里的服务。会话交付后可能还在收尾，先等它自己关，等不到就记下，下次再看。
export async function reclaim(work:string, log:Report, {patience=8000, grace=3000, carried=new Map() as Carried}={}) {
  if (windows) return 0
  let seen = services(work,carried)
  for (const end = Date.now()+patience; seen.held.length && Date.now()<end; seen = services(work,carried)) await sleep(500)
  const pids = seen.left.flat()
  for (const pid of pids) try { process.kill(pid,'SIGTERM') } catch { /* 已退出 */ }
  for (const end = Date.now()+grace; pids.some(alive) && Date.now()<end;) await sleep(100)
  // 进程号可能已被别的程序沿用，强行结束前再核对一次。
  if (pids.some(alive)) {
    const still = new Set(services(work,carried).left.flat())
    for (const pid of pids) if (still.has(pid)) try { process.kill(pid,'SIGKILL') } catch { /* 已退出 */ }
  }
  carried.clear()
  for (const pid of seen.held) carried.set(pid,startOf(pid))
  if (seen.left.length) log('已关闭会话留在本作目录里的服务 '+seen.left.length+' 个')
  if (seen.held.length) log('本作目录里还有 '+seen.held.length+' 个服务由会话或终端管着，未关闭')
  return seen.left.length
}
