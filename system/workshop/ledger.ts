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
// 本作制作中的盲玩结果。played 时报告在 runs/<runId>/blind.md，原会话的答复在 reply.md。
export type BlindRecord = {runId:string, status:'played'|'skipped', thread?:string, problem?:string, changed?:boolean}
export type Snapshot = {runId:string, methodId:string, digest:string}
// 工坊自己测到的玩法证据。core 为 verified 才表示真实触控后底座在正式局记录了首个核心操作。
// share 为 verified 表示两位未登录玩家从分享页打开、同房、互见和操作都通过，没有它不能公开。
export type Evidence = ({core:'verified', action:string, steps:number} | {core:'unverified', problem:string}) & {share?:'verified'}
// 精简前签收的证据另带双指结果，原样保留，status 按当时的范围列出。
type Legacy = {touch?:'combo'|'single'}
export type Game = {
  schemaVersion:1, gameId:string, title:string, url:string, video?:string,
  createdAt:string, updatedAt:string, threadId?:string, draft?:string, localOnly?:boolean,
  // true 只发测试号，由 --staging-only 写入。false 表示用户已用 publish --prod 明确转正式号。没有这个字段的照旧双号发布。
  stagingOnly?:boolean,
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
  // 建档时或发布时用 --no-tag 关闭，公开后不自动登记到标签队列。
  noTag?:true,
  // 本作固定使用的工坊版本，从建档到双号公开。没有的用主目录现行代码。
  version?:{id:string,commit:string},
  // 由批量队列派发时的队列条目。签收后由队列安排发布，制作进程自己不发。
  queue?:string,
  blind?:BlindRecord
}
export const now = ()=>new Date().toISOString()
// 只记录建档时用的是哪一版验收，便于追溯。验收更新后，在途作品照常续作，按当前验收核对。
export function checkHash(){
  return sha(['check.ts','foundation.ts','runtime.ts','touch.ts','roomCheck.ts'].map(f=>sha(readFileSync(join(import.meta.dirname,f)))).join('/'))
}
// 只给没有自存底座的旧作用，自存了的作品不看这张表。
// 底座更新只影响本机自测、不改变成品内容和验收标准时，在新摘要下登记仍可续作的旧摘要。
// 底座再次变化后新摘要不在表里，旧作照常拒绝，须重新判断能否兼容。没有这样的在途作品时留空。
const sameFoundation:Record<string,readonly string[]>={
  // 93ec 之后新增按需使用的 App 能力指南和 src/bridge.ts，56fd 之后安全区改为始终按系统报的值避让并扩充 layout 自测。
  // 0ad1 之后固定文件只换了 server/dev.mjs，验收会补齐，其余是分享页的邀请按钮、share 自测和说明，旧副本没有也能玩。
  // 换上新固定文件的旧副本已实测构建和未登录分享页自测通过。
  // cebc 之后扩充 layout 自测和小屏布局说明，2018 之后让分享页的游客能进线上房间，改动都在固定文件里，验收补齐后旧副本同样生效。
  // f916 之后只改了自测浏览器的启动参数，成品和验收标准不变。
  // 109c 之后只改了 shop 自测的判断方式、说明和商店起步样式里一处不再使用的标记，成品和验收标准不变。
  // e193 之后只在自测失败的日志里多记了最近的事件和每帧用时。
  // 565a 之后玩家语言改由 src/locale.ts 判断，底座提示扩到 15 种语言，都在固定文件里，验收补齐后旧副本已实测构建、分享页和内购自测通过。
  // 文案表和自动翻译只给之后装底座的作品用。旧副本自己的文案照旧，index.html 写死的语言要由作品自己删掉。
  'a6e62f3c31e907d17600982cff220f9d1166c15ea162af997c40920ac2cf90e3':['565a80496d0e56a315e7b164dc4695957c01339a0328e6b278261efa3b63b483',
    'e1930b1e1767b425064b598d831af662b35058c619d10634efa6478e24af8836',
    '109c72aaef659646ca1046a30b9c51eededd81a347e8489529376822b6ffae82',
    'f9164eccb8dffd55df1cce20f075dab8532e9db1ded427b90ecb01b50027ae05',
    '201855d6efc08113f329b8366f2524eaeaa85436fe16a730984189f81781a2f3',
    'cebcc7c8c455f52798be9ecb1a2d40e5bcca7281c8bf4ac410fd014040d247a2',
    '0ad1612c5dee096bdea0f3a049378508bd7c85834e3e73f99ef93981c10af0ac',
    '56fd28d240e92f0d26622a0df95b812ea76ebb6e70aafbaf15c77be9281f7100',
    '93ec8560bafa57ac91e2ecb0266d00d919470487572591006c91b0dcd1221c09'],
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
export function beginRun(dir:string, actor:Actor, opts:{blind?:boolean,merged?:boolean}={}):Game['run'] {
  const prompt=(name:string)=>readFileSync(join(repo,'method/prompts',name+'.md'),'utf8')
  const method:Method={
    actor,...(opts.merged ? {create:prompt('merged').trim()} : {create:prompt('create'),integrate:prompt('integrate').trim()}),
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
