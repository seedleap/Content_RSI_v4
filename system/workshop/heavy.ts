// 构建、验收和封面截图很吃本机资源。同一游戏库的所有制作共用两个名额，本机明显有余量时放到四个，先到先得。
// 每个等待者只写和删自己的号牌，持有者崩溃或重启后号牌自动作废，不需要抢锁。
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { availableParallelism, loadavg } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { availableGB } from '../queue/gauge.ts'
import { calm } from '../queue/ramp.ts'
import { bootedAt } from './files.ts'
import type { Report } from './runtime.ts'

const places = 2, most = 4
// 用 1 分钟负载，刚忙起来就不再多放。Windows 不报负载，读数为 0 时不多放。
function roomy() {
  const load = loadavg()[0]
  return load>0 && load<calm(availableParallelism()) && availableGB()>=32
}
// 单次重活远短于此。更早的号牌属于卡死的进程或已被沿用的进程号，不再占位。
const stale = 2*60*60*1000

function valid(name:string) {
  const [at,pid] = name.split('-').map(Number)
  if (!(at>0 && pid>1) || Date.now()-at>stale || at<bootedAt()) return false
  try { process.kill(pid,0); return true } catch (e) { return (e as NodeJS.ErrnoException).code!=='ESRCH' }
}
export async function heavy<T>(library:string, signal:AbortSignal, log:Report, work:()=>Promise<T>, poll=500, spare=roomy):Promise<T> {
  signal.throwIfAborted()
  const dir = join(library,'.queue/heavy')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const ticket = String(Date.now()).padStart(15,'0')+'-'+process.pid+'-'+randomUUID().slice(0,8)
  writeFileSync(join(dir,ticket),'',{flag:'wx',mode:0o600})
  try {
    // 稍等同时到的号牌落盘，再按时间先后决定。
    await sleep(50,undefined,{signal})
    for (let told=false;; told=true) {
      const line = readdirSync(dir).filter(name => {
        if (name===ticket || valid(name)) return true
        rmSync(join(dir,name),{force:true})
        return false
      }).sort()
      const place = line.indexOf(ticket)
      if (place<places || (place<most && spare())) break
      if (!told) log('本机同时进行的构建和验收已满，排队等待')
      await sleep(poll,undefined,{signal})
    }
    return await work()
  } finally { rmSync(join(dir,ticket),{force:true}) }
}
