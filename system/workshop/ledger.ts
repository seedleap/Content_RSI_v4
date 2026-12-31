import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertDigest, copySource, readJSON, repo, sha, validGame, writeJSON } from './files.ts'
import { foundationDigest } from './foundation.ts'

export type Actor = { model:string, effort:string }
// blind 是接入后盲玩的原句提示词。建档时启用才有，续作不补做。
// 一步到位的作品只有 create，内容是 merged.md 的完整提示词，没有接入回合也就没有 integrate。
type Method = {
  actor:Actor, create:string, integrate?:string, foundationHash:string, checksHash:string,
  blind?:string
}
// 视频是游戏类还是非游戏类，决定首轮用哪份提示词，建档时固定。agent 是另开的会话判断的，user 是用 --kind 指定的。
// unsure 是拿不准、先按非游戏类做的。一步到位的作品不分类，没有这个字段。
export type Kind = 'game'|'non-game'
export type VideoKind = {kind:Kind, by:'agent'|'user', reason?:string, unsure?:true}
// 本作制作中的盲玩结果。played 时报告在 runs/<runId>/blind.md，原会话的答复在 reply.md。
export type BlindRecord = {runId:string, status:'played'|'skipped', thread?:string, problem?:string, changed?:boolean}
export type Snapshot = {runId:string, methodId:string, digest:string}
// 工坊自己测到的玩法证据。core 为 verified 才表示真实触控后底座在正式局记录了首个核心操作。
// share 为 verified 表示两位未登录玩家从分享页打开、同房、互见和操作都通过，没有它不能公开。
export type Evidence = ({core:'verified', action:string, steps:number} | {core:'unverified', problem:string}) & {share?:'verified', dock?:'verified'}
// 精简前签收的证据另带双指结果，原样保留，status 按当时的范围列出。
type Legacy = {touch?:'combo'|'single'}
export type Game = {
  schemaVersion:1, gameId:string, title:string,
  // 三种来源只有一种。material 是链接在素材库里备好的那份，files 是随作品存下、放进首轮工作区的文件，url 只作记录。
  // video 是直接给的本地视频。url 不为空的是以前按链接制作的，会话自己打开网页观看，续作照旧。
  url:string, video?:string, material?:{id:string,url:string,files:string[]},
  createdAt:string, updatedAt:string, threadId?:string, draft?:string, localOnly?:boolean,
  // 原槽位长期限额后待换新会话接手接入/返修，绑定新会话后清除。
  handoff?:true,
  // true 只发测试号，由 --staging-only 写入。false 表示用户已用 publish --prod 明确转正式号。没有这个字段的默认只发正式号，已发过测试号的两端同步。
  stagingOnly?:boolean,
  // 单作指定的正式号与首轮游玩时长。不指定时照旧随机分号、使用原文。
  prodUid?:string, playHours?:number,
  // 仅新建本地制作时写入。首次显式发布后消费，后续暂停不能复用。
  pendingLocalMake?:string,
  status:'creating'|'prototype'|'integrating'|'checking'|'ready'|'failed'|'blocked'|'interrupted',
  run:{
    runId:string, methodId:string, phase:'create'|'integrate'|'done',
    // restored 是工作副本换回的快照，下一次返修完成后清除。
    repairs:number, restored?:string, inputTokens:number|null, outputTokens:number|null
  },
  // 本作自存底座的摘要，第一次装入底座时写入，文件在 foundation/。自存之前就装好底座的旧作没有。
  foundation?:string,
  prototype?:Snapshot, current?:Snapshot, problem?:string, evidence?:Evidence & Legacy & {digest:string},
  launchTrial?:{runId:string,hash:string,clientHashes:Record<string,string>},
  // 建档时开启内购，make 默认开启，--no-iap 关闭。没有这个标记的作品不允许自带商品表。
  iap?:true,
  // 建档时用 --merged 选择一步到位：首轮直接在底座上做完，不再单独接入。没有这个标记的走两轮。
  merged?:true,
  videoKind?:VideoKind,
  // 建档时或发布时用 --no-tag 关闭，公开后不自动登记到标签队列。
  noTag?:true,
  // 本作固定使用的工坊版本，从建档到双号公开。没有的用主目录现行代码。
  version?:{id:string,commit:string},
  // 由批量队列派发时的队列条目。签收后由队列安排发布，制作进程自己不发。
  queue?:string,
  blind?:BlindRecord
}
// 首轮工作区里由工坊放入的参考文件，不算作品，封存前移走。
export const references = (g:Game)=>g.material?.files ?? (g.video ? [g.video] : [])
export const now = ()=>new Date().toISOString()
// 只记录建档时用的是哪一版验收，便于追溯。验收更新后，在途作品照常续作，按当前验收核对。
export function checkHash(){
  return sha(['check.ts','foundation.ts','runtime.ts','touch.ts','roomCheck.ts','dockCheck.ts','dockProbe.ts'].map(f=>sha(readFileSync(join(import.meta.dirname,f)))).join('/'))
}
// 只给没有自存底座的旧作用，自存了的作品不看这张表。
// 底座更新只影响本机自测、不改变成品内容和验收标准时，在新摘要下登记仍可续作的旧摘要。
// 底座再次变化后新摘要不在表里，旧作照常拒绝，须重新判断能否兼容。没有这样的在途作品时留空。
const sameFoundation:Record<string,readonly string[]>={
  // 只剩一款中断的作品装着 93ec 这一版。之后的改动不在固定文件里的，旧副本没有也能玩；在固定文件里的，验收会补齐。
  // 玩家语言改由 src/locale.ts 判断后，旧副本自己的文案照旧，index.html 写死的语言要由作品自己删掉。
  // 用这一版底座装出的样例，补齐固定文件后已实测构建、双端回放和未登录分享页。
  // 8425 之后只加了 pace 自测和插值写法的说明，成品和验收标准不变。
  // b562 之后改了购买结果上报、结果不明的核对、提示文案和内购自测，代码都在固定文件里，另有说明文字。
  // 补齐后重测过构建、首个核心操作回放和内购。
  // f824 之后只在购买代码里加了 Loopit 币图标，起步商店和说明跟着换，旧副本补齐后重测过构建。
  // 之后又把充一次的常见金额从 80 币改成 40 币，只动定价说明和标价提醒，成品和验收标准不变。
  // 再之后换成 Creator 0.2.22 的 RoomKit，都是固定文件，旧副本补齐后重测过构建、首个核心操作回放、内购和未登录分享页。
  // 之后只加了可选的音频生成、转码命令和说明，旧作无需补文件。
  // 购买代码识别 Runtime 的未提交标记。补齐固定文件后重测过构建、首个核心操作、内购和未登录分享页。
  // 音频命令新增体检摘要与清单批量并行，仍属可选辅助脚本与说明，旧作无需补文件。
  // 音频清单扩展声道、码率、去前导静音、响度拉齐、时长裁剪、自定义子目录与结构化 clips，按组实时输出体检单、显式锁定 gpt-6.3-astra high 普通档位，并明确不可用报错、批量熔断与降级指引，仍属可选辅助脚本与说明，旧作无需补文件。
  // 新增可选全球排行榜前后端模块（server/board.ts、src/board.ts）、本机 Dock 排序索引模拟（server/localDock.mjs，固定文件由验收补齐）与音频脚本顶层 dir 平铺及成功清理临时目录，旧作无需补新文件。
  '0f8ae3891a97ff1638fb15bbb0ecfcbccbb7bb032d73f91dbd4d3d5230a99fdc':['93ec8560bafa57ac91e2ecb0266d00d919470487572591006c91b0dcd1221c09'],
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
export function beginRun(dir:string, actor:Actor, opts:{blind?:boolean,merged?:boolean,kind?:Kind,playHours?:number}={}):Game['run'] {
  const prompt=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8')
  const method:Method={
    actor,...(opts.merged ? {create:prompt('merged').trim()} : {create:prompt(opts.kind==='non-game' ? 'create-non-game' : 'create'),integrate:prompt('integrate').trim()}),
    foundationHash:foundationDigest(),checksHash:checkHash(),
    ...(opts.blind ? {blind:prompt('blind').trim()} : {}),
  }
  // 在计算摘要前只改本作的游玩目标。模板变动时拒绝悄悄沿用默认时长。
  if(opts.playHours!==undefined && opts.playHours!==1){
    const goal='for an hour'
    if(method.create.split(goal).length!==2)throw new Error('首轮提示词未找到唯一的游玩时长，无法使用 --play-hours')
    method.create=method.create.replace(goal,'for '+opts.playHours+' hours')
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
  if(g.material!==undefined && (g.url!=='' || g.video!==undefined || !Array.isArray(g.material.files) || !g.material.files.length ||
    g.material.files.some(name=>!/^reference(\.(mov|mp4|webm|m4v|mkv|avi|json))?$/.test(name))))
    throw new Error('素材档案不匹配')
  return g
}

export function logState(dir:string,g:Game,action:string) {
  g.updatedAt=now()
  writeJSON(join(dir,'game.json'),g)
  const entry={at:g.updatedAt,action,status:g.status,gameId:g.gameId,threadId:g.threadId,
    ...g.run,elapsedMs:Date.parse(g.updatedAt)-Date.parse(g.createdAt),current:g.current,problem:g.problem}
  appendFileSync(join(dir,'runs.jsonl'),JSON.stringify(entry)+'\n',{mode:0o600,flush:true})
}

// 显式发布已确认公开后调用，仅测试号的作品以测试号为准。只解除本次 make --local-only 留下的标记，人工暂停和交接来的旧档不动。
export function endLocalMake(dir:string,g:Game){
  if(g.localOnly!==true || g.pendingLocalMake!==g.run.runId || g.problem || existsSync(join(dir,'origin')))return false
  g.localOnly=false
  delete g.pendingLocalMake
  logState(dir,g,'local-make-published')
  return true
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
