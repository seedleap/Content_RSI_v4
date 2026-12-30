// The production flow: which turn comes next, what it leaves on record, and when to stop.
// Every turn, writing or blind, is an Opus session. Only the cover is drawn by Codex.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { addFoundation, bind, check, fail, instructions, integrate, savePrototype, type Verifier } from './game.ts'
import { digestSource } from './files.ts'
import { type Game, logState, readMethod } from './ledger.ts'
import { type Report, environmentFailure, safeLine } from './runtime.ts'
import { reclaim, type Carried } from './processes.ts'
import { openDraft } from './workspace.ts'
import { keepSnapshot } from './snapshot.ts'
import { putBack, sceneOf, suspect } from './scene.ts'
import { viewed } from '../review/record.ts'
import { blindPlay, blindReport, readBlind, replyPrompt, saveBlind, type Launch } from '../blind/session.ts'
import { invoke, supported } from './opus.ts'

// Recorded with each new game. Later turns always use the recorded one.
export const productionActor = { model: 'claude-opus-5-6', effort: 'xhigh' }

// reply is the original session's turn on the blind report, before the first check.
export type Turn='create'|'integrate'|'reply'|'repair'
// Every repair keeps its own report and room check excerpt: repair.md, repair-2.md and so on.
// run.repairs names the repair in question, which is the latest one started.
const reportFile=(dir:string,g:Game,label:Turn|'repair-detail'|'repair-scene')=>
  join(dir,'runs',g.run.runId,label+(label.startsWith('repair') && g.run.repairs>1 ? '-'+g.run.repairs : '')+'.md')
// A turn counts as finished only once its report is on disk. It is written after the ledger.
export const finished=(dir:string,g:Game,label:Turn)=>
  lstatSync(reportFile(dir,g,label),{throwIfNoEntry:false})?.isFile()===true
// 游戏已在底座上做完。一步到位的作品没有接入回合，首轮交付就算。
export const integrated=(dir:string,g:Game)=>finished(dir,g,g.merged?'create':'integrate')
// What is left of the blind step of a production that has one: the blind session, the
// original session's reply, or nothing. Productions created without it never get one.
export function blindStep(dir:string,g:Game):'blind'|'reply'|undefined{
  if(!readMethod(dir,g.run.methodId).blind)return
  const seen=readBlind(join(dir,'runs',g.run.runId))
  if(!seen)return 'blind'
  if(seen.status==='played' && !finished(dir,g,'reply'))return 'reply'
}
const repairPrompt=(problem:string,restored?:string)=>
  'Fix the following acceptance issues within the original integration scope, and keep the acceptance criteria and tests in force. Modify only the source code of this game under loopit/. After the fix, playtest again with touch in portrait orientation.\n'+
  (restored?'The current directory has been switched back to an earlier snapshot ('+restored+') and differs from what you last delivered. Check the existing files before making changes.\n':'')+problem
// The original request stays in the same thread, so a continued turn never starts the work over.
export const continuation=(prompt:string)=>
  'This round may already have been partly carried out, but it was not confirmed as completed. First check the progress already in the current directory, and continue from there to complete the requirements below. Keep the parts that are already done, and do not start over from scratch.\n\n'+prompt
function repairReason(dir:string,g:Game){
  const rows=readFileSync(join(dir,'runs.jsonl'),'utf8').split('\n').flatMap(line=>{
    try{return [JSON.parse(line)]}catch{return []}
  })
  const reason=rows.findLast(r=>r?.action==='repair-started' && r.runId===g.run.runId)?.problem
  if(typeof reason!=='string' || !reason)throw new Error('缺少验收的失败原因，无法返修')
  // 官方房间检查的报错摘录，已脱敏，路径相对 loopit/。只在转入返修时写入。
  const excerpt=reportFile(dir,g,'repair-detail')
  const detail=existsSync(excerpt) ? readFileSync(excerpt,'utf8').trim() : ''
  // 当次现场的位置，以及哪一项像是检查工具的问题。没有这份文件时不提，免得指到别的旧文件上。
  const scene=reportFile(dir,g,'repair-scene')
  const lead=existsSync(scene) ? readFileSync(scene,'utf8').trim()+'\n\n' : ''
  const named=/loopit\/\.screenshots\/(failed-\d+)\//.exec(lead)?.[1]
  if(named)putBack(dir,g,named)
  return lead+(detail ? reason+'\n\nError excerpt from the official room check (redacted, paths relative to loopit/):\n'+detail : reason)
}

