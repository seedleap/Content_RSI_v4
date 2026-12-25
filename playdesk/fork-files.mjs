import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

// Clone ordinary project files only. A child gets its own per-directory tool configuration.
const ignored = new Set([
  '.git',
  '.claude',
  '.codex',
  '.agents',
  '.mcp.json',
  'claude.md',
  'claude.local.md',
  'agents.md',
  '.ds_store',
  '.cache',
  '.venv',
  '.npmrc',
  '.netrc',
  'node_modules',
  '__pycache__',
])

export function copyGame(source, target) {
  if (!lstatSync(source).isDirectory() || !lstatSync(target).isDirectory()) throw new Error('项目目录无效')
  function visit(from, to) {
    for (const name of readdirSync(from)) {
      if (ignored.has(name.toLowerCase()) || /^\.env(?:\.|$)/i.test(name)) continue
      const src = join(from, name),
        out = join(to, name)
      const st = lstatSync(src)
      if (st.isDirectory()) {
        mkdirSync(out, { mode: 0o700 })
        visit(src, out)
      } else if (st.isFile() && st.nlink === 1) {
        copyFileSync(src, out, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      } else {
        throw new Error('项目含有链接或特殊文件')
      }
    }
  }
  visit(source, target)
  return forkStamp(target)
}

// A trust dialog may appear on first resume. Only accept the untouched, freshly
// created tree. Claude's own settings are checked separately against the exact defaults.
export function forkStamp(dir) {
  dir = realpathSync(dir)
  const digest = createHash('sha256')
  function visit(path) {
    for (const name of readdirSync(path).sort()) {
      if (path === dir && name === '.claude') continue
      const file = join(path, name)
      const s = lstatSync(file, { bigint: true })
      if (!s.isDirectory() && (!s.isFile() || s.nlink !== 1n)) throw new Error('分支文件已变更')
      digest.update(JSON.stringify([file, String(s.ino), String(s.ctimeNs), String(s.size)]))
      if (s.isDirectory()) visit(file)
    }
  }
  visit(dir)
  return digest.digest('hex')
}
