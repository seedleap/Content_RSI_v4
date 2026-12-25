import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const privateDir = fileURLToPath(new URL('./.playdesk', import.meta.url))

export function tagFile(dir = privateDir, { readOnly = false } = {}) {
  if (!readOnly) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'tags.sqlite')
  const s = lstatSync(dir)
  const db = lstatSync(file, { throwIfNoEntry: false })
  if (!s.isDirectory() || s.mode & 0o077 || (db && (!db.isFile() || db.nlink !== 1)))
    throw Error('请检查标签目录权限和文件类型。')
  return file
}

export function customTags(values = []) {
  if (!Array.isArray(values)) throw Error('tags 必须是字符串数组。')
  const tags = new Set()
  for (const value of values) {
    if (typeof value !== 'string' || !value.isWellFormed() || !value.trim() || value.trim().normalize().length > 64 ||
        /[\p{Cc}\u2028\u2029]/u.test(value))
      throw Error('标签需为 1–64 字的单行文字。')
    tags.add(value.trim().normalize())
  }
  if (tags.size > 32) throw Error('每款游戏最多 32 个自定义标签。')
  return [...tags]
}

export function autoTags(p) {
  const tags = []
  if (p.model) tags.push('模型:' + p.model)
  if (p.effort) tags.push('推理:' + p.effort)
  if (p.device) tags.push('来源:' + p.device)
  if (Number.isFinite(p.created)) {
    const date = new Date(p.created)
    const pad = (n) => String(n).padStart(2, '0')
    tags.push('日期:' + date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()))
  }
  return tags
}

// The CLI uses its own connection. Desk attaches the same file so initial tags
// and the official batch commit together, without rewriting any project bodies.
export function tagStore(file, connection, { readOnly = false } = {}) {
  const db = connection || new DatabaseSync(file, { readOnly })
  db.exec('PRAGMA busy_timeout=5000')
  if (connection) db.prepare('ATTACH DATABASE ? AS labels').run(file)
  const schema = connection ? 'labels' : 'main'
  const items = schema + '.custom_tags'
  const batches = schema + '.cli_batches'
  if (!readOnly) db.exec(`
    CREATE TABLE IF NOT EXISTS ${items}(id TEXT PRIMARY KEY, tags TEXT NOT NULL, batch TEXT);
    CREATE TABLE IF NOT EXISTS ${batches}(token TEXT PRIMARY KEY, digest TEXT NOT NULL, ids TEXT)
  `)
  const select = db.prepare('SELECT tags, batch FROM ' + items + ' WHERE id=?')
  function read(id) {
    const row = select.get(id)
    return { tags: row ? JSON.parse(row.tags) : [], batch: row?.batch }
  }
  const close = () => db.close()
  if (readOnly) return { read, close }
  const insert = db.prepare(`INSERT INTO ${items}(id,tags,batch) VALUES(?,?,?)
    ON CONFLICT(id) DO UPDATE SET batch=excluded.batch WHERE batch IS NULL`)
  const update = db.prepare(`INSERT INTO ${items}(id,tags) VALUES(?,?)
    ON CONFLICT(id) DO UPDATE SET tags=excluded.tags`)
  function write(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return {
    read,
    init(id, tags, token) {
      insert.run(id, JSON.stringify(tags), token)
    },
    edit(id, next, expected) {
      return write(() => {
        if (JSON.stringify(read(id).tags) !== JSON.stringify(expected))
          throw Error('标签已变更，请刷新后重试。')
        const tags = customTags(next)
        update.run(id, JSON.stringify(tags))
        return tags
      })
    },
    reserve(token, digest) {
      db.prepare('INSERT OR IGNORE INTO ' + batches + '(token,digest) VALUES(?,?)').run(token, digest)
      const row = db.prepare('SELECT * FROM ' + batches + ' WHERE token=?').get(token)
      if (row.digest !== digest) throw Error('该 UUID 已用于其他输入，请核对原批次。')
      return row.ids && JSON.parse(row.ids)
    },
    finish(token, rows, ids) {
      write(() => {
        ids.forEach((id, i) => this.init(id, rows[i].tags, token))
        db.prepare('UPDATE ' + batches + ' SET ids=? WHERE token=?').run(JSON.stringify(ids), token)
      })
    },
    close,
  }
}