// One author, one isolated prototype, one integration. Only a failed check gets a repair,
// and a single command never sends more than one. A merged production does both in round one:
// its draft already holds the foundation, the seal keeps that first delivery and the
// integration turn is skipped.
// instructions() decides what each turn may see: round one before the seal, the foundation
// only with the integration prompt.
export async function runTurns(dir:string,g:Game,signal:AbortSignal,log:Report,engine=invoke,verifier?:Verifier,launch?:Launch){
  if(g.run.phase!=='create' || g.threadId || g.draft || g.prototype || g.current)
    throw new Error('本作已开始制作或已交付，拒绝重复执行，请用 resume 续作')
  return produce(dir,g,signal,log,engine,verifier,undefined,launch)
}

const clock=(t:number)=>Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0')
// Round one must have received frames of the review video itself. The verdict rests on
// the viewer's record, written as frames went back to the session, not on the report's wording.
function sawReview(file:string,log:Report){
  const seen=viewed(file)
  if(!seen?.frames)throw new Error('测评无法观看：首轮没有拿到测评视频画面'+
    (seen?.error?'，观看工具报告：'+seen.error:seen?.calls?'':'，会话没有调用观看工具'))
  log('首轮看到测评画面 '+seen.frames+' 张，连续播放 '+clock(seen.played)+(seen.duration?' / 全长 '+clock(seen.duration):''))
}

