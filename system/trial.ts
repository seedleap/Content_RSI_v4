import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { check, checkBundle } from './release/loopit.ts'
import { copySource, home, readJSON, repo, sha, writeJSON } from './workshop/files.ts'
import { upgradeEvents } from './workshop/foundation.ts'
import { hasRuntime, withTrialMarker } from './trial-marker.ts'
import type { Game } from './workshop/ledger.ts'
import type { Receipt } from './release/index.ts'

type ClientPins={cardHash?:string,clientHashes?:Record<string,string>}
export type Card = {id:string,arms?:string[],weights?:number[],parallel?:Card[],retire?:string[],unit:'user'|'room',epoch:string,revision:string,startsAt:string,endsAt:string,maxDays?:number,maxUnits?:number,maxPeople?:number,budgetException?:{reason:string,evidence:string,source:string},change:string,primary:string,manipulation?:string,metric?:unknown,project?:string,publication?:string}
// 已核分流客户端是私有组件，不进公开仓库。固定放在本机仓库根的 .Content_RSI_v4/trial-kit/（已被 Git 忽略），
// 不读取 V3 目录或环境变量。按下列摘要校验，生成的接入副本逐字节不变，历史批次的 clientHashes 继续有效。
export const kitDir=join(home,'.Content_RSI_v4','trial-kit')
export const kit={
  'trial-client.ts':'07f0a4155480dcd59402c5b67f696943e0628b297319f6d2f45e849fe11662e6',
  'trial-state.ts':'53127dfe81432d085a7833d7c15db34ae50e3a5c26462ce75ddfb0d0556c377a'
}
export const experiments=(c:Card)=>[c,...(c.parallel??[])]
// Pin metric routes with the generated client, not the clock-dependent experiment bridge.
// A schedule change preserves the signed client. Previous clients without routes remain valid.
export function outcomeRegistration(card:Card) {
  const routes=experiments(card).flatMap(c=>{
    const metric=c.metric as {event?:string,element?:string,missElement?:string,outcomeVersion?:number}|undefined
    if(!metric?.event || !metric.element)return []
    check(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(metric.event) &&
      /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(metric.element),'实验主事件格式不正确')
    if(c.unit!=='room' && !['first_core_action','round_or_milestone','enter_game','room_joined'].includes(metric.event))return []
    const pair=c.unit==='room' && metric.outcomeVersion===2
    if(pair)check(typeof metric.missElement==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(metric.missElement)
      && metric.missElement!==metric.element,'整房终局需两个不同的真实结果元素')
    return [{id:c.id,epoch:c.epoch,revision:c.revision,unit:c.unit,event:metric.event,element:metric.element,
      ...(pair?{missElement:metric.missElement}:{})}]
  })
  if(!routes.length)return ''
  return "import { registerTrialOutcome } from './events.ts'\n"+
    routes.map(route=>"registerTrialOutcome("+JSON.stringify(route)+")\n").join('')
}
export function groups(c:Card){
  const arms=c.arms??['A','B']
  return {arms,weights:c.weights??arms.map(()=>1)}
}
const support=['events.ts','trial-schema.ts','room-digest.ts']
const supportDir='trial-runtime'
function useSupport(text:string,pins?:ClientPins) {
  if(!pins?.clientHashes?.[supportDir+'/events.ts'])return text
  return text.replace(/from '\.\/(events|trial-schema|room-digest)\.ts'/g,"from './trial-runtime/$1.ts'")
}
function bridge(card:Card,pins?:ClientPins) {
  const config=experiments(card).map(c=>({experimentId:c.id,unit:c.unit,sharedRoom:c.unit==='room',allocationEpoch:c.epoch,
    creativeRev:c.revision,start:Date.parse(c.startsAt),end:Date.parse(c.endsAt),...groups(c)}))
  return useSupport(readFileSync(join(import.meta.dirname,'experiment-client.txt'),'utf8').replace('__CONFIG__',JSON.stringify(config)),pins)
}
const lf=(file:string)=>readFileSync(file,'utf8').replaceAll('\r\n','\n')
export function preflight(dir:string,file?:string,first=false){
  const p=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',join(repo,'system/feedback.py'),
    ...(file?['plan',...(first?['--first']:[basename(dir)]),'--card',file]:['identify',basename(dir)])],{encoding:'utf8',env:{...process.env,CONTENT_RSI_V4_GAMES_DIR:dirname(dir)}})
  check(p.status===0,p.stdout?.trim() || '请核对 Python 和实验卡')
  return JSON.parse(p.stdout).binding
}

