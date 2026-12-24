import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { blindStep, finished, invoke, produce, type Turn } from './codex.ts'
import { foundationDigest } from './foundation.ts'
import { knownChecks, logState, readMethod, type Game } from './ledger.ts'
import type { Report } from './runtime.ts'
import { workPath } from './workspace.ts'
import type { Launch } from '../blind/session.ts'

type Step = 'create'|'seal'|'multiplayer'|'integrate'|'blind'|'reply'|'check'|'repair'|'recheck'
const names:Record<Step,string> = {
  create:'首轮制作', seal:'原型封存', multiplayer:'本地多人', integrate:'接入', blind:'盲玩', reply:'原会话处理盲玩反馈',
  check:'验收', repair:'返修', recheck:'返修后验收',
}

// Locate an unfinished production from durable records only. A finished turn is never
// dispatched again, and the repair count is never reset. A local check that reached
// a verdict with no repair left ends the production. An unfinished blind session is
// played again by a new session; the original session's reply continues in its thread.
export function resumePoint(dir:string, g:Game) {
  if (g.current || g.run.phase==='done') throw new Error('本作已通过验收，无需续作')
  const done = (label:Turn) => finished(dir,g,label)
  const method = readMethod(dir,g.run.methodId)
  const step:Step = g.run.phase==='create'
    ? g.prototype ? method.multiplayer ? 'multiplayer' : 'integrate' : done('create') ? 'seal' : 'create'
    : g.run.phase==='multiplayer' ? done('multiplayer') ? 'integrate' : 'multiplayer'
    : !done('integrate') ? 'integrate' : !g.run.repairs ? blindStep(dir,g) ?? 'check' : done('repair') ? 'recheck' : 'repair'
  const reason = g.problem ? '：'+g.problem : ''
  if (g.status==='blocked' || g.status==='failed') {
    if (step==='recheck') throw new Error('返修后验收仍未通过，返修次数已用完，不再续作'+reason)
    if (step==='seal') throw new Error('首轮结果未能封存为原型，不再续作'+reason)
  }
  if (!knownChecks(method.checksHash)) throw new Error('验收方法已变化，无法按原方法续作，请核对原任务')
  // 接入前还没有放入底座，须与建档时一致。
  if (g.run.phase!=='integrate' && method.foundationHash!==foundationDigest()) throw new Error('1214 底座已变化，无法按原方法续作')
  if (g.run.phase==='create') {
    // workPath refuses a missing or relocated draft. Never open a replacement.
    if (!g.prototype && g.draft) {
      const touched = readdirSync(workPath(dir,g)).some(name=>name!==g.video && name!=='.tmp')
      if (touched && !g.threadId) throw new Error('首轮工作区已有文件但没有会话记录，无法按原会话续作')
    }
  } else if (!lstatSync(g.run.phase==='multiplayer' ? join(dir,'work') : join(dir,'work','loopit'),{throwIfNoEntry:false})?.isDirectory()) {
    throw new Error('工作副本缺失，无法续作')
  }
  // The turn that may already have reached the original thread.
  const resumed:Turn|undefined = step==='create' ? (g.threadId ? 'create' : undefined)
    : step==='multiplayer' || step==='integrate' ? (g.run.phase===step ? step : undefined)
    : step==='reply' ? 'reply' : step==='repair' ? 'repair' : undefined
  return {step,resumed}
}

export function canResume(dir:string, g:Game) {
  try { resumePoint(dir,g); return true } catch { return false }
}

// Call under the game's writer lock, after recovering an interrupted switch.
export async function resumeTurns(dir:string, g:Game, signal:AbortSignal, log:Report, engine=invoke,
  verifier?:Parameters<typeof produce>[5], launch?:Launch) {
  signal.throwIfAborted()
  const {step,resumed} = resumePoint(dir,g)
  log('从'+names[step]+'继续'+(resumed ? '，沿用原会话' : '')+'，已用返修 '+g.run.repairs+' 次')
  g.status = step==='create' || step==='seal' ? 'creating'
    : step==='multiplayer' || (step==='integrate' && g.run.phase!=='integrate') ? 'prototype' : 'integrating'
  delete g.problem
  logState(dir,g,'resumed')
  return produce(dir,g,signal,log,engine,verifier,resumed,launch)
}