// Runs every stage that is not finished yet. resumed names a turn that may have been
// dispatched before. It continues in the original thread and workspace.
export async function produce(dir:string,g:Game,signal:AbortSignal,log:Report,engine=invoke,
  verifier?:Verifier,resumed?:Turn,launch?:Launch,handoff=false){
  const reports=join(dir,'runs',g.run.runId)
  mkdirSync(reports,{recursive:true})
  const viewing=join(reports,'review.jsonl')
  const record=(s:string)=>{
    const message=safeLine(s)
    appendFileSync(join(reports,'events.jsonl'),JSON.stringify({at:new Date().toISOString(),message})+'\n')
    log(message)
  }
  function count(usage?:{input_tokens:number,output_tokens:number}){
    if(usage && Number.isSafeInteger(usage.input_tokens)&&Number.isSafeInteger(usage.output_tokens)){
      g.run.inputTokens=(g.run.inputTokens??0)+usage.input_tokens
      g.run.outputTokens=(g.run.outputTokens??0)+usage.output_tokens
    }
  }
  const carried:Carried=new Map()
  // 上一回合结束时还归会话管的服务，验收后会话多半已经退出，再收一次。
  const examine=(final:boolean)=>check(dir,g,signal,record,verifier,final,handoff || g.handoff)
    .finally(()=>reclaim(join(dir,'work'),record,{patience:0,carried}))
  async function turn(label:Turn,override?:string){
    signal.throwIfAborted()
    const takingOver=(handoff || g.handoff) && !g.threadId
    const {work,prompt,phase,actor}=instructions(dir,g,takingOver)
    if(label===resumed && !g.threadId && !takingOver)throw new Error('缺少原会话，无法续作')
    const request=override??prompt
    const response=await engine({cwd:work,actor,phase,thread:g.threadId,resumed:label===resumed && !takingOver,
      handoff:takingOver && phase==='integrate',merged:g.merged,
      review:g.url ? {url:g.url,record:viewing} : undefined,sourced:!!g.material,
      prompt:label===resumed?continuation(request):request,
      signal,log:record,onThread:id=>{
        bind(g,id)
        logState(dir,g,'session')
      }}).finally(()=>reclaim(work,record,{carried}))
    bind(g,response.id)
    count(response.tokens)
    g.status=phase==='create'?'creating':'integrating'
    delete g.problem
    if(label==='repair')delete g.run.restored
    logState(dir,g,label)
    writeFileSync(reportFile(dir,g,label),response.result,{mode:0o600})
    signal.throwIfAborted()
  }
  // Once, after integration and before the first check. A new session plays a copy of the
  // integrated game blind. Its report and session ID go to the original session, which
  // decides by itself whether to change anything. The checks then run as before.
  async function blind(){
    const step=blindStep(dir,g)
    if(!step)return
    const work=join(dir,'work','loopit')
    if(step==='blind'){
      const method=readMethod(dir,g.run.methodId)
      g.status='integrating'
      delete g.problem
      logState(dir,g,'blind-started')
      const played=await blindPlay({source:work,library:dirname(dir),
        actor:method.actor,prompt:method.blind!,signal,log:record,engine,launch,
        onThread:id=>record('盲玩会话 '+id)})
      count(played.tokens)
      const seen=saveBlind(reports,played)
      g.blind=seen.status==='played'
        ? {runId:g.run.runId,status:'played',thread:seen.thread}
        : {runId:g.run.runId,status:'skipped',problem:seen.problem}
      logState(dir,g,'blind')
      if(seen.status==='skipped'){
        record(seen.problem+'。照常验收')
        return
      }
      record('盲玩报告已保存，交给原会话处理')
    }
    const seen=readBlind(reports)!
    if(seen.status!=='played')return
    const method=readMethod(dir,g.run.methodId)
    await turn('reply',replyPrompt(seen.thread,blindReport(reports),method.blind!))
    const changed=digestSource(work)!==seen.digest
    g.blind={...(g.blind??{runId:g.run.runId,status:'played',thread:seen.thread}),changed}
    logState(dir,g,'blind-reply')
    record(changed?'原会话按盲玩反馈改动了作品，接着验收':'原会话看过盲玩反馈，未改动作品，接着验收')
  }
  try{
    if(g.run.phase==='create'){
      if(!g.prototype){
        if(!g.draft)openDraft(dir,g,g.merged?work=>addFoundation(dir,g,work):undefined)
        if(!finished(dir,g,'create')){
          if(g.url)appendFileSync(viewing,'',{mode:0o600})
          await turn('create')
        }
        // Judge the stored record, so a stop right after the turn cannot skip the verdict.
        if(g.url)sawReview(viewing,record)
        savePrototype(dir,g,handoff || g.handoff)
      }
      integrate(dir,g,handoff || g.handoff)
    }
    if(!integrated(dir,g))await turn('integrate')
    if(!g.run.repairs)await blind()
  }catch(e){
    fail(dir,g,e,true,signal.aborted)
    throw e
  }
  // 返修不限总次数，但每条命令最多派发一次：接回没做完的返修，或在验收未通过后新开一次。
  // 返修后仍未通过就停下，是否再修由外层决定，所以这里没有循环。
  if(!g.run.repairs || finished(dir,g,'repair')){
    try{
      return await examine(g.run.repairs>0)
    }catch(e){
      if(signal.aborted || existsSync(join(dir,'.switch')) || environmentFailure(e))throw e
      // 同一报错已经出现在第 3 款作品上时先停下，免得每款各修一遍检查工具的问题。
      const {stop,note}=suspect(dir,g,e)
      if(stop){
        g.problem=safeLine(stop+'报错：'+(e as Error).message)
        logState(dir,g,'repair-held')
        record(stop)
        throw new Error(g.problem,{cause:e})
      }
      g.run.repairs++
      // 先落盘摘录再记入返修，中断后重跑验收会覆盖它。
      const detail=(e as {detail?:string}).detail
      if(detail){
        writeFileSync(reportFile(dir,g,'repair-detail'),detail+'\n',{mode:0o600})
        record('官方房间检查的报错摘录已随返修说明交给原会话')
      }else rmSync(reportFile(dir,g,'repair-detail'),{force:true})
      const kept=sceneOf(e)
      const lead=[kept && 'The logs and screenshots of this acceptance run are in loopit/'+kept+'/. Read summary.md first. What is in loopit/.screenshots/qa/ was left by your earlier self-tests, not by this run.',note].filter(Boolean)
      if(lead.length)writeFileSync(reportFile(dir,g,'repair-scene'),lead.join('\n')+'\n',{mode:0o600})
      else rmSync(reportFile(dir,g,'repair-scene'),{force:true})
      logState(dir,g,'repair-started')
    }
  }
  try{
    const kept=keepSnapshot(dir,g.run.repairs)
    if(kept)record('返修前的工作副本已存为快照 '+kept)
    await turn('repair',repairPrompt(repairReason(dir,g),g.run.restored))
  }catch(failure){
    fail(dir,g,failure,true,signal.aborted)
    throw failure
  }
  return examine(true)
}

// 从复验开始，不通过时最多返修一次。未完成的回合只能由 resume 接回原会话，盲玩也一样。
export async function resumeCheck(dir:string,g:Game,signal:AbortSignal,log:Report,engine=invoke,verifier?:Verifier){
  if(g.current || g.status==='ready' || g.run.phase!=='integrate' || !g.prototype || !g.threadId ||
    !integrated(dir,g) || !lstatSync(join(dir,'work','loopit'),{throwIfNoEntry:false})?.isDirectory())
    throw new Error('只有接入回合已完成、尚未签收的作品可以复验')
  supported(readMethod(dir,g.run.methodId).actor)
  if(g.run.repairs && !finished(dir,g,'repair'))throw new Error('返修尚未完成，请用 resume 续作')
  if(!g.run.repairs && blindStep(dir,g))throw new Error('盲玩及原会话的处理尚未完成，请用 resume 续作')
  return produce(dir,g,signal,log,engine,verifier)
}