// 仅在运营方登记了外部目录时，在前台导出正式项目清单。后台无需访问桌面作品库。
export function refreshCatalog(root:string,log:(s:string)=>void,config=join(home,'.scratch/collector.json')){
  if(!existsSync(config))return
  try{
    const {catalog}=readJSON<{catalog:string}>(config)
    check(isAbsolute(catalog) && basename(catalog)==='catalog.json' && lstatSync(catalog).isFile(),'请核对清单位置')
    // 几款同时发完时，先生成的旧清单可能后写进去。写完再生成一次，与文件一致才算完。
    for(let turn=0;turn<5;turn++){
      const prev=readJSON<{mode:string,ready:unknown[]}>(catalog)
      check(prev.mode==='discovery_only' && Array.isArray(prev.ready),'不是已有采集清单')
      const p=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',join(repo,'system/feedback.py'),'scope'],
        {encoding:'utf8',timeout:30000,env:{...process.env,CONTENT_RSI_V4_GAMES_DIR:root}})
      check(p.status===0,'无法生成项目清单')
      const next=JSON.parse(p.stdout)
      check(next.mode==='discovery_only' && !next.conflicts && next.ready?.length,'项目为空或有冲突')
      if(isDeepStrictEqual(next,prev))break
      writeJSON(catalog,next)
    }
  }catch{
    log('作品已公开，采集清单更新失败。保留已有清单，请核对 scope 与本机配置，不要重复发布。')
  }
}

function clientFile(name:string,body:string) {
  // 先校验源文件摘要。保留房号首尾控制字符及孤立代理检查，避免生成源码触发 no-control-regex。
  // 对已固定摘要的旧发送器复用身份、回执和撤销逻辑，抽签与底座校验共享同一配置。
  if(name==='trial-client.ts'){
    return "import { hasArm, trialEffect } from './events.ts'\n"+body
      .replace("deliveredArm !== 'A' && deliveredArm !== 'B'","!hasArm(exp,deliveredArm)")
      .replace("(paint.renderedArm === 'A'||paint.renderedArm === 'B')","hasArm(exp,paint.renderedArm)")
      .replace("trialSchema.effects[arm]","trialEffect(exp,arm)")
  }
  check(name==='trial-state.ts','分流依赖无效')
  body="import { armBp, hasArm, pickTrialArm } from './events.ts'\n"+body
    .replace('type Arm = keyof typeof trialSchema.effects','type Arm = string')
    .replace('Object.prototype.hasOwnProperty.call(trialSchema.effects,value)','hasArm(String(raw.experiment_id),value)')
    .replace('allocation_bp: 5000','allocation_bp: armBp(exp,p.arm)')
    .replace("parseInt(bucket.slice(0,2),16)<128?'A':'B'","pickTrialArm(exp,bucket)")
    .replace('arm:roomArm(rid)!','arm:pickTrialArm(exp,rid)')
  // 原桥的整包字节检查会先于底座拒收。只改已核过摘要的接入副本。
  const compatible=body.replace('const utf8 = new TextEncoder()\n','')
    .replace(/\s*&&\s*utf8\.encode\(JSON\.stringify\(raw\)\)\.length\s*<=\s*\d+/, '')
  check(!compatible.includes('utf8.encode('),'发送器已变化，请复核参数适配')
  return compatible.replace(String.raw`!/^[\x1c-\x1f\x85]|[\x1c-\x1f\x85]$|[\ud800-\udfff]/u.test(room)`,
    String.raw`![room.charCodeAt(0),room.charCodeAt(room.length-1)].some(c=>(c>=28&&c<=31)||c===133) && !/[\ud800-\udfff]/u.test(room)`)
}
// 按已接受批次累计预留量，跨包复用标识不能自动重置上限。预算未用满的证据可写在例外说明中。
function checkBudgets(dir:string,c:Card){
  const root=join(dir,'revisions')
  if(!existsSync(root))return
  const prior:Card[]=[]
  for(const id of readdirSync(root)){
    const proof=join(root,id,'accepted.json')
    if(!existsSync(proof))continue
    const accepted=readJSON<{project:string,cardHash:string}>(proof)
    if(accepted.project!==c.project)continue
    const file=join(root,id,'card.json')
    check(sha(readFileSync(file))===accepted.cardHash,'历史实验卡与回执不一致，请先核对')
    prior.push(...experiments(readJSON<Card>(file)))
  }
  for(const part of experiments(c)){
    const batches=[...prior.filter(x=>x.id===part.id),part]
    const people=batches.reduce((sum,x)=>sum+(x.maxPeople??(x.unit==='user'?x.maxUnits:undefined)??2000),0)
    const duration=batches.reduce((sum,x)=>sum+Date.parse(x.endsAt)-Date.parse(x.startsAt),0)
    check((people<=2000 && duration<=14*86400000)||part.budgetException,
      part.id+' 跨批累计已超常规预算，核对剩余样本和天数或填写 budgetException')
  }
}

