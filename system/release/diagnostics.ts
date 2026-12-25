import { constants } from 'node:os'
import { safeLine } from '../workshop/runtime.ts'

// 命令输出可能含账号、项目和本机路径。回执只留状态和一行脱敏后的原因，不附原输出或 cause。
const reasons = {
  interrupted: '收到中断信号',
  timeout: '达到工坊执行时限',
  upgrade: '需要升级本机 Loopit CLI',
  network: '网络连接异常',
  command: '执行失败',
  signalled: '进程被信号终止',
  invalidResponse: '工具回执不是有效的 JSON 对象',
  validation: '发布校验未通过',
}
export type Diagnostic = {
  tool:'loopit'|'pnpm'
  command:string
  reason:keyof typeof reasons
  detail?:string
  // 工具已明确拒绝，或本机没能执行。这次上传不会有提交。
  rejected?:true
  // 停在 Creator 的本机检查，部署请求还没有发出。没有这个标记的失败，结果都按未知处理。
  unsent?:Unsent
  releaseResult?:ReleaseResult
  httpStatus?:number
  exitCode?:number
  signal?:string
  elapsedMs?:number
}
type Unsent = 'typecheck'|'build'|'room'
type ReleaseResult = {status:'unknown'|'failed', code?:string, blockReason?:string, detail?:string}

// 按形状脱敏：凭据、网址、邮箱、引号内的内容、路径、账号名和各类编号都不保留。
const hidden:[RegExp,string][] = [
  [/\b[a-z][a-z\d+.-]*:\/\/\S+/gi,'…'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,'…'],
  [/(?<!\w)(["'`]).*?(?:\1|$)|“[^”]*”|「[^」]*」/g,'…'],
  [/(?<![\w@.…-])(?:~|\.{1,2})?(?:\/[^\s/:;,)]+)+\/?(?: [^\s/:;,)]+\/[^\s:;,)]*)*|\b[a-z]:\\\S+/gi,'…'],
  [/\b(accounts?|user(?:name)?s?|profiles?|owners?|(?:signed|logged) in as)(?:\s*[:=]\s*|\s+)(?!(?:is|are|was|has|have|does|do|not|must|cannot|can|may|in|on|for|with|to)\b)[^\s,;)]+/gi,'$1 …'],
  [/\b\w+(?:-\w+){2,}\b|\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{8,}|\b(?=\w*\d)[A-Z\d]{16,}\b|\b\d{6,}\b|[\w+/=-]{40,}/g,'…'],
  [/…(?:[\s:,]*…)+/g,'…'],
]
export function shortReason(text:string) {
  const line=hidden.reduce((s,[shape,to])=>s.replace(shape,to),safeLine(text.replace(/\s+/g,' '))).trim()
  return /\p{L}/u.test(line) ? line.slice(0,160) : undefined
}
// JSON 回执取其中的错误，其余输出取第一行报错，没有报错行时取最后一行。
const errorLine=/[Ee]rror|[Ff]ail|[Dd]enied|[Cc]annot|[Mm]ust|HTTP|\bE[A-Z]{4,}\b|[A-Z]_[A-Z]/
function explain(stdout:string, stderr:string) {
  let doc
  try { doc=JSON.parse(stdout) } catch { /* 普通文本 */ }
  const e=doc?.error
  const told=typeof e==='string' ? e : [e?.code,e?.message].filter(v=>typeof v==='string').join(' ')
  if(told)return shortReason(told)
  const lines=(stderr+'\n'+(doc===undefined ? stdout : '')).split('\n').filter(s=>s.trim() && !s.includes('ELIFECYCLE'))
  return shortReason(lines.find(s=>errorLine.test(s)) ?? lines.at(-1) ?? '')
}

const upgrade=/must be upgraded|upgrade.required/i
// 平台的明确拒绝和本机无法执行。与网络报错同时出现时以这些为准。
const refused=new RegExp('\\b(?:source_changed|artifact_changed|delivery_failed|build_failed|project_busy|delivery_busy|project_locked|'+
  'base_task_mismatch|ENOENT|EACCES|ENOSPC|ENOMEM|EMFILE|ERR_CHILD_PROCESS_STDIO_MAXBUFFER)\\b|The project build failed:|'+
  'closed without a commit|changed after the game was built|not a build of this delivery|project is busy|running for this project','i')
