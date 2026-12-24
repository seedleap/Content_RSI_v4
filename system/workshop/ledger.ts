import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertDigest, copySource, readJSON, repo, sha, validGame, writeJSON } from './files.ts'
import { foundationDigest } from './foundation.ts'

export type Actor = { model:string, effort:string }
// blind 是接入后盲玩的原句提示词。建档时启用才有，续作不补做。
type Method = {
  actor:Actor, create:string, integrate:string, foundationHash:string, checksHash:string,
  blind?:string
}
// 本作制作中的盲玩结果。played 时报告在 runs/<runId>/blind.md，原会话的答复在 reply.md。
export type BlindRecord = {runId:string, status:'played'|'skipped', thread?:string, problem?:string, changed?:boolean}
export type Snapshot = {runId:string, methodId:string, digest:string}
// 工坊自己测到的玩法证据。core 为 verified 才表示真实触控后底座在正式局记录了首个核心操作。
export type Evidence = {core:'verified', action:string, steps:number} | {core:'unverified', problem:string}
// 精简前签收的证据另带双指结果，原样保留，status 按当时的范围列出。
type Legacy = {touch?:'combo'|'single'}
export type Game = {
  schemaVersion:1, gameId:string, title:string, url:string, video?:string,
  createdAt:string, updatedAt:string, threadId?:string, draft?:string, localOnly?:boolean,
  // 仅新建本地制作时写入。首次显式双端发布后消费，后续暂停不能复用。
  pendingLocalMake?:string,
  status:'creating'|'prototype'|'integrating'|'checking'|'ready'|'failed'|'blocked'|'interrupted',
  run:{
    runId:string, methodId:string, phase:'create'|'integrate'|'done',
    repairs:number, inputTokens:number|null, outputTokens:number|null
  },
  prototype?:Snapshot, current?:Snapshot, problem?:string, evidence?:Evidence & Legacy & {digest:string},
  launchTrial?:{runId:string,hash:string,clientHashes:Record<string,string>},
  blind?:BlindRecord
}
export const now = ()=>new Date().toISOString()
export function checkHash(){
  return sha(['check.ts','foundation.ts','runtime.ts','touch.ts','roomCheck.ts'].map(f=>sha(readFileSync(join(import.meta.dirname,f)))).join('/'))
}
// 已被当前验收取代的旧方法。按它们建档、尚未签收的作品改用当前验收续作和复验。只登记底座仍被接受的
// 旧方法，搭配旧底座的一律由底座摘要拒绝。没有这样的在途作品后即可移除。
const superseded=new Set([
  '1b958eb7ccf35cd1ed0b8c2b4ff506e5c3735787c7421d9c0d5f8fc1ac25968e', // 0b222b4，去掉 1214 前十款的改版核验和旧首操标记前，新作验收相同
])
export const knownChecks=(hash:string)=>hash===checkHash() || superseded.has(hash)
// 底座更新只影响本机自测、不改变成品内容和验收标准时，在新摘要下登记仍可续作的旧摘要。
// 底座再次变化后新摘要不在表里，旧作照常拒绝，须重新判断能否兼容。没有这样的在途作品时留空。
const sameFoundation:Record<string,readonly string[]>={
  // a469a0b，去掉 Babylon 和角色模型脚本前。旧作沿用副本里的原构建脚本，验收标准相同
  c05db6d90b5b7e4e37980de4cc9f3acaef6109753fc29a7a9e39427ab8d66af4:['ef22b0698a59859463bf2a44ec0f82038449ae9bb06bd93c5d325f8e59611248'],
}
export const priorFoundations=()=>sameFoundation[foundationDigest()]??[]
export const knownFoundation=(hash:string)=>hash===foundationDigest() || priorFoundations().includes(hash)
export function evidenceOf(g:Game){
  return g.current && g.evidence?.digest===g.current.digest ? g.evidence : undefined
}
// 未证实玩家能完成首个核心操作的成品只在本机签收，由人工确认后再 publish。
export function heldReason(g:Game){
  const e=evidenceOf(g)
  if(e?.core==='verified')return
  return '首个核心操作未经工坊回放证实，未自动公开。人工试玩确认后运行 publish。'+(e?.problem??'缺少验收证据')
}
export function beginRun(dir:string, actor:Actor, opts:{blind?:boolean}={}):Game['run'] {
  const prompt=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8')
  const method:Method={
    actor,create:prompt('create'),integrate:prompt('integrate').trim(),
    foundationHash:foundationDigest(),checksHash:checkHash(),
    ...(opts.blind ? {blind:prompt('blind').trim()} : {}),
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
  if(g.video!==undefined && (g.url!=='' || !/^reference\.(mov|mp4|webm|m4v|mkv|avi)$/.test(g.video)))
    throw new Error('本地视频档案不匹配')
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
