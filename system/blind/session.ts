// 盲玩：另开一个全新的 AI 会话，只给它竖屏手机上的游戏画面和触控，提示词原样使用
// method/prompts/blind.md。工坊在临时副本上启动游戏，会话的报告由工坊保存，再连同
// 试玩会话 ID 交给原制作会话，由它自主决定是否优化。判断会话是否真的玩过只看试玩记录。
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { Request } from '../workshop/codex.ts'
import { digestSource, readJSON, repo, writeJSON } from '../workshop/files.ts'
import type { Actor } from '../workshop/ledger.ts'
import { SetupError, environmentFailure, safeLine, type Report } from '../workshop/runtime.ts'
import { launch as preview } from '../workshop/preview.ts'
import { played } from './record.ts'

export const blindPrompt = () => readFileSync(join(repo, 'method/prompts/blind.md'), 'utf8').trim()
export type Engine = (req:Request) => Promise<{id:string, result:string, tokens?:{input_tokens:number, output_tokens:number}}>
export type Launch = (source:string, digest:string, signal:AbortSignal) => Promise<{url:string, close:() => Promise<void>}>
export type Blind =
  | {status:'played', thread:string, frames:number, touches:number, digest:string}
  | {status:'skipped', problem:string, digest:string}

// The blind session's own clock. The game copy's dev server stops after an hour.
const limit = 50 * 60 * 1000
// Package downloads that fail on the network are the machine's problem, as in the checks.
const offline = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_\d+|ERR_PNPM_NO_OFFLINE_TARBALL)\b/
const inside = (path:string, root:string) => path === root || path.startsWith(root + sep)
const message = (e:unknown) => safeLine(e instanceof Error ? e.message : String(e))

// An empty folder outside the repository and the game library, so the session starts
// with nothing but the prompt and the phone.
function room(library:string) {
  const base = realpathSync(tmpdir())
  for (const root of [realpathSync(repo), realpathSync(library)])
    if (inside(base, root)) throw new Error('盲玩目录必须位于仓库与游戏库之外，请检查临时目录')
  const folder = mkdtempSync(join(base, 'Content_RSI_v4-blind-'))
  mkdirSync(join(folder, 'play'), {mode: 0o700})
  return folder
}

export type BlindOptions = {
  source:string, library:string, record:string, actor:Actor, prompt:string,
  signal:AbortSignal, log:Report, engine:Engine, launch?:Launch, onThread?:(id:string) => void,
}
// Starts the game from a temporary copy of source, hands the phone to a new session and
// checks the record afterwards. A game that cannot start is skipped and left to the checks.
// The machine's own problems, a stop or a session that never played are errors to resume.
type Played = Blind & {report?:string, tokens?:{input_tokens:number, output_tokens:number}}
export async function blindPlay(o:BlindOptions):Promise<Played> {
  o.signal.throwIfAborted()
  const digest = digestSource(o.source)
  o.log('盲玩：在临时副本上启动游戏')
  let game:Awaited<ReturnType<Launch>>
  try {
    game = await (o.launch ?? preview)(o.source, digest, o.signal)
  } catch (e) {
    if (o.signal.aborted) throw e
    const problem = message(e)
    if (e instanceof SetupError || environmentFailure(e) || offline.test(problem))
      throw new SetupError('盲玩所需的本机环境异常，修复后用原编号续办：' + problem)
    return {status: 'skipped', problem: '游戏未能启动，未进行盲玩：' + problem, digest}
  }
  const folder = room(o.library)
  const session = randomUUID()
  appendFileSync(o.record, '', {mode: 0o600})
  let reply:Awaited<ReturnType<Engine>>
  try {
    reply = await o.engine({cwd: join(folder, 'play'), actor: o.actor, phase: 'blind', prompt: o.prompt,
      signal: o.signal, log: o.log, game: {url: game.url, record: o.record, session}, timeout: limit,
      onThread: id => o.onThread?.(id)})
  } finally {
    await game.close().catch(() => {})
    rmSync(folder, {recursive: true, force: true})
  }
  o.signal.throwIfAborted()
  const seen = played(o.record, session)
  const reason = seen.error ? '，试玩工具报告：' + seen.error : seen.calls ? '' : '，会话没有调用试玩工具'
  if (!seen.frames && seen.error && /^browserType\.launch:/.test(seen.error))
    throw new SetupError('盲玩所需的本机环境异常，修复后用原编号续办：' + seen.error)
  if (!seen.frames) throw new Error('盲玩未完成：试玩会话没有看到游戏画面' + reason)
  if (!seen.touches) throw new Error('盲玩未完成：试玩会话没有触控游戏' + reason)
  if (!reply.result.trim()) throw new Error('盲玩未完成：试玩会话没有给出报告')
  o.log('盲玩完成：看到画面 ' + seen.frames + ' 张，触控 ' + seen.touches + ' 次')
  return {status: 'played', thread: reply.id, frames: seen.frames, touches: seen.touches, digest, report: reply.result, tokens: reply.tokens}
}

// The report is written before the result, which marks the blind step as done.
export function saveBlind(folder:string, blind:Played) {
  mkdirSync(folder, {recursive: true})
  const {report, tokens: _, ...result} = blind
  if (result.status === 'played') writeFileSync(join(folder, 'blind.md'), report ?? '', {mode: 0o600})
  writeJSON(join(folder, 'blind.json'), result)
  return result
}
export function readBlind(folder:string) {
  const file = join(folder, 'blind.json')
  if (!existsSync(file)) return undefined
  const blind = readJSON<Blind>(file)
  if (blind?.status === 'played' && !existsSync(join(folder, 'blind.md'))) throw new Error('盲玩报告缺失：' + dirname(file))
  if (!['played', 'skipped'].includes(blind?.status)) throw new Error('盲玩记录有误：' + file)
  return blind
}
export const blindReport = (folder:string) => readFileSync(join(folder, 'blind.md'), 'utf8')

// What the original session receives: the report as written and the blind session's ID.
// It decides by itself whether to change anything. scope says where it may edit.
export function replyPrompt(scope:'integrate'|'revise', thread:string, report:string, prompt:string) {
  const files = scope === 'integrate' ? ' loopit/ 下的本作源码' : '当前目录内的本作源码'
  return '工坊另开了一个全新的 AI 会话试玩本作当前版本。它只能看竖屏手机上的游戏画面并用触控操作，' +
    '没有看过源码、README、测评或本会话的内容，收到的提示词是「' + prompt + '」。\n\n' +
    '试玩会话 ID：' + thread + '\n\n试玩报告原文：\n-----\n' + report.trim() + '\n-----\n\n' +
    '请你自主决定是否优化、采纳哪些建议。需要优化时只修改' + files + '，保持验收标准和测试有效，改完重新竖屏触控试玩；' +
    '不需要优化就不要改动文件。最后说明采纳和未采纳的建议及理由。'
}
