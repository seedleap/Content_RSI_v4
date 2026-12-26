// 本机余量和单款占用的测量。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { freemem, loadavg, totalmem } from 'node:os'
import { children, cwdIn, folders, rows } from '../workshop/processes.ts'

// load 是 5 分钟平均负载，lately 是 1 分钟的。
export type Gauge = {freeGB:number, load:number, lately:number}
const GB = 1e9
// macOS 的空闲页不含可随时回收的文件缓存，按总内存减去应用、联动和压缩内存估算。
export function availableGB(text?:string) {
  try {
    if (process.platform==='darwin') {
      const stat = text ?? execFileSync('/usr/bin/vm_stat',{encoding:'utf8',timeout:5000})
      const page = Number(stat.match(/page size of (\d+) bytes/)![1])
      const pages = (name:string) => Number(stat.match(new RegExp('^'+name+':\\s+(\\d+)','m'))![1])
      return (totalmem()-page*(pages('Anonymous pages')+pages('Pages wired down')+pages('Pages occupied by compressor')))/GB
    }
    if (process.platform==='linux') return Number(readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+) kB/m)![1])*1024/GB
  } catch { /* 用系统给的空闲值 */ }
  return freemem()/GB
}
// 停派看 5 分钟平均，短暂的尖峰不算。加款还要看 1 分钟的，刚加的几款三分钟内在 5 分钟平均里还显不出一半。
export const gauge = ():Gauge => {
  const [lately,load] = loadavg()
  return {freeGB:availableGB(),load,lately}
}

export type Running = {id:string, work?:string, pid?:number}
// 每款正在用的内存和核数：制作进程的整棵树，加上在本作工作目录里的会话及其子进程。共用的看片浏览器不计入。
export function usage(running:Running[]) {
  const dirs = new Map<string,string>(), owner = new Map<number,string>()
  for (const {id,work,pid} of running) {
    if (pid) owner.set(pid,id)
    if (work) for (const dir of folders(work,2)) dirs.set(dir,id)
  }
  for (const [pid,dir] of cwdIn([...dirs.keys()])) if (dirs.has(dir)) owner.set(pid,dirs.get(dir)!)
  const seen = rows(owner.keys())
  for (let level=[...seen.keys()]; level.length;) {
    const next = rows(children(level).filter(pid => !seen.has(pid)))
    for (const [pid,row] of next) {
      seen.set(pid,row)
      const id = owner.get(row.ppid)
      if (id && !owner.has(pid)) owner.set(pid,id)
    }
    level = [...next.keys()]
  }
  const total = new Map<string,{memoryMB:number,cores:number}>()
  for (const [pid,row] of seen) {
    const id = owner.get(pid)
    if (!id) continue
    const sum = total.get(id) ?? {memoryMB:0,cores:0}
    total.set(id,{memoryMB:sum.memoryMB+row.rssMB,cores:sum.cores+row.cpu/100})
  }
  for (const [id,{memoryMB,cores}] of total) total.set(id,{memoryMB:Math.round(memoryMB),cores:Math.round(cores*10)/10})
  return total
}
