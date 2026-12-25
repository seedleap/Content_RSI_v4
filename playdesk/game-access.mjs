import { appendFileSync, constants, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, quote } from 'shell-quote'

// Bind the project once at dispatch. Never take its identity from the requested workdir.
export function accessCommand(cwd, data) {
  return quote([
    process.execPath,
    fileURLToPath(import.meta.url),
    cwd,
    ...(data ? [join(data, 'access.log')] : []),
  ])
}

const comparable = (s) => s.normalize('NFC').toLowerCase()
const contains = (base, file) => file === base || file.startsWith(base === '/' ? '/' : base + '/')

// Resolve the existing prefix, including links, even for a glob or a not-yet-created file.
function physical(path) {
  let part = path
  while (part !== '/') {
    try {
      return join(realpathSync.native(part), path.slice(part.length))
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENAMETOOLONG'].includes(e.code)) throw e
      part = dirname(part)
    }
  }
  return path
}

function pathsFor(project) {
  const id = basename(project)
  if (!/^\d{4,}$/.test(id) || realpathSync(project) !== join(realpathSync(dirname(project)), id))
    throw new Error('Invalid project')
  const roots = new Set([comparable(dirname(project)), comparable(realpathSync(dirname(project)))])
  const cache = new Map()
  function forbidden(path, recursive) {
    const target = comparable(path)
    for (const root of roots) {
      if (target === root || (recursive && contains(target, root))) return true
      if (!target.startsWith(root + '/')) continue
      const child = target.slice(root.length + 1).split('/')[0]
      if (child !== id && (/^\d+$/.test(child) || /[*?[\]{}$]/.test(child))) return true
    }
    return false
  }
  return (value, from, recursive = false) => {
    if (!value || typeof value !== 'string' || value.length > 4096 || value.includes('\0')) return false
    if (/^file:\/\//i.test(value)) value = fileURLToPath(value)
    if (/^\w+:\/\//.test(value)) return false
    const expanded = value
      .replace(/^~(?=\/|$)|^\$(?:HOME|\{HOME\})(?=\/|$)/, homedir())
      .replace(/^\$(?:PWD|\{PWD\}|\(pwd\))(?=\/|$)/, from)
    const path = resolve(from, expanded)
    if (forbidden(path, recursive)) return true
    const raw = (expanded.startsWith('/') ? '' : from + '/') + expanded
    if (!cache.has(raw)) cache.set(raw, physical(raw))
    if (forbidden(cache.get(raw), recursive)) return true
    // A glob in an earlier component can also enumerate the games directory.
    const glob = path.search(/[*?[\]{}]/)
    if (glob >= 0) {
      const parent = comparable(physical(dirname(path.slice(0, glob) + '_')))
      for (const root of roots) if (parent !== '/' && parent !== root && contains(parent, root)) return true
    }
    return false
  }
}

// Keep data in here-documents out of the shell parser. Inspect literal embedded
// paths separately, including paths in inline Python/JS and script bodies.
function shellLines(text) {
  const lines = []
  let end
  for (const line of text.replace(/\\\n/g, '').split('\n')) {
    if (end) {
      if (line.trim() === end) end = undefined
      else lines.push({ body: line })
      continue
    }
    const doc = /<<-?\s*['"]?([A-Za-z_]\w*)['"]?\s*$/.exec(line)
    if (doc) end = doc[1]
    lines.push(line)
  }
  return lines
}

function checkEmbedded(text, cwd, blocked) {
  const literal =
    /(?:^|[\s"'=(:,<>])((?:file:\/\/\/|\/|~\/|\$(?:HOME|PWD|\{HOME\}|\{PWD\})\/|(?:\.\.\/)+(?:\d{4,}|[*?[\]{}]|newgame))[^'"()\s;|<>,\x60]*)/gm
  for (const [, path] of text.matchAll(literal)) {
    if (path.length > 1 && blocked(path, cwd)) return true
  }
  return (
    /(?:listdir|scandir|readdir(?:Sync)?|Path|glob|open|[pP]ath\.join)\s*\(\s*['"]\.\.\/?['"]/.test(text) &&
    blocked('..', cwd)
  )
}

function checkShell(text, cwd, blocked, depth = 0) {
  if (depth > 6) return true
  const vars = new Map([['HOME', homedir()]])
  const stack = []
  for (const line of shellLines(text)) {
    if (typeof line !== 'string') {
      if (checkEmbedded(line.body, cwd, blocked)) return true
      continue
    }
    if (/\$\{PWD%\/\*\}|\$\(\s*dirname\s+["']?\$(?:PWD|\{PWD\})/.test(line) && blocked('..', cwd)) return true
    const words = parse(line.replace(/\$\(\s*pwd\s*\)/g, '$PWD'), (k) => '$' + k)
    let cmd = '',
      recursive = false,
      shell = false,
      nested = false,
      nextDir
    for (const token of [...words, { op: ';' }]) {
      if (token.op && token.op !== 'glob') {
        if (token.op === '(') stack.push(cwd)
        if (nextDir) cwd = nextDir
        if (token.op === ')' && stack.length) cwd = stack.pop()
        nextDir = undefined
        cmd = ''
        recursive = false
        shell = nested = false
        continue
      }
      if (token.comment !== undefined) break
      const word = (token.pattern ?? token).replace(/\$(?:\{(\w+)\}|(\w+))/g, (raw, braced, bare) => {
        const key = braced || bare
        return key === 'PWD' ? cwd : (vars.get(key) ?? raw)
      })
      if (!word) continue
      if (nested) {
        if (checkShell(word, cwd, blocked, depth + 1)) return true
        nested = false
        continue
      }
      if (/^(?:sh|zsh|bash|dash|ksh|fish)$/.test(basename(word))) shell = true
      if (shell && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(word)) nested = true
      if (checkEmbedded(word, cwd, blocked)) return true
      const assignment = /^([a-zA-Z_]\w*)=(.*)$/s.exec(word)
      if (assignment) vars.set(assignment[1], assignment[2])
      const arg = (assignment?.[2] ?? word).replace(/^--?[\w-]+=/, '')
      if (!cmd && !assignment) {
        cmd = basename(word)
        recursive = /^(?:find|rg|fd|tree|du|rsync)$/.test(cmd)
      }
      if (/^-[a-zA-Z]*[Rr]/.test(word) || word === '--recursive') recursive = true
      if (!arg || arg.startsWith('-')) continue
      if (blocked(arg, cwd, recursive)) return true
      if ((cmd === 'cd' || cmd === 'pushd') && word !== cmd && basename(word) !== cmd)
        nextDir = resolve(cwd, arg.replace(/^~\//, homedir() + '/'))
    }
  }
  return false
}

export function deniesGameAccess(project, event) {
  const blocked = pathsFor(project)
  const input = event.tool_input
  if (!input || typeof input !== 'object') return true
  const initial = event.cwd || project
  if (blocked(input.workdir || input.cwd, initial)) return true
  const cwd = resolve(initial, input.workdir || input.cwd || initial)
  if (blocked(cwd, project)) return true
  const name = event.tool_name || ''
  if (name === 'apply_patch') {
    for (const [, file] of (input.command || input.patch || '').matchAll(
      /^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm,
    ))
      if (blocked(file, cwd)) return true
  } else if (input.command || input.cmd) {
    const command = input.command || input.cmd
    if (checkShell(Array.isArray(command) ? command.join(' ') : command, cwd, blocked)) return true
  }
  const recursive = /glob|grep|search_files|list_directory/i.test(name)
  if (name === 'Glob' && blocked(input.pattern, resolve(cwd, input.path || '.'), true)) return true
  function walk(value, key) {
    if (typeof value === 'string') {
      return (
        /(?:paths?|files?|dir(?:ectory)?|workdir|root|folder|uri|url|source|destination)$/i.test(key) &&
        blocked(value, cwd, recursive)
      )
    }
    if (Array.isArray(value)) return value.some((x) => walk(x, key))
    return value && typeof value === 'object' && Object.entries(value).some(([k, v]) => walk(v, k))
  }
  return !!walk(input, '')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , project, log] = process.argv
  let denied = true
  try {
    denied = deniesGameAccess(project, JSON.parse(readFileSync(0, 'utf8')))
  } catch {}
  if (denied)
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: '禁止列出游戏库或访问其他游戏目录。请移除跨项目操作后重试。',
        },
      }) + '\n',
    )
  // No commands, prompts, filenames or terminal contents are stored here.
  if (log)
    try {
      appendFileSync(
        log,
        new Date().toISOString() + ' ' + basename(project) + ' ' + (denied ? 'deny' : 'pass') + '\n',
        { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, mode: 0o600 },
      )
    } catch {}
}
