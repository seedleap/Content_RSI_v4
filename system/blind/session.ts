// 制作中的盲玩：接入后另开一个全新的 AI 会话试玩本作，提示词原样使用 method/prompts/blind.md。工坊只负责
// 在临时副本上启动游戏并确认它能正常打开，浏览器里怎么玩由试玩会话自己决定。报告和试玩
// 会话 ID 交给原制作会话，是否优化由它决定。改版、验收和发布不在这里。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { digestSource, home, readJSON, writeJSON } from '../workshop/files.ts'
import type { Actor } from '../workshop/ledger.ts'
import type { Request } from '../workshop/opus.ts'
import { SetupError, environmentFailure, safeLine, type Report } from '../workshop/runtime.ts'
import { launch as preview } from '../workshop/preview.ts'
import { reclaim } from '../workshop/processes.ts'

type Tokens = {input_tokens:number, output_tokens:number}
export type Engine = (req:Request) => Promise<{id:string, result:string, tokens?:Tokens}>
export type Launch = (source:string, digest:string, signal:AbortSignal) => Promise<{url:string, close:() => Promise<void>}>
export type Blind = {status:'played', thread:string, digest:string} | {status:'skipped', problem:string, digest:string}

// The game copy's dev server stops after an hour, so the session ends before it.
const limit = 50 * 60 * 1000
// Package downloads that fail on the network are the machine's problem, as in the checks.
const offline = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_\d+|ERR_PNPM_NO_OFFLINE_TARBALL)\b/
const inside = (path:string, root:string) => path === root || path.startsWith(root + sep)
const message = (e:unknown) => safeLine(e instanceof Error ? e.message : String(e))

// The game opens when its address answers with a web page.
async function opens(url:string, signal:AbortSignal) {
  const response = await fetch(url, {signal: AbortSignal.any([signal, AbortSignal.timeout(30000)])})
  const page = await response.text()
  if (!response.ok) throw new Error('游戏地址返回 ' + response.status)
  if (!/<html|<!doctype html/i.test(page)) throw new Error('游戏地址没有返回网页')
}

// An empty folder outside the repository and the game library to start from.
function room(library:string) {
  const base = realpathSync(tmpdir())
  for (const root of [realpathSync(home), realpathSync(library)])
    if (inside(base, root)) throw new Error('盲玩目录必须位于仓库与游戏库之外，请检查临时目录')
  const folder = mkdtempSync(join(base, 'Content_RSI_v4-blind-'))
  mkdirSync(join(folder, 'play'), {mode: 0o700})
  return folder
}

export type BlindOptions = {
  source:string, library:string, actor:Actor, prompt:string,
  signal:AbortSignal, log:Report, engine:Engine, launch?:Launch, onThread?:(id:string) => void,
}
type Played = Blind & {report?:string, tokens?:Tokens}
// A game that cannot start or open is skipped. The machine's own problems, a stop or a
// session that hands in no report are errors, and the caller continues later.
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
  let reply:Awaited<ReturnType<Engine>>
  try {
    try { await opens(game.url, o.signal) } catch (e) {
      if (o.signal.aborted) throw e
      return {status: 'skipped', problem: '游戏未能正常打开，未进行盲玩：' + message(e), digest}
    }
    const folder = room(o.library)
    try {
      reply = await o.engine({cwd: join(folder, 'play'), actor: o.actor, phase: 'blind', prompt: o.prompt,
        signal: o.signal, log: o.log, game: game.url, timeout: limit, onThread: id => o.onThread?.(id)})
    } finally {
      await reclaim(folder, o.log)
      rmSync(folder, {recursive: true, force: true})
    }
  } finally { await game.close().catch(() => {}) }
  o.signal.throwIfAborted()
  if (!reply.result.trim()) throw new Error('盲玩未完成：试玩会话没有给出报告')
  return {status: 'played', thread: reply.id, digest, report: reply.result, tokens: reply.tokens}
}

// The report is written before the result, which marks the blind session as done.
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
  if (!['played', 'skipped'].includes(blind?.status)) throw new Error('盲玩记录有误：' + file)
  if (blind.status === 'played' && !existsSync(join(folder, 'blind.md'))) throw new Error('盲玩报告缺失：' + folder)
  return blind
}
export const blindReport = (folder:string) => readFileSync(join(folder, 'blind.md'), 'utf8')

// What the original session receives: the prompt the tester had, its session ID and its report as written.
export function replyPrompt(thread:string, report:string, prompt:string) {
  return 'The workshop opened a separate, brand-new AI session to playtest the current version of this game. The prompt it received was: "' + prompt + '"\n\n' +
    'Playtest session ID: ' + thread + '\n\nPlaytest report:\n-----\n' + report.trim() + '\n-----\n\nWhether to make improvements based on it is up to you.'
}