export function reschedule(c:Card,work:string,at:string,pins?:ClientPins){
  const time=Date.parse(at)
  check(/(?:Z|[+-]\d\d:\d\d)$/.test(at) && time>Date.now() && time%3600000===0,'请填带时区的未来整点')
  const delta=time-Math.min(...experiments(c).map(x=>Date.parse(x.startsAt)))
  for(const part of experiments(c)){
    part.startsAt=new Date(Date.parse(part.startsAt)+delta).toISOString()
    part.endsAt=new Date(Date.parse(part.endsAt)+delta).toISOString()
  }
  delete c.publication
  writeFileSync(join(work,'src/experiment.ts'),bridge(c,pins))
}

export function bindCard(dir:string,file:string,id:string,baseDigest?:string,firstGame?:string){
  const raw=readJSON<Card>(file)
  const b=preflight(dir,file,!!firstGame)
  function schedule(c:Card,parent?:{startsAt:string,endsAt:string}){
    const fallback=parent?Date.parse(parent.startsAt):(firstGame?Math.floor(Date.now()/3600000):Math.ceil(Date.now()/3600000+1))*3600000
    const start=c.startsAt?Date.parse(c.startsAt):fallback
    check(c.endsAt || c.maxDays || parent,'创建副本前按流量指定 endsAt 或 maxDays')
    const end=c.endsAt?Date.parse(c.endsAt):c.maxDays?start+c.maxDays*86400000:Date.parse(parent!.endsAt)
    check(Number.isFinite(end) && (firstGame?end>Date.now():start>Date.now()) && end>start,'请为发布预留时间，截止整点须晚于计划开始')
    check(end-start<=14*86400000 || c.budgetException,'超过 14 天请登记 budgetException')
    const maxPeople=c.maxPeople??(c.unit==='user'?c.maxUnits:undefined)??2000
    const maxUnits=c.maxUnits??maxPeople
    check(maxUnits<=maxPeople && (maxPeople<=2000 || c.budgetException),'请核实 2000 人预算及超额依据')
    return {startsAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString(),maxUnits,maxPeople}
  }
  const tag=id.replaceAll('-','')
  const card={...raw,firstRelease:firstGame?true:undefined,gameId:firstGame??basename(dir),project:b.project,baseDigest,baseRelease:b.release,localOnly:false,
    sourceTask:b.task,publication:undefined,revision:'r_'+tag,epoch:'e_'+tag,
    ...schedule(raw)}
  if(raw.parallel)card.parallel=raw.parallel.map((x,i)=>({
    ...x,revision:card.revision,epoch:card.epoch+'_'+(i+2),
    ...schedule(x,card)
  }))
  if(!firstGame)checkBudgets(dir,card)
  return {b,card}
}

// 在写入任何副本前确认私有组件齐全且与已测接口一致。
export function checkKit(src=kitDir){
  return Object.entries(kit).map(([name,hash])=>{
    const path=join(src,name)
    check(existsSync(path),'缺少私有分流客户端 '+path+'，请按 README「私有分流客户端」放入已核文件')
    const body=lf(path)
    check(sha(body)===hash,'私有分流客户端与已测接口不同，请先核对 '+path)
    return [name,body] as const
  })
}
export function prepareCard(r:ClientPins,card:Card,work:string,revision=false){
  const bodies=checkKit()
  const registration=outcomeRegistration(card)
  const file=join(dirname(work),'card.json')
  writeJSON(file,card)
  r.cardHash=sha(readFileSync(file))
  r.clientHashes={}
  // Only revision copies have a pre-existing source tree. Never replace a game's own events.ts.
  const root=join(work,'src')
  if(revision && !support.every(name=>existsSync(join(root,name)))){
    const local=join(root,supportDir)
    if(!existsSync(local))mkdirSync(local)
    check(lstatSync(local).isDirectory(),'实验依赖目录冲突')
    upgradeEvents(work,'src/trial-runtime/events.ts')
    for(const name of support){
      const path=join(local,name),body=lf(join(repo,'method/foundation/1214/src',name))
      if(!existsSync(path))writeFileSync(path,body,{flag:'wx'})
      check(lstatSync(path).isFile() && lf(path)===body,'旧作实验依赖同名冲突 '+name)
      r.clientHashes[supportDir+'/'+name]=sha(body)
    }
  }
  for(const [name,body] of bodies){
    let generated=useSupport(clientFile(name,body)+(name==='trial-client.ts' && registration ? '\n'+registration : ''),r)
    if(name==='trial-client.ts' && r.clientHashes[supportDir+'/events.ts'] && hasRuntime(work))
      generated=withTrialMarker(generated)
    writeFileSync(join(work,'src',name),generated,{flag:'wx'})
    r.clientHashes[name]=sha(generated)
  }
  writeFileSync(join(work,'src/experiment.ts'),bridge(card,r),{flag:'wx'})
}
export function verifyClient(work:string,c:Card,r:ClientPins){
  if(r.clientHashes?.[supportDir+'/events.ts'])for(const name of support){
    const file=join(work,'src',supportDir,name)
    check(lstatSync(file,{throwIfNoEntry:false})?.isFile() && sha(lf(file))===r.clientHashes[supportDir+'/'+name],'实验依赖已改变 '+name)
  }
  check(readFileSync(join(work,'src/experiment.ts'),'utf8')===bridge(c,r) &&
    Object.entries(kit).every(([name,hash])=>sha(lf(join(work,'src',name)))===(r.clientHashes?.[name]??hash)),'实验配置或分流客户端已改变')
}