const offline=/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/i
// Creator 在 deploy-* 里先跑本机检查，全部通过才发部署请求。
const local:[RegExp,Unsent][] = [
  [/Dock backend type-check failed:/,'typecheck'],
  [/The project build failed:/,'build'],
  [/Fix the game, rebuild, then call deploy_colyseus again/,'room'],
]
// 被时限终止的 deno 没有任何输出，断网时报依赖加载失败。其余都是作品自己的类型错误，重试没有意义。
const unfinished=/type-check failed:\s*(?:Command failed: deno check|error: Failed loading [^\n]*\s+(?:\d+: )?error sending request)/
const httpStatus=/\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:Code)?|Loopit answered)["']?[\s:=]+([45]\d\d)\b/gi

// 单个作品的 release 回执。只认项目相符、计数一致的一行，返回平台给出的状态、错误码和未满足的前置条件。
export function releaseResult(output:unknown,expected?:string):ReleaseResult|undefined {
  if(typeof output!=='string'||output.length>1024*1024||!expected)return
  try {
    const doc=JSON.parse(output)
    if(doc?.summary?.total!==1||!Array.isArray(doc.results)||doc.results.length!==1)return
    const row=doc.results[0]
    if(row?.projectId!==expected||!['unknown','failed'].includes(row?.status)||doc.summary[row.status]!==1)return
    if(['live','in_review','private','failed','unknown'].some(k=>k!==row.status&&doc.summary[k]!==0))return
    const message=typeof row.error?.message==='string'?row.error.message.trim():''
    const raw=typeof row.error?.code==='string'?row.error.code.trim():''
    const code=/^[a-z][a-z\d_.-]{0,63}$/i.test(raw) && !/\d{4}/.test(raw) ? raw.toUpperCase().replace(/[.-]/g,'_') : undefined
    const blockReason=code!=='NOT_PUBLISHABLE'?undefined:
      message==='A newer version of this game is still being built or delivered.'?'task_running':
      message==='The build of this version is still being prepared.'?'artifacts_pending':
      /^This game has no playable build to publish \((no_build|task_failed|task_deleted|artifacts_invalid|multiplayer_required)\)\.$/.exec(message)?.[1]
    const detail=blockReason ? undefined : shortReason(message)
    return {status:row.status,...(code?{code}:{}),...(blockReason?{blockReason}:{}),...(detail?{detail}:{})}
  }catch{return}
}

export function validationDiagnostic(step:string,e:unknown):Diagnostic {
  const detail=shortReason(e instanceof Error ? e.message : String(e))
  return {tool:'loopit',command:step,reason:'validation',...(detail?{detail}:{})}
}

// 没有明确结论的失败：不是拒绝、校验失败或参数问题，平台上可能有也可能没有变化。
function inconclusive(d:Diagnostic):boolean {
  return d.tool==='loopit' && !d.rejected &&
    ['command','network','interrupted','timeout','signalled'].includes(d.reason) &&
    d.exitCode!==0 && (d.httpStatus===undefined || d.httpStatus>=500) &&
    (d.reason!=='command' || d.httpStatus!==undefined || d.exitCode!==undefined)
}
// 仅允许进一步核对提交。明确的拒绝、校验失败或其他步骤错误都不能续办上传。
export function uncertainUpload(d:Diagnostic):boolean {
  return d.command==='publish' && inconclusive(d)
}
// 首发可以在核实平台没有提交后重传的失败。
export function repeatableUpload(d:Diagnostic):boolean {
  return ['deploy-colyseus','deploy-dock','publish'].includes(d.command) && inconclusive(d)
}
// 平台在写入发布之前就拒绝了：任务还没更新完，或产物还在准备。同一任务稍后再送审是安全的。
export function notReady(d:Diagnostic|undefined):boolean {
  const r=d?.releaseResult
  return d?.command==='release' && r?.status==='failed' && r.code==='NOT_PUBLISHABLE' &&
    (r.blockReason==='task_running'||r.blockReason==='artifacts_pending')
}

export class CommandFailure extends Error {
  readonly diagnostic:Diagnostic
  constructor(tool:Diagnostic['tool'], command:string, elapsedMs:number, error:unknown, reason:'timeout'|'interrupted'|'invalidResponse'|'command'='command',releaseProject?:string) {
    const d:Diagnostic={tool,command,reason,elapsedMs:Math.round(elapsedMs)}
    const e=error as {code?:unknown;signal?:unknown;stderr?:unknown;stdout?:unknown}|undefined
    if(reason!=='timeout' && reason!=='interrupted' && e){
      const text=(v:unknown)=>typeof v==='string'?v:''
      if(typeof e.code==='number' && Number.isInteger(e.code) && e.code>=0 && e.code<=255)d.exitCode=e.code
      if(typeof e.signal==='string' && Object.hasOwn(constants.signals,e.signal)) d.signal=e.signal
      const release=releaseResult(e.stdout,releaseProject)
      const output=[text(e.code),text(e.stderr),release?'':text(e.stdout)].join('\n')
      const plain=output.replace(/\u001b\[[\d;]*m/g,'')
      if(tool==='loopit' && command.startsWith('deploy-'))d.unsent=local.find(([shape])=>shape.test(plain))?.[1]
      const stalled=unfinished.test(plain)
      const check=d.unsent==='typecheck' ? stalled ? 'Dock 类型检查没有跑完' : /TS\d+[^\n]*/.exec(plain)?.[0] : undefined
      const detail=release ? undefined : check ? shortReason(check) : text(e.code) || explain(text(e.stdout),text(e.stderr))
      if(!d.unsent)delete d.unsent
      if(release)d.releaseResult=release
      if(detail)d.detail=detail
      for(const http of output.matchAll(httpStatus)){
        d.httpStatus=Number(http[1])
        if(d.httpStatus<500)break
      }
      if(refused.test(output) || d.unsent==='room' || (d.unsent==='typecheck' && !stalled))d.rejected=true
      if(upgrade.test(output))d.reason='upgrade'
      else if(d.signal)d.reason='signalled'
      else if(!d.rejected && offline.test(output))d.reason='network'
    }
    const r=d.releaseResult
    const parts=[r?.status,r?.code,r?.blockReason,r?.detail,d.detail,d.httpStatus && 'HTTP '+d.httpStatus,
      d.exitCode===undefined?undefined:'退出码 '+d.exitCode,d.signal,d.elapsedMs+' ms']
    super(tool+' '+command+' '+reasons[d.reason]+'（'+parts.filter(Boolean).join('，')+'）')
    this.name='CommandFailure'
    this.diagnostic=d
  }
}

export function diagnosticOf(error:unknown):Diagnostic|undefined {
  return error instanceof CommandFailure ? error.diagnostic : undefined
}
