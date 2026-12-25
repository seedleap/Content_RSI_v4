import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkPrompt } from './claude.mjs'

function requireThat(ok,message) {
  if (!ok) throw Error(message)
}

function ledger(dir, readOnly) {
  if (!readOnly) mkdirSync(dir,{recursive:true,mode:0o700})
  const file=join(dir,'chat.sqlite')
  const folder=lstatSync(dir,{throwIfNoEntry:false})
  const stat=lstatSync(file,{throwIfNoEntry:false})
  requireThat((!folder || (folder.isDirectory() && !(folder.mode & 0o077))) &&
    (!stat || (stat.isFile() && stat.nlink===1)), '续接登记目录不安全。')
  if (readOnly && !stat) return
  const db=new DatabaseSync(file,{readOnly})
  db.exec('PRAGMA busy_timeout=4000')
  if (!readOnly) db.exec(`CREATE TABLE IF NOT EXISTS turns (
    token TEXT PRIMARY KEY, id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL,
    accepted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, UNIQUE(id,version)
  ) STRICT`)
  return db
}

export async function chatCommand({id,input,api,dir,state,dryRun}) {
  requireThat(/^\d{4,12}$/.test(id) && input && typeof input==='object' &&
    Object.keys(input).every(k=>['token','expectedVersion','model','effort','text'].includes(k)),
    '用法 chat 完整编号 --dry-run 或 --send，输入见 CHAT-READY.md。')
  const {expectedVersion,model,effort,text}=input
  requireThat(typeof input.token==='string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(input.token),'请提供显式 UUID token。')
  const token=input.token.toLowerCase()
  requireThat(Number.isSafeInteger(expectedVersion) && expectedVersion>0, 'expectedVersion 必须为正整数。')
  requireThat(typeof text==='string' && text.trim() && text.trim().length<=50000 && text.isWellFormed() && !text.includes('\0'),'请提供 1–50000 字的 text。')
  const m=state.models.find(x=>x.id===model)
  requireThat(m && m.levels.includes(effort),'请核对 model 和 effort。')
  if (m.provider==='claude') checkPrompt(text.trim())
  const current=state.projects.find(p=>p.id===id)
  const summary={id,token,dryRun,expectedVersion,model,effort,chars:text.trim().length,
    version:current?.version,status:current?.status,serverVersionGuard:state.chatVersionGuard===true}
  const digest=createHash('sha256').update(JSON.stringify([id,expectedVersion,model,effort,text])).digest('hex')
  function verify(p) {
    requireThat(p?.id===id && p.ready===true && p.status==='ready','作品尚未就绪，未发送。')
    requireThat(p.version===expectedVersion,'版本已变化，未发送。')
    requireThat(p.model===model && p.effort===effort && p.provider===m.provider,'型号或推理档与原作品不同，未发送。')
    requireThat(p.canFork===true,'工作台未确认可续接的原会话，未发送。')
  }
  function receipt(db) {
    const prev=db?.prepare('SELECT digest,token,accepted FROM turns WHERE token=? OR (id=? AND version=?)').get(token,id,expectedVersion)
    if (!prev) return
    requireThat(prev.token===token && prev.digest===digest,'该 UUID 或该作品版本已登记，禁止换内容或换 UUID 重发。')
    requireThat(prev.accepted,'已登记，结果未确认。禁止重发，请在工作台核对消息和状态。')
    return {...summary,replay:true,posted:false,accepted:true}
  }
  const existing=ledger(dir,true)
  try {
    const replay=receipt(existing)
    if (replay) return replay
  } finally {existing?.close()}
  verify(current)
  const db=dryRun ? null : ledger(dir,false)
  try {
    const before=await api(id)
    verify(before)
    requireThat(Array.isArray(before.messages),'无法核对消息，未发送。')
    if (dryRun) return {...summary,posted:false,replay:false}
    // Commit before network I/O. An interrupted process must not make a second attempt.
    const lock=db.prepare('INSERT OR IGNORE INTO turns(token,id,version,digest,created) VALUES(?,?,?,?,?)')
      .run(token,id,expectedVersion,digest,Date.now())
    if (!lock.changes) return receipt(db)
    try {
      const result=await api(id+'/chat',{expectedVersion,model,effort,text})
      const message=result?.messages?.[before.messages.length]
      requireThat(result?.id===id && result.model===model && result.effort===effort &&
        message?.role==='user' && message.text===text.trim(),'回执不匹配')
      db.prepare('UPDATE turns SET accepted=1 WHERE token=?').run(token)
      return {...summary,version:result.version,status:result.status,replay:false,posted:true,accepted:true}
    } catch {
      throw Error('续接 '+token+' 已登记，未确认是否受理。禁止重发，请核对原作品的消息与状态。')
    }
  } finally {db?.close()}
}
