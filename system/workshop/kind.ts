// 建档前判断视频是游戏类还是非游戏类，决定首轮用哪份提示词。每条视频另开一个全新会话，只给抽帧、标题和简介。
// 它不属于制作会话，也不写作品。判断没有做成时不建档，做成了但拿不准的按非游戏类做并留下标记。
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { glance, glances, pictures } from '../material/capture.ts'
import { lastJSON, repo, writeJSON } from './files.ts'
import type { Reference } from './game.ts'
import type { Kind, VideoKind } from './ledger.ts'
import { invoke } from './opus.ts'
import { productionActor } from './produce.ts'
import { safeLine, type Report } from './runtime.ts'

const limit = 15*60*1000
export const isKind = (value:unknown):value is Kind => value==='game' || value==='non-game'
export const kindName = ({kind,unsure}:VideoKind) => (kind==='game' ? '游戏类' : '非游戏类')+(unsure ? '（拿不准）' : '')

// 从头到尾均匀挑，每张取各段的中间，避开片头和片尾。
function choose<T>(all:T[]) {
  return all.length<=glances ? all : Array.from({length:glances},(_,i) => all[Math.floor((i+0.5)*all.length/glances)])
}

function verdict(result:string):VideoKind {
  const {kind,reason} = lastJSON<{kind?:unknown,reason?:unknown}>(result) ?? {}
  const why = typeof reason==='string' ? safeLine(reason).replace(/\s+/g,' ').slice(0,200) : ''
  if (isKind(kind)) return {kind,by:'agent',reason:why}
  return {kind:'non-game',by:'agent',reason:kind==='unsure' && why ? why : '判断会话没有给出明确结论',unsure:true}
}

// from 是备好的素材或本地视频的路径。
export async function judge(from:string|Reference, signal:AbortSignal, log:Report, engine=invoke):Promise<VideoKind> {
  const folder = mkdtempSync(join(realpathSync(tmpdir()),'Content_RSI_v4-kind-')), frames = join(folder,'frames')
  try {
    mkdirSync(frames)
    if (typeof from!=='string' && from.frames) for (const name of choose(pictures(from.frames))) copyFileSync(join(from.frames,name),join(frames,name))
    else await glance(typeof from==='string' ? from : from.video!,frames,signal)
    const {title,description} = (typeof from==='string' ? {} : from.about) as {title?:string,description?:string}
    if (title || description) writeJSON(join(folder,'about.json'),{title,description})
    log('另开会话判断视频是游戏类还是非游戏类')
    const {result} = await engine({cwd:folder,actor:productionActor,phase:'kind',timeout:limit,signal,log:() => {},onThread:() => {},
      prompt:readFileSync(join(repo,'method/prompts/kind.md'),'utf8').trim()})
    return verdict(result)
  } finally { rmSync(folder,{recursive:true,force:true}) }
}
