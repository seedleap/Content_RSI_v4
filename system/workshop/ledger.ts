import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertDigest, copySource, readJSON, repo, sha, validGame, writeJSON } from './files.ts'
import { foundationDigest } from './foundation.ts'

export type Actor = { model:string, effort:string }
type Method = {
  actor:Actor, create:string, integrate:string, foundationHash:string, checksHash:string
}
export type Snapshot = {runId:string, methodId:string, digest:string}
// 工坊自己测到的玩法证据。core 为 verified 才表示真实触控后底座在正式局记录了首个核心操作。
export type Evidence = {touch:'combo'|'single'} & (
  {core:'verified', action:string, steps:number} | {core:'unverified', problem:string})
export type Game = {
  schemaVersion:1, gameId:string, title:string, url:string,
  createdAt:string, updatedAt:string, threadId?:string, draft?:string, localOnly?:boolean,
  status:'creating'|'prototype'|'integrating'|'checking'|'ready'|'failed'|'blocked'|'interrupted',
  run:{
    runId:string, methodId:string, phase:'create'|'integrate'|'done',
    repairs:number, inputTokens:number|null, outputTokens:number|null
  },
  prototype?:Snapshot, current?:Snapshot, problem?:string, evidence?:Evidence & {digest:string}
}
export const now = ()=>new Date().toISOString()
export function checkHash(){
  return sha(['check.ts','foundation.ts','connection.ts','runtime.ts','touch.ts','roomCheck.ts'].map(f=>sha(readFileSync(join(import.meta.dirname,f)))).join('/'))
}
export function evidenceOf(g:Game){
  return g.current && g.evidence?.digest===g.current.digest ? g.evidence : undefined
}
// 未证实玩家能完成首个核心操作的成品只在本机签收，由人工确认后再 publish。
export function heldReason(g:Game){
  const e=evidenceOf(g)
  if(e?.core==='verified')return
  return '首个核心操作未经工坊回放证实，未自动公开。人工试玩确认后运行 publish。'+(e?.problem??'缺少验收证据')
}
export function beginRun(dir:string, actor:Actor):Game['run'] {
  const prompt=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8')
  const method:Method={
    actor,create:prompt('create'),integrate:prompt('integrate').trim(),
    foundationHash:foundationDigest(),checksHash:checkHash()
  }
  writeJSON(join(dir,'method.json'),method)
  return {runId:randomUUID(),methodId:sha(JSON.stringify(method)),phase:'create',repairs:0,inputTokens:null,outputTokens:null}
}
export function readMethod(dir:string, id:string) {
  const body=readJSON<Method>(join(dir,'method.json'))
  if(sha(JSON.stringify(body))!==id)throw new Error('方法记录已变更')
  return body
}
export function readGame(dir:string) {
  const file=join(dir,'game.json')
  if(!lstatSync(dir).isDirectory() || !lstatSync(file).isFile())throw new Error('游戏档案路径无效')
  const g=readJSON<Game>(file)
  if(g.schemaVersion!==1 || basename(dir)!==g.gameId || !validGame.test(g.gameId) ||
    typeof g.run?.runId!=='string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(g.run.runId)) throw new Error('游戏档案不匹配')
  return g
}

export function logState(dir:string,g:Game,action:string) {
  g.updatedAt=now()
  writeJSON(join(dir,'game.json'),g)
  const entry={at:g.updatedAt,action,status:g.status,gameId:g.gameId,threadId:g.threadId,
    ...g.run,elapsedMs:Date.parse(g.updatedAt)-Date.parse(g.createdAt),current:g.current,problem:g.problem}
  appendFileSync(join(dir,'runs.jsonl'),JSON.stringify(entry)+'\n',{mode:0o600,flush:true})
}

// A new game has exactly one accepted snapshot. A crash can leave it just before
// or just after the rename. Check the digest in both cases and never overwrite it.
export function recoverSwitch(dir:string) {
  const tx=join(dir,'.switch'), intent=join(tx,'intent.json')
  if(!existsSync(intent))return
  const g=readGame(dir)
  const next=join(tx,'next'), cur=join(dir,'current')
  const target=readJSON<Snapshot>(intent)
  if(!g.prototype || g.run.runId!==target.runId || g.run.methodId!==target.methodId ||
    (g.current && g.current.digest!==target.digest))throw new Error('中断的签收与制作记录不符')
  if(existsSync(next)){
    if(lstatSync(cur,{throwIfNoEntry:false}))throw new Error('成品已存在，拒绝覆盖')
    assertDigest(next,target.digest)
    renameSync(next,cur)
  }
  assertDigest(cur,target.digest)
  if(!g.current) {
    g.current=target
    g.status='ready'
    g.run.phase='done'
    logState(dir,g,'accepted')
  }
  rmSync(tx,{recursive:true,force:true})
}
export function accept(dir:string,g:Game,src:string,digest:string){
  const tx=join(dir,'.switch'), next=join(tx,'next')
  if(g.current || lstatSync(join(dir,'current'),{throwIfNoEntry:false}))throw new Error('成品已存在，拒绝覆盖')
  if(lstatSync(tx,{throwIfNoEntry:false}))throw new Error('已有未完成的签收，请先核对原任务')
  copySource(src,next)
  assertDigest(next,digest)
  const {runId,methodId}=g.run
  writeJSON(join(tx,'intent.json'),{digest,runId,methodId})
  recoverSwitch(dir)
  return readGame(dir)
}
