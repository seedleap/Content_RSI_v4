import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SetupError, environmentFailure, run, safeLine, type Report } from './runtime.ts'

// 部署时 Creator 会运行同一个官方检查。签收前先跑，未通过的作品还能返修。
const missing = '找不到 Loopit 官方房间检查 check-room.mjs。请安装匹配的 Creator 工具包，或用 CONTENT_RSI_V4_ROOM_CHECK 指定其绝对路径。'
export function installedRoomCheck() {
  const override = process.env.CONTENT_RSI_V4_ROOM_CHECK
  if (override !== undefined && !isAbsolute(override)) throw new SetupError(missing)
  try {
    let script = override
    if (!script) {
      const binary = process.env.CONTENT_RSI_V4_LOOPIT_BIN
      const root = binary ? resolve(dirname(realpathSync(binary)), '../..') : join(homedir(), '.loopit-ops/toolkits/current')
      script = join(root, 'skills/loopit-game-colyseus/scripts/check-room.mjs')
    }
    const path = realpathSync(script)
    if (!lstatSync(path).isFile()) throw Error()
    return path
  } catch { throw new SetupError(missing) }
}

// 只保留规则名和经过校验的源码位置，不转述工具的原始输出。
export type RoomIssue = { code:string, file?:string, line?:number, message:string }
const rules = {
  saver_missing_flush:'未能确认退出时会写完存档。请让玩家离开、房间销毁或回合结束时调用对应存档对象的 flush()。',
  room_set_interval:'房间逻辑使用了循环定时器。请在固定步长的 step() 中更新，限制存档频率。',
  room_step_direct_write:'房间逐帧读写数据库。请在模拟时标记变更，在关键操作完成后集中保存。',
  dock_n_plus_one:'循环中逐项读取数据库。请改为批量查询或在循环前读取。',
} as const
const checks:[RegExp,string,string][] = [
  [/DB pressure gate failed/i,'db_pressure_failed','数据库读写检查未通过，请检查房间计时器、存档和循环查询。'],
  [/Invalid checks\/realtime-3d\.json/i,'invalid_renderer','请检查 checks/realtime-3d.json 中的多人实时场景配置。'],
  [/game\.ts is required/i,'room_entry_missing','找不到服务端 game.ts，请检查 public/colyseus.json 中的 serverDir 和房间入口。'],
  [/src\/view\.ts is required/i,'room_view_missing','缺少房间客户端入口 src/view.ts。'],
  [/cannot resolve tsx|dependencies are missing/i,'room_dependencies_missing','房间缺少运行依赖，请检查服务端开发依赖和 tsx。'],
  [/symlinks are not allowed/i,'room_symlink','房间源目录含不支持的符号链接。'],
  [/two-client connection or state-sync check failed/i,'room_sync_failed','官方双人连接或状态同步测试未通过，请检查入座、同步、断线回座和离开。'],
]
export function roomIssues(output:string):RoomIssue[] {
  const text = output.replace(/\x1b\[[0-9;]*m/g,'').replace(/\\r?\\n/g,'\n')
  const found:RoomIssue[] = []
  for (const match of text.matchAll(/\[(saver_missing_flush|room_set_interval|room_step_direct_write|dock_n_plus_one)\][ \t]*([^\r\n]{0,240})/gi)) {
    const code = match[1].toLowerCase() as keyof typeof rules
    const item:RoomIssue = {code,message:rules[code]}
    const location = /^((?:server|src\/server|backend\/src)\/(?:[\w-]{1,64}\/){0,8}[\w.-]{1,96}\.(?:[mc]?[jt]sx?)):(\d{1,7})\b/i.exec(match[2].replaceAll('\\','/'))
    if (location && +location[2] > 0 && !/(?:secret|password|credential|token|api[_-]?key|sk-)/i.test(location[1])) {
      item.file = location[1]
      item.line = Number(location[2])
    }
    if (!found.some(v => v.code===code && v.file===item.file && v.line===item.line)) found.push(item)
    if (found.length === 8) break
  }
  if (found.length || !/TWO-PLAYER CHECK FAILED|DB pressure gate failed/i.test(text)) return found
  for (const [pattern,code,message] of checks) if (pattern.test(text)) return [{code,message}]
  return [{code:'room_check_failed',message:'官方房间检查失败，请在本地复查房间入口和双人联机测试。'}]
}
// 返修要看到具体报错。只摘报错行和指向本作源码的调用位置，附上对应源码行。验收副本的路径改成相对路径，
// 其他绝对路径只留文件名，依赖和运行时内部的调用只计数，每行再按 safeLine 隐藏凭据。
const secretPath = /(?:secret|password|credential|token|api[_-]?key|sk-)/i
const errorLine = /\b(?:\w*Error|\w*Exception|ERR_[A-Z_]+|error TS\d+|ERROR|FAIL(?:ED|URE)?|failed|Unhandled|Uncaught|timed? ?out|expected|assert\w*)\b|^\s*\[[a-z_]+\]|[✗✘❌×]/i
const location = /(?<![\w@./…-])((?:[\w@.-]+\/)*[\w@.-]+\.(?:[mc]?[jt]sx?))(?::(\d{1,7})(?::\d{1,7})?|\((\d{1,7}),\d{1,7}\))/g
export function roomDetail(output:string, workspace:string) {
  const roots = [workspace]
  if (workspace.startsWith('/private/')) roots.push(workspace.slice(8))
  const clean = (line:string) => {
    let text = line.replace(/\x1b\[[0-9;]*m/g,'')
    for (const root of roots) text = text.split('file://'+root+'/').join('').split(root+'/').join('').split(root).join('.')
    text = text.replace(/(?<![\w:/.~-])(?:file:\/\/)?(?:\/[^\s/:()'"`]+)+\/([^\s/:()'"`]+)/g,'…/$1')
      .replace(/(?<![\w])[A-Za-z]:\\(?:[^\s\\:()'"`]+\\)+([^\s\\:()'"`]+)/g,'…\\$1')
    return safeLine(text.replace(location,(all,file:string)=>secretPath.test(file) ? '[路径已隐藏]' : all)).slice(0,300)
  }
  // 只认验收副本内真实存在的本作源码，不含依赖目录。
  const source = (file:string) => {
    if (file.startsWith('…') || file.startsWith('../') || /(^|\/)node_modules\//.test(file) || secretPath.test(file)) return
    try {
      const path = join(workspace, file)
      if (relative(workspace, path).startsWith('..') || !lstatSync(path).isFile()) return
      return readFileSync(path,'utf8').split(/\r?\n/)
    } catch { return }
  }
  const lines:string[] = [], shown = new Set<string>()
  let skipped = 0, size = 0
  const add = (line:string) => {
    if (!line || lines.includes(line) || lines.length >= 40 || size + line.length > 4000) return
    lines.push(line)
    size += line.length + 1
  }
  for (const raw of output.replace(/\\r?\\n/g,'\n').split(/\r?\n/)) {
    if (!raw.trim() || /^TWO-PLAYER CHECK PASSED\b/.test(raw)) continue
    const line = clean(raw)
    const frame = /^\s*at\s/.test(line)
    const places = [...line.matchAll(location)].flatMap(m => {
      const text = source(m[1])
      return text ? [{file:m[1], line:Number(m[2] ?? m[3]), text}] : []
    })
    if (frame && !places.length) { skipped++; continue }
    if (!frame && !places.length && !errorLine.test(line)) continue
    add(frame ? '  '+line.trim() : line)
    for (const place of places.slice(0,1)) {
      const key = place.file+':'+place.line
      const code = place.text[place.line - 1]
      if (shown.has(key) || shown.size >= 5 || code === undefined || !code.trim()) continue
      shown.add(key)
      add('    > '+place.line+' | '+safeLine(code).slice(0,200))
    }
  }
  if (skipped && lines.length) add('  （省略 '+skipped+' 条依赖或运行时内部的调用）')
  return lines.join('\n')
}
// 规则码汇总进失败原因，具体报错和源码位置另交给返修。
export class RoomCheckError extends Error {
  detail:string
  constructor(message:string, detail:string) { super(message); this.detail = detail }
}

const format = (issues:RoomIssue[]) =>
  issues.map(({code,file,line,message}) => '['+code+'] '+(file ? file+':'+line+' ' : '')+message).join(' ')

// 在已安装依赖的验收副本上直接运行工具包内的脚本，不接受作品自带的副本。
export async function verifyRoom(cwd:string, signal:AbortSignal, log:Report) {
  signal.throwIfAborted()
  const script = installedRoomCheck()
  const workspace = realpathSync(cwd)
  const inside = relative(workspace, script)
  if (!isAbsolute(inside) && !inside.startsWith('..'+sep)) throw new SetupError('不能用待验收游戏内的脚本代替官方房间检查')
  log('运行 Loopit 官方房间检查，核对数据库读写、双人同步和回座')
  const home = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-room-'))
  let output = '', passed = false, failed = false
  const collect = (line:string) => {
    if (/^TWO-PLAYER CHECK PASSED\b/.test(line)) passed = true
    if (line.includes('TWO-PLAYER CHECK FAILED')) failed = true
    if (output.length < 65536) output += line.slice(0,4096)+'\n'
  }
  try {
    try {
      await run(process.execPath, [script,'--workspace',workspace], workspace, signal, collect, {
        timeout:150000, error:collect, env:{
          HOME:home, PATH:process.env.PATH ?? '', LANG:process.env.LANG ?? 'C', TMPDIR:home, TEMP:home, TMP:home, CI:'true',
          ...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {}),
        },
      })
    } catch (e) {
      if (signal.aborted || environmentFailure(e)) throw e
      if (e instanceof Error && e.message.startsWith('执行超时'))
        throw new RoomCheckError('官方房间检查超过 150 秒，请检查双人入座、同步和回座', roomDetail(output, workspace))
      failed = true
    }
    const issues = roomIssues(output)
    if (issues.length) throw new RoomCheckError('Loopit 官方房间检查未通过。'+format(issues), roomDetail(output, workspace))
    if (failed) throw new RoomCheckError('Loopit 官方房间检查未通过。'+format([{code:'room_check_failed',message:'官方房间检查失败，请在本地复查房间入口和双人联机测试。'}]), roomDetail(output, workspace))
    // 正常退出却没有结论，说明工具包与工坊不匹配，不是作品错误。
    if (!passed) throw new SetupError('官方房间检查没有给出 TWO-PLAYER CHECK 结论，请核对 Creator 工具包版本')
    log('Loopit 官方房间检查通过')
  } finally { rmSync(home,{recursive:true,force:true}) }
}
