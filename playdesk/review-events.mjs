import { randomUUID } from 'node:crypto'

export const eventSchema = `CREATE TABLE IF NOT EXISTS review_events (
  token TEXT PRIMARY KEY, id TEXT NOT NULL, version INTEGER NOT NULL,
  reviewer TEXT NOT NULL, nickname TEXT NOT NULL, kind TEXT NOT NULL,
  comment TEXT, started INTEGER, durationMs INTEGER, reason TEXT, updated INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS review_game ON review_events(id,version,updated)`

export function events(db, people, present, validate, name) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_events'").get()
  function history() {
    if (!exists) return []
    const names = people()
    return db.prepare('SELECT * FROM review_events ORDER BY updated DESC,rowid DESC').all().map(r=>present(r,names))
  }
  function append(data, p) {
    const {token,id,version,reviewer,kind,nickname=''} = data || {}
    const names = people()
    validate(typeof token === 'string' && /^[a-f0-9]{32}$/.test(token), '请求标识无效。')
    validate(typeof reviewer === 'string' && (Object.hasOwn(names,reviewer) || /^guest-[a-f0-9]{32}$/.test(reviewer)), '请确认试玩身份。')
    validate(typeof id === 'string' && /^\d{4,}$/.test(id) && Number.isSafeInteger(version) && version>0, '作品版本无效。')
    const row = {token,id,version,reviewer,nickname:Object.hasOwn(names,reviewer)?'':name(nickname),kind,
      comment:null, started:null, durationMs:null, reason:null}
    if (kind === 'comment') {
      validate(typeof data.comment === 'string' && data.comment.trim() && data.comment.length<=4000 &&
        data.comment.isWellFormed() && !data.comment.includes('\0'), '请输入 1–4000 字评论。')
      row.comment = data.comment.trim()
    } else {
      const {started,durationMs,reason} = data
      validate(kind === 'play' && Number.isSafeInteger(started) && started>0 &&
        Number.isSafeInteger(durationMs) && durationMs>=0 && durationMs<=604800000 &&
        ['idle','switch','return','reload','hidden','leave','identity','close','offline'].includes(reason),
        '试玩时段无效。')
      Object.assign(row,{started,durationMs,reason})
    }
    const lookup = db.prepare('SELECT * FROM review_events WHERE token=?')
    if (!lookup.get(token)) {
      // A delayed exit may arrive after a newer game build has replaced this one.
      validate(p && p.id===id && (kind==='play' ? version<=p.version :
        version===p.version && p.status==='ready' && p.ready), '作品版本已变化，请刷新核对。')
      db.prepare(`INSERT INTO review_events (token,id,version,reviewer,nickname,kind,comment,started,durationMs,reason,updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(token) DO NOTHING`).run(...Object.values(row),Date.now())
    }
    const stored = lookup.get(token)
    validate(Object.keys(row).every(k=>row[k]===stored[k]),'请求标识已用于其他内容。')
    return present(stored,names)
  }
  return {history,append}
}

export const newToken = () => randomUUID().replaceAll('-','')

export function activityStats(rows) {
  const totals = new Map()
  for (const r of rows) {
    if (!totals.has(r.reviewer)) totals.set(r.reviewer,{reviewer:r.reviewer,name:r.name,internal:r.internal,
      comments:0, segments:0, durationMs:0, longestMs:0})
    const t = totals.get(r.reviewer)
    if (r.comment) t.comments++
    if (r.kind==='play') {
      t.segments++
      t.durationMs+=r.durationMs
      t.longestMs=Math.max(t.longestMs,r.durationMs)
    }
  }
  const people = [...totals.values()]
  function sum(group) {
    return group.reduce((s,t)=>({
      comments:s.comments+t.comments, segments:s.segments+t.segments,
      durationMs:s.durationMs+t.durationMs, longestMs:Math.max(s.longestMs,t.longestMs),
    }),{comments:0,segments:0,durationMs:0,longestMs:0})
  }
  return {...sum(people),people,internal:sum(people.filter(p=>p.internal)),other:sum(people.filter(p=>!p.internal))}
}
