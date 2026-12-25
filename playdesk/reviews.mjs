import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { autoTags, privateDir, tagFile, tagStore } from './tags.mjs'
import { eventSchema, events } from './review-events.mjs'

export class ReviewError extends Error {}
const requireValid = (ok, msg) => { if (!ok) throw new ReviewError(msg) }
const staff = { jieyu: '杰宇', tanhui: '坛辉', member3: '庆彬' }

export function projectList(state, dir = privateDir) {
  let legacy
  try {
    if (!state.tagAPI && existsSync(join(dir, 'tags.sqlite')))
      legacy = tagStore(tagFile(dir, { readOnly: true }), undefined, { readOnly: true })
    const first = new Map()
    const projects = state.projects.map(p => {
      const { tags = [], batch } = state.tagAPI ? p : legacy?.read(p.id) || {}
      if (batch && (!first.has(batch) || +first.get(batch) > +p.id)) first.set(batch, p.id)
      const { id, version, model, effort, status, ready, batchFirst } = p
      return { id, version, model, effort, status, ready, tags, batch, batchFirst, problem:p.problem, text:p.text, filename:p.filename, asset:p.asset, autoTags:p.autoTags ?? autoTags(p),
        ...(state.recoveryAPI===true && p.recovery ? {recovery:p.recovery} : {}) }
    })
    for (const p of projects) p.batchFirst ??= first.get(p.batch)
    return projects
  } finally { legacy?.close() }
}

export const playable = p => p?.status === 'ready' && p.ready === true && /^\d{4,}$/.test(p.id) &&
  Number.isSafeInteger(p.version) && p.version > 0

function name(value) {
  requireValid(typeof value === 'string' && value.isWellFormed() && !/\p{Cc}/u.test(value) &&
    value.trim().length <= 24, '称呼最多 24 字，请使用单行文字。')
  return value.trim()
}
export function openReviews(dir = privateDir, readOnly = false) {
  const file = join(dir, 'reviews.sqlite')
  if (!readOnly) mkdirSync(dir, { mode: 0o700, recursive: true })
  const s = lstatSync(dir, { throwIfNoEntry: false })
  const f = lstatSync(file, { throwIfNoEntry: false })
  if ((s && (!s.isDirectory() || s.mode & 0o077)) || (f && (!f.isFile() || f.nlink !== 1)))
    throw Error('评价存储路径不安全。')
  if (readOnly && !f) return { members: () => ({ ...staff }), list: () => [], timeline: () => [], close() {} }
  const db = new DatabaseSync(file, { readOnly })
  db.exec('PRAGMA busy_timeout=4000')
  if (!readOnly) db.exec(`
    CREATE TABLE IF NOT EXISTS reviewers (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT NOT NULL, version INTEGER NOT NULL, reviewer TEXT NOT NULL, nickname TEXT NOT NULL,
      score INTEGER CHECK(score BETWEEN 0 AND 100), comment TEXT NOT NULL, revision INTEGER NOT NULL,
      updated INTEGER NOT NULL, PRIMARY KEY(id, version, reviewer)
    ) STRICT;
  `)
  if (!readOnly) db.exec(eventSchema)
  function members() {
    return { ...staff, ...Object.fromEntries(db.prepare('SELECT id,name FROM reviewers').all().map(r => [r.id,r.name])) }
  }
  function present(r, people) {
    const internal = Object.hasOwn(people, r.reviewer)
    return { ...r, internal, name: internal ? people[r.reviewer] : r.nickname || '试玩者 ' + r.reviewer.slice(-5) }
  }
  function list() {
    const people = members()
    return db.prepare('SELECT * FROM reviews ORDER BY updated DESC, id, reviewer').all().map(r => present(r, people))
  }
  function save(data, project) {
    const { id, version, reviewer, nickname = '', score = null, comment = '', revision } = data || {}
    requireValid(playable(project) && id === project.id && version === project.version, '作品或版本已变化，请刷新后核对。')
    const internal = Object.hasOwn(staff, reviewer)
    requireValid(typeof reviewer === 'string' && (internal || /^guest-[a-f0-9]{32}$/.test(reviewer)), '请选择试玩身份。')
    requireValid(Number.isSafeInteger(revision) && revision >= 0, '请提供当前 revision，首次为 0。')
    requireValid(score === null || (Number.isInteger(score) && score >= 0 && score <= 100), '分数应为 0–100 的整数或留空。')
    requireValid(typeof comment === 'string' && comment.isWellFormed() && !comment.includes('\0') &&
      comment.length <= 4000, '评论最多 4000 字。')
    requireValid(score !== null || comment.trim(), '请填写评论或给分。')
    const args = [id, version, reviewer, internal ? '' : name(nickname), score, comment.trim(), revision + 1, Date.now()]
    const row = revision === 0
      ? db.prepare('INSERT INTO reviews VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *').get(...args)
      : db.prepare(`UPDATE reviews SET nickname=?,score=?,comment=?,revision=?,updated=?
          WHERE id=? AND version=? AND reviewer=? AND revision=? RETURNING *`).get(...args.slice(3), id, version, reviewer, revision)
    requireValid(row, '此身份已有更新，请刷新核对后再保存。')
    return present(row, members())
  }
  const activity = events(db, members, present, requireValid, name)
  function timeline() {
    const old = list().map(({score, ...row}) => ({...row, kind:row.comment ? 'comment' : 'legacy', legacy:true}))
    return [...activity.history(),...old].sort((a,b)=>b.updated-a.updated)
  }
  return {
    list, save, members, timeline, append:activity.append,
    rename(id, value) {
      const label = name(value)
      requireValid(Object.hasOwn(staff, id) && label, '请使用内部成员 ID 和非空显示名。')
      db.prepare('INSERT OR REPLACE INTO reviewers VALUES(?,?)').run(id, label)
      return members()
    },
    close: () => db.close(),
  }
}
