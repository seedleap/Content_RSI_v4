// 已签收作品单独盲玩。沿用同作改版：在改版副本上让全新会话盲玩，报告和试玩会话 ID
// 交给原制作会话，由它自主决定是否在副本里优化。有改动就按 revise --check 验收，失败时
// 原会话返修一次。公开仍须获授权后运行 revise --publish，这里从不发布。
// 每次盲玩的材料在 games/<编号>/blind/<盲玩编号>/，中断后再次运行按原编号续办。
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { continuation, defaultActor, invoke } from '../workshop/codex.ts'
import { digestSource, readJSON, writeJSON } from '../workshop/files.ts'
import { now, readGame, readMethod } from '../workshop/ledger.ts'
import { installedRoomCheck } from '../workshop/roomCheck.ts'
import { environmentFailure, safeLine, type Report } from '../workshop/runtime.ts'
import { revise, revisionState } from '../revision.ts'
import { blindPlay, blindPrompt, blindReport, readBlind, replyPrompt, saveBlind, type Engine, type Launch } from './session.ts'

type Outcome = 'checked'|'unchanged'|'failed'|'skipped'|'abandoned'
type Run = {
  id:string, revision:string, created:boolean, base:string, prompt:string, startedAt:string,
  replying?:boolean, repairing?:boolean, problem?:string,
}
type Done = {outcome:Outcome, at:string, problem?:string}
export type Deps = {engine?:Engine, launch?:Launch, revise?:Parameters<typeof revise>[4]}

const folder = (dir:string, id:string) => join(dir, 'blind', id)
const workOf = (dir:string, revision:string) => join(dir, 'revisions', revision, 'work')
const message = (e:unknown) => safeLine(e instanceof Error ? e.message : String(e))
const inFlight = (phase?:string) => phase === 'editing' || phase === 'checked'
const repairPrompt = (problem:string) =>
  '在本次改版范围内修复以下验收问题，保持验收标准和测试有效。只修改当前目录内的本作源码。修复后重新竖屏触控试玩。\n' + problem

function listRuns(dir:string) {
  const root = join(dir, 'blind')
  if (!existsSync(root)) return []
  return readdirSync(root).filter(id => /^[a-f0-9-]{36}$/.test(id) && existsSync(join(root, id, 'run.json')))
    .map(id => readJSON<Run>(join(root, id, 'run.json'))).sort((a, b) => a.startedAt < b.startedAt ? -1 : 1)
}
const doneOf = (dir:string, run:Run) => {
  const file = join(folder(dir, run.id), 'done.json')
  return existsSync(file) ? readJSON<Done>(file) : undefined
}

function summary(dir:string, run:Run) {
  const f = folder(dir, run.id), done = doneOf(dir, run), seen = readBlind(f), r = revisionState(dir)
  const gameId = basename(dir), file = (name:string) => existsSync(join(f, name)) ? join(f, name) : undefined
  const outcome = done?.outcome ?? 'pending'
  return {gameId, id: run.id, outcome, problem: done?.problem ?? (seen?.status === 'skipped' ? seen.problem : undefined),
    thread: seen?.status === 'played' ? seen.thread : undefined,
    frames: seen?.status === 'played' ? seen.frames : undefined, touches: seen?.status === 'played' ? seen.touches : undefined,
    report: file('blind.md'), reply: file('reply.md'), repair: file('repair.md'),
    revision: {id: run.revision, phase: r?.id === run.revision ? r.phase : undefined, work: workOf(dir, run.revision),
      candidate: r?.id === run.revision ? r.next?.digest : undefined},
    // Publication needs its own authorization, as for any same-game revision.
    next: outcome === 'checked' ? 'npm run -s revise -- ' + gameId + ' --publish' : undefined}
}

// Read only: the latest blind run of this game.
export function blindStatus(dir:string) {
  readGame(dir)
  const run = listRuns(dir).at(-1)
  if (!run) throw new Error('本作还没有单独盲玩记录')
  return summary(dir, run)
}

