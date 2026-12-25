// Opt in at creation only. The private ticket belongs to this one initial message.
import {createHash} from 'node:crypto'
import {lstatSync, realpathSync} from 'node:fs'
import {join} from 'node:path'

export const waits = Object.freeze([10000,30000,90000])
export class InputNotReady extends Error {
  constructor() { super('等待 Claude 输入框超时，未发送任务。可在原编号继续。') }
}

export function inputStamp(p,cwd) {
  const dir=lstatSync(cwd)
  const asset=p.asset && lstatSync(join(cwd,p.asset))
  if (!dir.isDirectory() || realpathSync(cwd)!==cwd || (asset && !asset.isFile()))
    throw Error('原目录或素材无法核对。')
  return createHash('sha256').update(JSON.stringify([p.id,p.created,cwd,dir.dev,dir.ino,p.model,p.effort,
    p.text,p.asset,asset && [asset.dev,asset.ino,asset.size,asset.ctimeMs]])).digest('hex')
}

function binding(p,cwd) {
  const s=p.session
  if (p.pending.recovery.stamp!==inputStamp(p,cwd) || p.version!==0 || p.ready || p.forkedFrom ||
      p.provider!=='claude' || p.messages.length!==1 || p.messages[0].role!=='user' ||
      !p.pending?.text || p.pending.text!==p.text || p.messages[0].text!==p.text ||
      !s?.sessionId || !s.slotId || s.established!==false || s.attached || s.termId ||
      s.sent || s.sentAt!=null || p.pending.recovery.attemptedSend) return null
  return createHash('sha256').update(JSON.stringify([p.pending.recovery.stamp,
    s.slotId,s.sessionId,s.internalSlot])).digest('hex')
}

export function recheck(p,cwd) {
  const r=p.pending?.recovery
  if (!r?.binding || !Number.isInteger(r.attempts) || r.attempts<1 || r.attempts>waits.length ||
      r.binding!==binding(p,cwd)) throw Error('原目录、输入或会话未通过核对，已停止自动恢复。')
}

export function planRetry(p,cwd,error) {
  const r=p.pending?.recovery
  if (!(error instanceof InputNotReady) || !r || r.attemptedSend || r.attempts>=waits.length) return false
  let proof
  try { proof=binding(p,cwd) } catch { return false }
  if (!proof || (r.attempts && r.binding!==proof)) return false
  r.binding=proof
  r.nextAt=Date.now()+waits[r.attempts++]
  r.phase='waiting'
  return true
}

export function publicRecovery(p) {
  const r=p.pending?.recovery
  if (!r) return {}
  const {attempts,checks,nextAt,attemptedSend}=r
  const phase=['error','stopping','halted'].includes(p.status) ? 'stopped' : r.phase
  return {recovery:{phase,attempts,checks,attemptedSend,...(phase==='waiting'||phase==='checking'?{nextAt}:{})}}
}
