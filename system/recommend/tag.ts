// 标签队列：正式号公开后，把作品的正式号 PID 登记到后台的产线来源名单，来源固定为 video。
// 自动登记默认关闭。总开关和接口路径存在本机游戏库的 .tag.json，不进 Git，运行中的队列也即时生效。
// 登记失败只留下记录和补交命令，不影响已经公开的作品。
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { latest } from '../release/index.ts'
import { check, id } from '../release/loopit.ts'
import { readJSON, writeJSON } from '../workshop/files.ts'
import { now, readGame, type Game } from '../workshop/ledger.ts'
import { safeLine, type Report } from '../workshop/runtime.ts'
import { adminTool } from './index.ts'

type Settings = {enabled:boolean, api?:string}
// pending 正在登记或中途被强行结束　synced 已在名单并同步到推荐　unsynced 已在名单，推荐同步待确认　failed 未登记或结果未确认
export type TagRecord = {
  gameId:string, source:'video', projectId?:string, status:'pending'|'synced'|'unsynced'|'failed',
  version?:string, checkedAt:string, problem?:string
}
type View = {listed:boolean, synced:boolean, version?:string, problem?:string}

const exec=promisify(execFile)
const command=(gameId:string)=>'npm run -s v4 -- tag '+gameId
const problems:Record<string,string>={
  tool:'本机推荐工具版本过旧，不支持访问来源名单',
  client:'本机推荐工具无法处理这次请求，不是网络问题，请核对工具版本与工坊代码',
  login:'未能登录后台，请检查推荐工具和它的登录配置',
  cloudflare1010:'来源名单访问被拒绝（HTTP 403，Cloudflare 1010），请核对客户端标识与站点访问规则',
  401:'后台登录未通过（HTTP 401）',
  403:'来源名单访问被拒绝（HTTP 403），请核对账号有没有名单的查看和管理权限',
  404:'来源名单接口不存在（HTTP 404），请核对 --api 设置的路径',
  429:'后台访问受限（HTTP 429），请稍后补交',
  400:'后台拒绝登记这个 PID（HTTP 400）',
  format:'来源名单的响应与接口说明不符，未登记',
  full:'来源名单已满 5000 条，请先在后台清理',
  conflict:'来源名单正被频繁更新，多次重试仍有版本冲突',
  sync:'已存入来源名单，但推荐同步待确认',
  network:'与后台的连接中断，登记结果未确认',
  unconfirmed:'登记后没有在名单里读到这个 PID',
}
const explain=(code='')=>problems[code] ?? '来源名单返回 HTTP '+code

const settingsFile=(root:string)=>join(root,'.tag.json')
export function tagSettings(root:string):Settings {
  const file=settingsFile(root)
  if(!existsSync(file))return {enabled:false}
  const {enabled,api}=readJSON<Settings>(file)
  return {enabled:enabled===true,api}
}
// 只收站内路径。主机由推荐工具的登录配置决定，登录信息不会发往别处。
export function configureTag(root:string, change:{enabled?:boolean, api?:string}) {
  if(change.api!==undefined)check(/^(?:\/[\w-]+)+$/.test(change.api),'--api 需要以 / 开头的接口路径，不含域名和参数')
  const next={...tagSettings(root),...change}
  check(!next.enabled || next.api,'尚未设置接口路径，请同时加上 --api <接口路径>')
  mkdirSync(root,{recursive:true})
  writeJSON(settingsFile(root),next)
  return next
}

const recordFile=(dir:string)=>join(dir,'tag.json')
// 线上名单才是准的，本机记录读不出来就当没有，重新登记不会重复。
export function readTag(dir:string):TagRecord|undefined {
  try { return readJSON<TagRecord>(recordFile(dir)) } catch { return }
}
// status 里的标签状态。没有登记过又没有关闭的作品不列。
export function tagOf(dir:string, g:Game) {
  const r=readTag(dir)
  if(!r)return g.noTag ? {status:'off' as const} : undefined
  const {status,source,projectId,checkedAt,problem}=r
  return {status,source,projectId,checkedAt,problem,next:status==='synced' ? undefined : command(g.gameId)}
}

// 只认已确认公开的正式号回执，测试号的 PID 不登记。
function prodPid(dir:string) {
  const {gameId}=readGame(dir), prod=latest(dir,'prod'), staging=latest(dir,'staging')
  check(prod?.status==='live' && prod.step==='release-status' && prod.gameId===gameId,'正式号尚未确认公开，不能登记到标签队列')
  const projectId=id(prod.projectId,'正式项目编号')
  check(!staging || (staging.projectId?.toLowerCase()!==projectId.toLowerCase() && staging.profile!==prod.profile),'正式与测试项目或账号冲突')
  return {gameId,projectId}
}
function endpoint(dir:string) {
  const {api}=tagSettings(dirname(dir))
  check(api,'尚未设置接口路径，请先运行 npm run -s v4 -- tag --api <接口路径>')
  return api
}
async function access(api:string, projectId:string, mode:'submit'|'status', signal:AbortSignal):Promise<View> {
  const {tool,env}=adminTool()
  try {
    const {stdout}=await exec('python3',['-I','-B',join(import.meta.dirname,'tag.py'),tool,api,projectId,mode],
      {cwd:tmpdir(),env,signal,timeout:100_000,killSignal:'SIGKILL',maxBuffer:4096})
    const view=JSON.parse(stdout) as View
    check(typeof view.listed==='boolean' && typeof view.synced==='boolean','名单结果无效')
    return view
  } catch {
    throw new Error(signal.aborted ? '登记已中断，结果未确认' : '来源名单未能核验，请检查 Python 3、推荐工具和它的登录配置')
  }
}

// 只读查询线上名单，不改本机记录。
export async function queryTag(dir:string, signal:AbortSignal) {
  const {gameId,projectId}=prodPid(dir)
  const {problem,...view}=await access(endpoint(dir),projectId,'status',signal)
  check(!problem,explain(problem))
  return {gameId,source:'video',projectId,...view}
}

// 在作品写锁内调用。先落盘再联网，中途被强行结束也看得出没有登记完。
export async function submitTag(dir:string, signal:AbortSignal):Promise<TagRecord> {
  const base={...prodPid(dir),source:'video' as const}, api=endpoint(dir)
  const save=(change:Pick<TagRecord,'status'|'version'|'problem'>)=>{
    const record={...base,...change,checkedAt:now()}
    writeJSON(recordFile(dir),record)
    return record
  }
  save({status:'pending'})
  try {
    const {listed,synced,version,problem}=await access(api,base.projectId,'submit',signal)
    return save({status:synced ? 'synced' : listed ? 'unsynced' : 'failed',version,problem:synced ? undefined : explain(problem)})
  } catch(e) {
    return save({status:'failed',problem:safeLine((e as Error).message)})
  }
}

// 双号确认公开后调用。已登记过的不再联网。任何问题都只提示，不改变发布结果。
export async function autoTag(dir:string, g:Game, signal:AbortSignal, log:Report) {
  const warn=(problem?:string)=>log('作品已公开，标签队列未登记完成：'+problem+'。补交运行 '+command(g.gameId))
  try {
    if(g.noTag || !tagSettings(dirname(dir)).enabled)return
    const prev=readTag(dir)
    if(prev?.status==='synced' && prev.projectId===latest(dir,'prod')?.projectId)return
    const {status,problem}=await submitTag(dir,signal)
    if(status==='synced')log('已登记到标签队列（video）')
    else warn(problem)
  } catch(e) {
    warn(safeLine((e as Error).message))
  }
}
