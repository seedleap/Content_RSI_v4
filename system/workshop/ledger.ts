import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertDigest, copySource, readJSON, repo, sha, validGame, writeJSON } from './files.ts'
import { foundationDigest } from './foundation.ts'

export type Actor = { model:string, effort:string }
// blind 是接入后盲玩的原句提示词，multiplayer 是旧三轮单独的本地多人提示词，新作不再有。建档时启用才有，续作不补做。
type Method = {
  actor:Actor, create:string, integrate:string, foundationHash:string, checksHash:string,
  multiplayer?:string, blind?:string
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
    runId:string, methodId:string, phase:'create'|'multiplayer'|'integrate'|'done',
    repairs:number, inputTokens:number|null, outputTokens:number|null
  },
  prototype?:Snapshot, current?:Snapshot, problem?:string, evidence?:Evidence & Legacy & {digest:string},
  launchTrial?:{runId:string,hash:string,clientHashes:Record<string,string>},
  blind?:BlindRecord
}
export const now = ()=>new Date().toISOString()
export function checkHash(){
  return sha(['check.ts','foundation.ts','publishedFoundation.ts','runtime.ts','touch.ts','roomCheck.ts'].map(f=>sha(readFileSync(join(import.meta.dirname,f)))).join('/'))
}
// 已被当前验收取代的旧方法。按它们建档、尚未签收的作品改用当前验收续作和复验。
// e4e932f1 是 main 在 e1c63e5 至 f9ec566 之间的验收方法，底座与当前相同。当前验收只保留
// 其中影响上线的几项。更早的方法搭配旧底座，仍由底座摘要拒绝。
const superseded=new Set([
  'f37f8f0ecd3d090b09c99ba736ecf6abbce5f3609711873864c8da4118fd4828', // 3c9f318，首次制作的底座和验收要求未变
  '5b8c91dbb40eac9226aa580a727a2d909b6f7618813d4ee20da6bfb7ee637c44', // 651379e，改版按签收底座验收前
  '70e30005df4b50f9e2781d8d97a60f5e5dff2a62b2298d3773ddbeabca707e9e', // ca19702，房间检查尚未附报错摘录
  '4ac94cca760730d9f1727043fe42db5f1b3f65b38dc8f0ec9c75c805658b4244', // 1530c88，验收视口调整前
  '31ff6e5392f515daf570e766792d48897658a1c96f11b73a934be69f650ea6e1',
  'caa6d813f8f77e858da9f7d0937e5ee0b19e5c991d55e8a46978b21a01d538e3',
  'e4e932f1a64465097176768b2efb7b94df19fbf7c0bf10e79d55caa18824e931',
])
export const knownChecks=(hash:string)=>hash===checkHash() || superseded.has(hash)
// 底座更新只影响本机自测、不改变成品内容和验收标准时，在新摘要下登记仍可续作的旧摘要。
// 底座再次变化后新摘要不在表里，旧作照常拒绝，须重新判断能否兼容。
const sameFoundation:Record<string,readonly string[]>={
  // 7c3a7f0，tsconfig.app.json 限定 typeRoots 前，其余文件逐字节相同
  'ef22b0698a59859463bf2a44ec0f82038449ae9bb06bd93c5d325f8e59611248':['74cc164668dafc1cc1fb44bd64c0188b2e841e0e87db8b4e35a3b7f821d0b865'],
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
export function beginRun(dir:string, actor:Actor, opts:{multiplayer?:boolean,blind?:boolean}={}):Game['run'] {
  const prompt=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8')
  const method:Method={
    actor,create:prompt('create'),integrate:prompt('integrate').trim(),
    foundationHash:foundationDigest(),checksHash:checkHash(),
    ...(opts.multiplayer ? {multiplayer:prompt('multiplayer').trim()} : {}),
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
