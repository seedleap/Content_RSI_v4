import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { abandoned, bootedAt, readJSON, writeJSON } from './files.ts'

// 关键节点取自本作的 runs.jsonl，序号就是记录的行号，只增不改。等待方凭上次的序号取新节点，
// 不读制作日志，也不占写锁。其余记录（建档、会话、开始验收等）只推进序号，不作为节点。
// multiplayer 只见于已签收的旧三轮作品，留着供从头列出记录。
const nodes:Record<string,string> = {
  'session-reset':'原槽位长期限额，已换新会话续作',
  prototype:'首轮完成，原型已封存', multiplayer:'本地多人完成', integrate:'接入完成', blind:'盲玩结束', 'blind-reply':'原会话已处理盲玩反馈',
  'repair-started':'验收未通过，交原会话返修', 'repair-held':'同一报错出现在多款作品上，没有派返修，等用户决定', repair:'返修完成，开始复验', accepted:'验收通过，已签收',
  failed:'验收未通过，制作停止', blocked:'制作受阻', interrupted:'制作已中断',
}
// 这些节点之后进程通常马上结束，或紧跟着进入返修。
export const stopping = ['failed','blocked','interrupted']
export type Milestone = {seq:number, action:string, text:string, at:string, minutes:number, problem?:string}

export function progress(dir:string, after=0) {
  const file = join(dir,'runs.jsonl')
  const lines = existsSync(file) ? readFileSync(file,'utf8').split('\n') : []
  // 最后一行可能正在写入，没有换行结尾就留到下次。
  const rows = lines.slice(0,-1)
  if (!Number.isSafeInteger(after) || after<0) throw new Error('--after 需要非负整数序号')
  if (after>rows.length) throw new Error('序号 '+after+' 超出本作记录（共 '+rows.length+' 条）')
  const milestones:Milestone[] = []
  for (let i=after; i<rows.length; i++) {
    let row:{action?:string, at?:string, elapsedMs?:number, problem?:string, repairs?:number}
    try { row = JSON.parse(rows[i]) } catch { continue }
    const text = row?.action && nodes[row.action]
    if (!text) continue
    const next = row.action==='repair-started' || row.action==='repair-held', failed = next || stopping.includes(row.action!)
    // 验收失败紧接着就是返修或停下等决定，只报后面这一条。
    if (next && milestones.at(-1)?.action==='failed' && milestones.at(-1)!.seq===i) milestones.pop()
    const nth = row.action!.startsWith('repair') && row.action!=='repair-held' && row.repairs!>1 ? '（第 '+row.repairs+' 次返修）' : ''
    milestones.push({seq:i+1, action:row.action!, text:text+nth, at:String(row.at??''), minutes:Math.round((row.elapsedMs??0)/60000),
      ...(failed && row.problem ? {problem:row.problem} : {})})
  }
  return {seq:rows.length, milestones}
}

// 写锁里的进程还在，就算本作仍有操作在进行。锁文件正在写入时按仍在进行处理。
export function writer(dir:string):number|undefined {
  const lock = join(dir,'.writer')
  if (!existsSync(lock) || abandoned(lock)) return
  let pid:number
  try { pid = readJSON<{pid:number}>(lock).pid } catch { return existsSync(lock) ? 0 : undefined }
  if (!Number.isSafeInteger(pid) || pid<1) return
  try { process.kill(pid,0) } catch (e) { if ((e as NodeJS.ErrnoException).code==='ESRCH') return }
  return pid
}

// 最近一次 --detach 的后台进程留下的结果。有些拒绝和本机问题不进制作记录，只有它知道原因。
export type Background = {kind:'make'|'resume', pid:number, startedAt:string, endedAt?:string, exitCode?:number, status?:string, problem?:string}
const record = (dir:string) => join(dir,'detached.json')
export const forgetBackground = (dir:string) => rmSync(record(dir),{force:true})
export const noteBackground = (dir:string, note:Background) => writeJSON(record(dir),note)
export function background(dir:string):Background|undefined {
  if (!existsSync(record(dir))) return
  let note:Background
  try { note = readJSON<Background>(record(dir)) } catch { return }
  if (note.endedAt) return note
  // 没来得及写下结果就没了，比如被强行结束。
  try { if (Date.parse(note.startedAt)<bootedAt()) throw new Error('已重启'); process.kill(note.pid,0); return note }
  catch { return {...note,problem:'后台进程异常退出，没有留下结果，请用 status 核对后再续办'} }
}
