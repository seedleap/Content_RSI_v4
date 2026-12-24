// 已签收作品单独盲玩。是否改版、何时验收和发布由外层决定：外层先用 revise 准备改版副本，
// 这里在副本的临时拷贝上让全新会话试玩，再把报告和试玩会话 ID 交给原制作会话，由它决定
// 是否在这份副本里优化。每次盲玩的材料在 games/<编号>/blind/<盲玩编号>/，中断后再次运行续办。
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { continuation, productionActor, invoke } from '../workshop/codex.ts'
import { digestSource, readJSON, writeJSON } from '../workshop/files.ts'
import { now, readGame, readMethod } from '../workshop/ledger.ts'
import type { Report } from '../workshop/runtime.ts'
import { revisionState } from '../revision.ts'
import { blindPlay, blindPrompt, blindReport, readBlind, replyPrompt, saveBlind, type Engine, type Launch } from './session.ts'

type Run = {id:string, revision:string, base:string, prompt:string, startedAt:string, replying?:boolean}
const folder = (dir:string, id:string) => join(dir, 'blind', id)
const workOf = (dir:string, revision:string) => join(dir, 'revisions', revision, 'work')
const file = (path:string) => existsSync(path) ? path : undefined

function latest(dir:string) {
  const root = join(dir, 'blind')
  if (!existsSync(root)) return
  return readdirSync(root).filter(id => /^[a-f0-9-]{36}$/.test(id) && existsSync(join(root, id, 'run.json')))
    .map(id => readJSON<Run>(join(root, id, 'run.json'))).sort((a, b) => a.startedAt < b.startedAt ? -1 : 1).at(-1)
}
function summary(dir:string, run:Run) {
  const f = folder(dir, run.id), seen = readBlind(f), work = workOf(dir, run.revision), reply = file(join(f, 'reply.md'))
  return {id: run.id, revision: run.revision, status: seen?.status ?? 'pending',
    thread: seen?.status === 'played' ? seen.thread : undefined, problem: seen?.status === 'skipped' ? seen.problem : undefined,
    report: file(join(f, 'blind.md')), reply, changed: reply && existsSync(work) ? digestSource(work) !== run.base : undefined}
}
// The latest standalone blind run of this game, for status.
export function latestBlind(dir:string) {
  const run = latest(dir)
  return run && summary(dir, run)
}

// Call under the game's writer lock.
export async function blindExisting(dir:string, signal:AbortSignal, log:Report, deps:{engine?:Engine, launch?:Launch} = {}) {
  const engine = deps.engine ?? invoke
  const g = readGame(dir)
  if (!g.current || g.status !== 'ready' || g.run.phase !== 'done')
    throw new Error('还没有签收成品。新作在接入后自动盲玩，制作中断请用 resume 续作')
  if (!g.threadId) throw new Error('缺少原制作会话，无法把盲玩报告交给它')
  const r = revisionState(dir)
  if (r?.phase !== 'editing' && r?.phase !== 'checked')
    throw new Error('没有在途的改版副本。是否改版由外层决定，先用 npm run -s revise -- ' + g.gameId + ' --plain 或 --card 准备副本，再运行 blind')
  const method = readMethod(dir, g.run.methodId)
  const work = workOf(dir, r.id)
  const last = latest(dir)
  let run = last && last.revision === r.id && !existsSync(join(folder(dir, last.id), 'reply.md')) &&
    readBlind(folder(dir, last.id))?.status !== 'skipped' ? last : undefined
  if (run) log('续办盲玩 ' + run.id)
  else {
    run = {id: randomUUID(), revision: r.id, base: digestSource(work), prompt: blindPrompt(), startedAt: now()}
    mkdirSync(folder(dir, run.id), {recursive: true})
    writeJSON(join(folder(dir, run.id), 'run.json'), run)
  }
  const f = folder(dir, run.id)
  let seen = readBlind(f)
  if (!seen) seen = saveBlind(f, await blindPlay({source: work, library: dirname(dir), actor: productionActor, prompt: run.prompt,
    signal, log, engine, launch: deps.launch, onThread: id => log('盲玩会话 ' + id)}))
  if (seen.status === 'skipped') {
    log(seen.problem)
    return {gameId: basename(dir), ...summary(dir, run)}
  }
  // The original session continues in its own thread, on the revision copy the outer layer prepared.
  if (!existsSync(join(f, 'reply.md'))) {
    const resumed = run.replying === true
    run.replying = true
    writeJSON(join(f, 'run.json'), run)
    const prompt = replyPrompt(seen.thread, blindReport(f), run.prompt)
    const reply = await engine({cwd: work, actor: method.actor, phase: 'revise', thread: g.threadId, resumed,
      prompt: resumed ? continuation(prompt) : prompt, review: g.video ? undefined : {url: g.url, record: join(f, 'review.jsonl')}, signal, log,
      onThread: id => { if (id !== g.threadId) throw new Error('会话与原制作记录不一致') }})
    if (reply.id !== g.threadId) throw new Error('会话与原制作记录不一致')
    writeFileSync(join(f, 'reply.md'), reply.result, {mode: 0o600})
    signal.throwIfAborted()
  }
  return {gameId: basename(dir), ...summary(dir, run)}
}
