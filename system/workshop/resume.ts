import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { logState, readMethod, type Game } from './ledger.ts'
import { invoke, supported } from './opus.ts'
import { digestSource } from './files.ts'
import { integrationThread, untouchedFoundation } from './game.ts'
import { foundationFor } from './ownFoundation.ts'
import { blindStep, finished, integrated, produce, type Turn } from './produce.ts'
import type { Report } from './runtime.ts'
import { heldBack } from './scene.ts'
import { workPath } from './workspace.ts'
import type { Launch } from '../blind/session.ts'

type Step = 'create'|'seal'|'integrate'|'blind'|'reply'|'check'|'repair'|'recheck'
const names:Record<Step,string> = {
  create:'首轮制作', seal:'原型封存', integrate:'接入', blind:'盲玩', reply:'原会话处理盲玩反馈',
  check:'验收', repair:'返修', recheck:'返修后验收',
}

// Locate an unfinished production from durable records only. A finished turn is never
// dispatched again, and the repair count is never reset. A build that failed after its
// repair is checked again first; only another failure starts the next repair. An unfinished
// blind session is played again by a new session; the original session's reply continues in its thread.
export function resumePoint(dir:string, g:Game) {
  if (g.current || g.run.phase==='done') throw new Error('本作已通过验收，无需续作')
  const done = (label:Turn) => finished(dir,g,label)
  const method = readMethod(dir,g.run.methodId)
  supported(method.actor)
  const step:Step = g.run.phase==='create'
    ? g.prototype ? 'integrate' : done('create') ? 'seal' : 'create'
    : !integrated(dir,g) ? 'integrate' : !g.run.repairs ? blindStep(dir,g) ?? 'check' : done('repair') ? 'recheck' : 'repair'
  if (step==='seal' && (g.status==='blocked' || g.status==='failed'))
    throw new Error('首轮结果未能封存为原型，不再续作'+(g.problem ? '：'+g.problem : ''))
  // 还没装底座的用现行版，装过的用自存的那份。验收必定拒绝的作品不能先派发模型。
  foundationFor(dir,g)
  if (g.run.phase==='create') {
    // workPath refuses a missing or relocated draft. Never open a replacement.
    if (!g.prototype && g.draft) {
      const work = workPath(dir,g)
      const touched = () => readdirSync(work).some(name=>name!==g.video && name!=='.tmp' &&
        !(g.merged && name==='loopit' && untouchedFoundation(dir,g,work)))
      if (!g.threadId && touched()) throw new Error('首轮工作区已有文件但没有会话记录，无法按原会话续作')
    }
  } else if (!lstatSync(join(dir,'work','loopit'),{throwIfNoEntry:false})?.isDirectory()) {
    throw new Error('工作副本缺失，无法续作')
  }
  // 底座就位和 CLI 报出 thread.started 之间可能中断。尚未绑定时才允许首发。
  const separate=method.integrationActor && g.run.phase==='integrate'
  if(separate){
    const account=g.run.integration
    if(step==='integrate' && account?.initialDigest && !account.threadId){
      if(digestSource(join(dir,'work'))!==account.initialDigest)throw new Error('接入工作副本已有改动但没有会话记录')
    }else integrationThread(g)
  }
  // The turn that may already have reached the original thread.
  const resumed:Turn|undefined = step==='create' ? (g.threadId ? 'create' : undefined)
    : step==='integrate' ? (g.run.phase===step && (!separate || g.run.integration?.threadId) ? step : undefined)
    : step==='reply' ? 'reply' : step==='repair' ? 'repair' : undefined
  return {step,resumed}
}

// 返修后验收仍未通过，或因同一报错太多而没有派返修。可以按原编号续办，但要由人决定，自动续办的一方不该接着派。
export const needsDecision = (dir:string, g:Game) =>
  g.status==='failed' && g.run.phase==='integrate' && ((g.run.repairs>0 && finished(dir,g,'repair')) || heldBack(dir,g))

export function canResume(dir:string, g:Game) {
  try { resumePoint(dir,g); return true } catch { return false }
}

// Call under the game's writer lock, after recovering an interrupted switch.
export async function resumeTurns(dir:string, g:Game, signal:AbortSignal, log:Report, engine=invoke,
  verifier?:Parameters<typeof produce>[5], launch?:Launch) {
  signal.throwIfAborted()
  const {step,resumed} = resumePoint(dir,g)
  log('从'+names[step]+'继续'+(resumed ? '，沿用原会话' : '')+'，已返修 '+g.run.repairs+' 次')
  g.status = step==='create' || step==='seal' ? 'creating'
    : step==='integrate' && g.run.phase!=='integrate' ? 'prototype' : 'integrating'
  delete g.problem
  logState(dir,g,'resumed')
  return produce(dir,g,signal,log,engine,verifier,resumed,launch)
}
