import { constants } from 'node:os'
import { createHash } from 'node:crypto'

// 命令输出可能包含账号信息。只把预定义的分类和数字写到回执，不能附上原错误或 cause。
const reasons = {
  interrupted: '收到中断信号',
  timeout: '达到工坊执行时限',
  upgrade: '需要升级本机 Loopit CLI',
  network: '网络连接异常',
  command: '执行失败',
  signalled: '进程被信号终止',
  outputLimit: '输出超过工坊大小限制',
  invalidResponse: '工具回执不是有效的 JSON 对象',
  validation: '发布校验未通过',
}
const commandNames = new Set(['build','install','run','link','pull','deploy-colyseus','deploy-dock','publish','release','release-status'])
const codes = [
  'UPGRADE_REQUIRED','source_changed','artifact_changed',
  'delivery_failed','build_failed','project_busy','delivery_busy','project_locked','base_task_mismatch',
  'ERR_CHILD_PROCESS_STDIO_MAXBUFFER','ENOENT','EACCES','ENOSPC','ENOMEM','EMFILE',
  'ERR_PNPM_OUTDATED_LOCKFILE','ERR_PNPM_FETCH_404','ERR_PNPM_NO_OFFLINE_TARBALL',
] as const
const network = [
  'ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH','EPIPE',
  'UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE',
] as const
const uncertainCodes = ['OPERATION_UNKNOWN','TOOL_CALL_DEADLINE',...network] as const
const failurePattern = new RegExp('\\b(' + codes.join('|') + ')\\b', 'i')
const uncertainPattern = new RegExp('\\b(' + uncertainCodes.join('|') + ')\\b', 'i')
const statusPattern = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:Code)?|Loopit answered)["']?[\s:=]+([45]\d\d)\b/gi
const validations = {
  '原交付尚未证实就绪，未调用 release':'delivery_not_ready',
  '发布状态前后不符，未调用 release':'release_state_drift',
  'JSON 无效或编号精度不足':'invalid_json',
  '存档与验收记录不符，停止操作':'source_digest_mismatch',
  '构建后存在意外的项目绑定':'unexpected_binding',
  '构建输出 dist/index.html 缺失、为空、超限或不是普通文件':'missing_build_output',
  '本地项目绑定 缺失、为空、超限或不是普通文件':'invalid_binding',
  '项目编号 无效或缺失':'invalid_project_id',
  '提交任务编号 无效或缺失':'invalid_task_id',
  '云端有未决变更，先核对':'remote_busy',
  '云端项目不符':'remote_project_mismatch',
  '新项目与另一环境冲突':'binding_conflict',
  'Creator 部署回执无效':'deployment_failed',
  'Dock 部署未就绪':'dock_not_ready',
  'Dock 绑定与本次部署不符':'dock_binding_mismatch',
  '部署后项目发生变化':'deployment_project_mismatch',
  '部署后交付记录或基线不符':'deployment_delivery_mismatch',
  '上传失败':'upload_failed',
  '平台未识别玩法说明':'description_missing',
  '缺少 Loopit Runtime':'runtime_missing',
  '上传尚未提交':'upload_uncommitted',
  '上传后提交版本未更新或项目不符':'upload_commit_mismatch',
  '交付任务与提交不符':'delivery_task_mismatch',
  '上传任务不符':'upload_task_mismatch',
  '上传构建号 无效或缺失':'invalid_upload_build',
  '需要且仅接受一份发布回执':'receipt_count_mismatch',
  '尚未证实公开发布或送审':'receipt_unconfirmed',
  '平台回执不是公开发布':'receipt_not_public',
  '发布项目不符':'receipt_project_mismatch',
  '回执未对应本次提交':'receipt_task_mismatch',
  '发布构建号不符':'receipt_build_mismatch',
  '发布构建号 无效或缺失':'invalid_receipt_build',
} as const
const validationCodes=new Map(Object.entries(validations))
const knownReleaseCodes=new Set([
  'REVIEW_REJECTED','NOT_PUBLISHED','NOT_PUBLISHABLE','NOT_STARTED','UNAUTHORIZED','NETWORK',
  'CLIENT_UPGRADE_REQUIRED','TOOL_CALL_DEADLINE','PROJECT_BUSY','PROJECT_LOCKED',
  'BASE_TASK_MISMATCH','DELIVERY_BUSY','OPERATION_UNKNOWN','ERROR'
])
// Keep only public service vocabulary, never the message, fix, project, or arbitrary code.
const serviceWords = new Set(('PROJECT WORKSPACE GAME TASK VERSION RELEASE PUBLISH PUBLISHED PUBLICATION BUILD SOURCE DELIVERY '+
  'NOT READY COMMITTED CURRENT LATEST INVALID MISSING REQUIRED UNAVAILABLE BUSY CONFLICT FOUND FAILED '+
  'PERMISSION DENIED FORBIDDEN OWNER ACCESS ACCOUNT SCOPE AUTH TOKEN EXPIRED LIMIT BLOCKED RATE TOO MANY REQUESTS '+
  'METADATA CONTENT DESCRIPTION TITLE NAME COVER IMAGE FILE EMPTY SIZE FORMAT URL INVALIDATION LENGTH LONG '+
  'VISIBILITY PUBLIC PRIVATE REMIX DISABLED ENABLED REVIEW AUDIT REJECTED PENDING ALREADY IN PROGRESS '+
  'RESOURCE SERVICE BACKEND SERVER CLIENT TOOL REQUEST ARGUMENT ARGUMENTS PARAMETER PARAMS BAD ERROR UNSUPPORTED '+
  'CANNOT BE HAS NO DOES EXIST MATCH MISMATCH INSUFFICIENT QUOTA OPERATION ALLOWED TIMEOUT').split(' '))
const clues = [
  ['cover',/\b(cover|thumbnail|image)\b|封面/i],
  ['listing',/\b(description|title|listing|metadata)\b|简介|标题|文案/i],
  ['permission',/\b(unauthorized|forbidden|owner|permission|access denied|account|scope)\b|权限|归属|账号/i],
  ['version',/\b(task|version|commit|committed|build|branch)\b|版本|任务|构建/i],
  ['review',/\b(audit|review|rejected|moderation)\b|审核|拒审/i],
  ['busy',/\b(busy|locked|pending|not ready|conflict)\b|未就绪|占用|冲突/i],
  ['quota',/\b(quota|rate limit|too many requests)\b|限流|额度/i],
  ['settings',/\b(visibility|remix)\b|可见性|二创/i],
] as const
function serviceFailure(error:unknown) {
  const e=error as {code?:unknown,message?:unknown,fix?:unknown}
  const raw=typeof e?.code==='string'?e.code.trim():''
  const token=/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(raw)?raw.toUpperCase().replace(/[.-]/g,'_'):''
  if(token==='NOT_PUBLISHABLE'){
    // These service messages are distinct preconditions. Never retain the free text or infer retry authority.
    const message=typeof e.message==='string'?e.message.trim():''
    const reason=message==='A newer version of this game is still being built or delivered.'?'task_running':
      message==='The build of this version is still being prepared.'?'artifacts_pending':
      /^This game has no playable build to publish \((no_build|task_failed|task_deleted|artifacts_invalid|multiplayer_required)\)\.$/.exec(message)?.[1]
    return reason?{code:token,blockReason:reason}:{code:token}
  }
  if(knownReleaseCodes.has(token))return {code:token}
  const http=/^HTTP_([45]\d\d)$/.exec(token)
  const words=token.split('_')
  const code=http||words.length<=7&&words.every(k=>serviceWords.has(k))?token:'UNCLASSIFIED'
  const text=[token.replaceAll('_',' '),e?.message,e?.fix].filter((v):v is string=>typeof v==='string').map(x=>x.slice(0,2048)).join(' ')
  const topics=clues.filter(([,p])=>p.test(text)).map(([label])=>label)
  return {code,...(http?{httpStatus:Number(http[1])}:{}),...(topics.length?{topics}:{}),
    ...(token&&code==='UNCLASSIFIED'?{codeTag:createHash('sha256').update(token).digest('hex').slice(0,16)}:{})}
}
// A single game's CLI response. No message, identity, fix, retry flag or workspace may escape.
export function releaseResult(output:unknown,expected?:string){
  if(typeof output!=='string'||output.length>1024*1024||!expected)return
  try {
    const doc=JSON.parse(output)
    if(doc?.summary?.total!==1||!Array.isArray(doc.results)||doc.results.length!==1)return
    const row=doc.results[0]
    if(row?.projectId!==expected||!['unknown','failed'].includes(row?.status)||doc.summary[row.status]!==1)return
    if(['live','in_review','private','failed','unknown'].some(k=>k!==row.status&&doc.summary[k]!==0))return
    return {status:row.status as 'unknown'|'failed',...serviceFailure(row.error)}
  }catch{return}
}
export type Diagnostic = {
  releaseResult?:ReturnType<typeof releaseResult>
  dockFailure?:'typecheck_dependency'|'typecheck'|'deployment'|'health'|'configuration'
  tool:'loopit'|'pnpm'
  command:string
  reason:keyof typeof reasons
  code?:typeof codes[number]|typeof uncertainCodes[number]|typeof validations[keyof typeof validations]|'validation_failed'
  httpStatus?:number
  exitCode?:number
  signal?:string
  elapsedMs?:number
}

export function validationDiagnostic(step:string,e:unknown):Diagnostic {
  const message=e instanceof Error && typeof e.message==='string' ? e.message : ''
  const code=message.startsWith('存档与验收记录不符，停止操作：') ? 'source_digest_mismatch' : validationCodes.get(message)??'validation_failed'
  return {tool:'loopit',command:commandNames.has(step)?step:'unknown',reason:'validation',code}
}

// 仅允许进一步核对提交。明确的拒绝、校验失败或其他步骤错误都不能续办上传。
export function uncertainUpload(d:Diagnostic):boolean {
  if(d.tool!=='loopit'||d.command!=='publish'||!['command','network','interrupted','timeout','signalled'].includes(d.reason))return false
  if(d.exitCode!==undefined && (!Number.isInteger(d.exitCode)||d.exitCode<1||d.exitCode>255))return false
  if(d.httpStatus!==undefined && (!Number.isInteger(d.httpStatus)||d.httpStatus<500||d.httpStatus>599))return false
  if(d.code!==undefined)return uncertainCodes.some(code=>code===d.code)
  return d.reason!=='command' || d.httpStatus!==undefined || d.exitCode!==undefined
}

function identify(output:string):Diagnostic['code'] {
  if (/must be upgraded|upgrade.required/i.test(output)) return 'UPGRADE_REQUIRED'
  const match=failurePattern.exec(output)?.[1].toUpperCase()
  if(match)return codes.find(c=>c.toUpperCase()===match)
  // CLI 的 ToolFailure 有时只输出固定文案，不含错误码。
  if(/The project build failed:/i.test(output))return 'build_failed'
  if(/The delivery was closed without a commit/i.test(output))return 'delivery_failed'
  if(/changed after the game was built/i.test(output))return 'source_changed'
  if(/not a build of this delivery/i.test(output))return 'artifact_changed'
  if(/project is busy|running for this project/i.test(output))return 'project_busy'
  const uncertain=uncertainPattern.exec(output)?.[1].toUpperCase()
  return uncertainCodes.find(code=>code===uncertain)
}

export class CommandFailure extends Error {
  readonly diagnostic:Diagnostic
  constructor(tool:Diagnostic['tool'], command:string, elapsedMs:number, error:unknown, reason:'timeout'|'interrupted'|'invalidResponse'|'command'='command',releaseProject?:string) {
    const d:Diagnostic={tool,command:commandNames.has(command)?command:'unknown',elapsedMs:Math.round(elapsedMs),reason}
    const e=error as {code?:unknown;signal?:unknown;stderr?:unknown;stdout?:unknown}|undefined
    if(reason!=='timeout' && reason!=='interrupted' && e){
      if(typeof e.code==='number' && Number.isInteger(e.code) && e.code>=0 && e.code<=255)d.exitCode=e.code
      if(typeof e.signal==='string' && Object.hasOwn(constants.signals,e.signal)) d.signal=e.signal
      if(tool==='loopit' && command==='release' && releaseProject){
        const summary=releaseResult(e.stdout,releaseProject)
        if(summary)d.releaseResult=summary
      }
      const text=[e.code,e.stderr,d.releaseResult?undefined:e.stdout].filter(v=>typeof v==='string').join('\n')
      if(tool==='loopit' && command==='deploy-dock'){
        if(/Dock backend type-check failed/i.test(text))
          d.dockFailure=/TS2307[\s\S]*@supabase\/supabase-js/i.test(text)?'typecheck_dependency':'typecheck'
        else if(/Dock health check/i.test(text))d.dockFailure='health'
        else if(/Dock deployment endpoints are not configured/i.test(text))d.dockFailure='configuration'
        else if(/Dock deployment (failed|returned)/i.test(text))d.dockFailure='deployment'
      }
      const code=identify(text)
      if(code)d.code=code
      for(const http of text.matchAll(statusPattern)){
        d.httpStatus=Number(http[1])
        if(d.httpStatus<500)break
      }
      if(code==='UPGRADE_REQUIRED')d.reason='upgrade'
      else if(code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')d.reason='outputLimit'
      else if(d.signal)d.reason='signalled'
      else if(network.some(x=>x===code))d.reason='network'
    }
    const hints=d.releaseResult && 'topics' in d.releaseResult ? d.releaseResult.topics?.join('/') : undefined
    const tag=d.releaseResult && 'codeTag' in d.releaseResult ? d.releaseResult.codeTag : undefined
    const block=d.releaseResult && 'blockReason' in d.releaseResult ? d.releaseResult.blockReason : undefined
    const detail=[d.releaseResult?.status,d.releaseResult?.code,block,hints,tag,d.dockFailure,d.code,d.httpStatus && 'HTTP '+d.httpStatus,d.exitCode===undefined?undefined:'退出码 '+d.exitCode,d.signal,d.elapsedMs+' ms']
    super(d.tool+' '+d.command+' '+reasons[d.reason]+'（'+detail.filter(Boolean).join('，')+'）')
    this.name='CommandFailure'
    this.diagnostic=d
  }
}

export function diagnosticOf(error:unknown):Diagnostic|undefined {
  return error instanceof CommandFailure ? error.diagnostic : undefined
}