// Call under the game's writer lock. Continues an unfinished run, or starts one on the
// revision in flight, or on a new plain revision prepared from the current build.
export async function blindExisting(dir:string, signal:AbortSignal, log:Report, deps:Deps={}) {
  const engine = deps.engine ?? invoke
  const g = readGame(dir)
  if (!g.current || g.status !== 'ready' || g.run.phase !== 'done')
    throw new Error('还没有签收成品。新作在接入后自动盲玩，制作中断请用 resume 续作')
  if (!g.threadId) throw new Error('缺少原制作会话，无法把盲玩报告交给它')
  const method = readMethod(dir, g.run.methodId)
  installedRoomCheck()
  const step = (args:string[]) => revise(dir, args, signal, log, deps.revise)
  let run = listRuns(dir).findLast(x => !doneOf(dir, x))
  const close = async (done:Omit<Done, 'at'>) => {
    const r = revisionState(dir)
    // A revision this run prepared and nobody changed is withdrawn again.
    if (run!.created && r?.id === run!.revision && inFlight(r.phase) && digestSource(workOf(dir, r.id)) === r.base.digest) {
      await step(['--cancel'])
      log('已撤销本次准备的改版副本')
    }
    writeJSON(join(folder(dir, run!.id), 'done.json'), {...done, at: now()})
    return summary(dir, run!)
  }
  const open = revisionState(dir)
  if (run && !(open?.id === run.revision && inFlight(open.phase))) {
    writeJSON(join(folder(dir, run.id), 'done.json'), {outcome: 'abandoned', problem: '对应的改版已结束或取消', at: now()})
    log('上次盲玩对应的改版已结束或取消，另起一次')
    run = undefined
  }
  if (run) log('续办盲玩 ' + run.id)
  else {
    let r = revisionState(dir), created = false
    if (r && !inFlight(r.phase) && r.phase !== 'done' && r.phase !== 'cancelled')
      throw new Error('改版正在发布，请先用 npm run -s revise -- ' + g.gameId + ' --status 核对')
    if (!inFlight(r?.phase)) {
      try { await step(['--plain']) } catch (e) {
        throw new Error('无法准备同作改版副本：' + message(e) + '。需要保留在服实验等情况时，先用 revise 准备副本，blind 会沿用在途副本')
      }
      r = revisionState(dir)!
      created = true
      log('已准备同作改版副本 ' + r.id)
    } else log('沿用在途改版 ' + r!.id)
    run = {id: randomUUID(), revision: r!.id, created, base: digestSource(workOf(dir, r!.id)), prompt: blindPrompt(), startedAt: now()}
    mkdirSync(folder(dir, run.id), {recursive: true})
    writeJSON(join(folder(dir, run.id), 'run.json'), run)
  }
  const f = folder(dir, run.id), work = workOf(dir, run.revision)
  const save = () => writeJSON(join(f, 'run.json'), run)

  // 1. A new session plays a copy of the revision blind.
  let seen = readBlind(f)
  if (!seen) seen = saveBlind(f, await blindPlay({source: work, library: dirname(dir), record: join(f, 'blind.jsonl'),
    actor: defaultActor, prompt: run.prompt, signal, log, engine, launch: deps.launch, onThread: id => log('盲玩会话 ' + id)}))
  if (seen.status === 'skipped') {
    log(seen.problem)
    return close({outcome: 'skipped', problem: seen.problem})
  }

  // 2. The original session reads the report and decides. It may edit the revision copy only.
  const turn = async (label:'reply'|'repair', prompt:string, resumed:boolean) => {
    const reply = await engine({cwd: work, actor: method.actor, phase: 'revise', thread: g.threadId, resumed,
      prompt: resumed ? continuation(prompt) : prompt, review: {url: g.url, record: join(f, 'review.jsonl')}, signal, log,
      onThread: id => { if (id !== g.threadId) throw new Error('会话与原制作记录不一致') }})
    if (reply.id !== g.threadId) throw new Error('会话与原制作记录不一致')
    writeFileSync(join(f, label + '.md'), reply.result, {mode: 0o600})
    signal.throwIfAborted()
  }
  if (!existsSync(join(f, 'reply.md'))) {
    const resumed = run.replying === true
    run.replying = true
    save()
    await turn('reply', replyPrompt('revise', seen.thread, blindReport(f), run.prompt), resumed)
  }
  const r = revisionState(dir)
  if (r?.id !== run.revision || !inFlight(r.phase)) throw new Error('本次盲玩对应的改版已结束或取消，请核对 revise --status')
  const digest = digestSource(work)
  if (digest === run.base || digest === r.base.digest) {
    log('原会话看过盲玩反馈，未改动作品')
    return close({outcome: 'unchanged'})
  }

  // 3. Changes go through the same-game revision check. One repair by the original session.
  // A check that already passed on this exact copy is not run again after a stop.
  const passed = () => {
    const state = revisionState(dir)
    return state?.phase === 'checked' && state.next?.digest === digestSource(work)
  }
  const verify = async () => {
    if (passed()) return
    try { await step(['--check']) } catch (e) {
      if (signal.aborted || environmentFailure(e)) throw e
      return message(e)
    }
  }
  if (!existsSync(join(f, 'repair.md'))) {
    if (!run.repairing) {
      log('原会话按盲玩反馈改动了作品，按同作改版验收')
      const problem = await verify()
      if (!problem) return close({outcome: 'checked'})
      run.repairing = true
      run.problem = problem
      save()
      log('改版验收未通过，交原会话返修一次：' + problem)
      await turn('repair', repairPrompt(problem), false)
    } else await turn('repair', repairPrompt(run.problem ?? ''), true)
  }
  const problem = await verify()
  return close(problem ? {outcome: 'failed', problem: '返修后改版验收仍未通过：' + problem} : {outcome: 'checked'})
}