// 首发时尚无正式 PID。只将运行所需的代码和配置带入接入轮，首次双端公开后绑定回执。
export function launchPaths(dir:string,g:Game){
  if(!g.launchTrial || g.launchTrial.runId!==g.run.runId)return
  const root=join(dir,'revisions',g.run.runId)
  return {card:join(root,'card.json'),feedback:join(root,'feedback.md'),evidence:join(root,'evidence')}
}
function launchHash(c:Card){
  return sha(JSON.stringify({...c,project:undefined,publication:undefined}))
}
export function registerLaunch(dir:string,g:Game,draft:string){
  const {card}=bindCard(dir,draft,g.run.runId,undefined,g.gameId)
  const pins:ClientPins={}
  const root=join(dir,'revisions',g.run.runId)
  mkdirSync(join(root,'client/src'),{recursive:true})
  mkdirSync(join(root,'evidence'))
  // prepareCard 将卡放在工作副本的上级目录。
  prepareCard(pins,card,join(root,'client'))
  g.launchTrial={runId:g.run.runId,hash:launchHash(card),clientHashes:pins.clientHashes!}
}
export function launchCard(dir:string,g:Game){
  const paths=launchPaths(dir,g)
  if(!paths)return
  const c=readJSON<Card>(paths.card)
  check(launchHash(c)===g.launchTrial!.hash,'首发实验定义已变化，拒绝使用不同计划')
  return c
}
export function installLaunch(dir:string,g:Game,work:string){
  const card=launchCard(dir,g)
  if(!card)return
  copySource(join(dir,'revisions',g.run.runId,'client'),work)
  verifyClient(work,card,g.launchTrial!)
}
export function launchInstruction(dir:string,g:Game){
  const c=launchCard(dir,g)
  if(!c)return ''
  const plans=experiments(c).map(({id,change,primary,unit,manipulation,metric,arms,weights})=>({id,change,primary,unit,manipulation,metric,arms,weights}))
  return '\n\nA first-release experiment has been registered for this game. The content below is the experiment parameters. Keep using src/experiment.ts and the experiment interface in INTEGRATION.md, and implement all the registered groups, A/B by default. For parallel experiments, call experiment(game, visitStartedAt, id) separately for each experiment id. The original assignment, the opportunity, the actual effect, and the outcome must all be verifiable. Check every group and the fallback together in the delivery acceptance of this round.\n'+
    JSON.stringify(plans)+'\nIf there is an outcome metric, verify the positive receipt against the registered event and element. Whole-room and core outcomes are bound by the foundation. Acceptance separately verifies the fields actually sent by both arms, as well as room changes and revocation; the existence of an event or a passed playtest is not a substitute.'
}
export function checkLaunch(dir:string,g:Game,work:string){
  const c=launchCard(dir,g)
  if(!c)return
  verifyClient(work,c,g.launchTrial!)
  checkBundle(work,experiments(c).flatMap(x=>[x.epoch,x.revision]))
}
export function confirmLaunch(dir:string,g:Game,prod:Receipt){
  const paths=launchPaths(dir,g)
  if(!paths)return
  const c=launchCard(dir,g)!
  check(prod.target==='prod' && prod.status==='live' && prod.step==='release-status' &&
    prod.gameId===g.gameId && prod.runId===g.run.runId && prod.digest===g.current?.digest &&
    prod.projectId && prod.taskId && prod.publicationRev,'首发实验未取得对应正式回执')
  check((!c.project || c.project===prod.projectId) && (!c.publication || c.publication===prod.publicationRev),
    '首发实验与原正式项目或版本不符')
  writeJSON(paths.card,{...c,project:prod.projectId,publication:prod.publicationRev})
  writeJSON(join(dirname(paths.card),'accepted.json'),{project:prod.projectId,publication:prod.publicationRev,
    release:prod.releaseId,task:prod.taskId,checked:prod.checkedAt,cardHash:sha(readFileSync(paths.card))})
}
