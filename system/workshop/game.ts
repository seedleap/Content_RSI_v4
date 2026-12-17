import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { assertDigest, copySource, digestSource, nextGameId, validGame } from './files.ts'
import { checkHash, beginRun, logState, now, readMethod, accept, type Actor, type Evidence, type Game } from './ledger.ts'
import { foundationDigest, installBase, restorePinned } from './foundation.ts'
import { verify } from './check.ts'
import { verifyPlay } from './touch.ts'
import { SetupError, environmentFailure, safeLine, type Report } from './runtime.ts'
import { discardDraft, workPath } from './workspace.ts'

export function reviewLink(raw:string) {
  const value = raw.trim()
  const link = URL.parse(value)
  if(!link || !/^https:\/\/(?!.*https?:\/\/)\S+$/i.test(value) || link.port || link.username || link.password ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(link.hostname) ||
    /\.(local|internal|localhost)$/i.test(link.hostname) || link.href.length>2048)
    throw new Error('需要一条无凭据的公开 HTTPS 测评链接')
  for(const key of link.searchParams.keys()){
    if(/(token|signature|cookie|password|api[-_]?key|credential|authorization)/i.test(key))
      throw new Error('测评链接不能包含凭据')
  }
  const bv=/(^|\.)bilibili\.com$/i.test(link.hostname) && link.pathname.match(/^\/video\/(BV[0-9a-z]{10})(?:\/|$)/i)?.[1]
  const page=link.searchParams.get('p')
  if(bv)return 'https://www.bilibili.com/video/'+bv+'/'+(page && page!=='1' && /^[1-9]\d*$/.test(page)?'?p='+page:'')
  return link.href
}
export function bind(g:Game, id?:string){
  if(!id || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id))
    throw new Error('制作会话编号无效')
  if(g.threadId && g.threadId!==id)throw new Error('会话与原制作记录不一致')
  g.threadId=id
}

export function create(root:string,link:string,actor:Actor,opts:{id?:string,title?:string,localOnly?:boolean}={}){
  const url=reviewLink(link)
  mkdirSync(root,{recursive:true})
  const at=now(), gameId=opts.id??nextGameId(root,new Date(at))
  if(!validGame.test(gameId))throw new Error('无效的游戏编号')
  const title=opts.title?.trim()??gameId
  if(!title || title.startsWith('--') || /[\p{Cc}]/u.test(title))throw new Error('游戏标题无效')
  const dir=join(root,gameId)
  if(lstatSync(dir,{throwIfNoEntry:false}))throw new Error('该编号已存在，请换新编号')
  const temp=mkdtempSync(join(root,'.new-'))
  try{
    const g:Game={schemaVersion:1,gameId,title,url,localOnly:opts.localOnly,createdAt:at,updatedAt:at,status:'creating',run:beginRun(temp,actor)}
    logState(temp,g,'started')
    renameSync(temp,dir)
    return g
  }finally{rmSync(temp,{recursive:true,force:true})}
}

// The only source of session prompts, sent verbatim. Round one sees the creative
// prompt and the review. Integration opens to the original session only over the
// sealed, intact prototype. A forged ledger or a reopened round one is refused.
export function instructions(dir:string,g:Game){
  const method=readMethod(dir,g.run.methodId)
  const {actor}=method
  const phase=g.run.phase
  if(phase==='done')throw new Error('当前制作已交付')
  if(phase==='create'){
    if(g.prototype || g.current)throw new Error('原型已封存，首轮不能重开')
    if(method.create.split('{{review_url}}').length!==2)
      throw new Error('首轮提示词必须且只能包含一个测评链接占位符')
    return {phase,work:workPath(dir,g),prompt:method.create.replace('{{review_url}}',()=>g.url),actor}
  }
  if(!g.prototype)throw new Error('原型尚未封存，不开放底座和接入要求')
  if(!g.threadId)throw new Error('缺少原会话，停止接入')
  assertDigest(join(dir,'prototype'),g.prototype.digest)
  const work=workPath(dir,g)
  if(!lstatSync(work,{throwIfNoEntry:false})?.isDirectory())throw new Error('接入副本缺失，停止接入')
  return {phase,work,prompt:method.integrate,actor}
}
// A stop requested by the user is not a verdict. Keep it apart so resume can rerun the step.
export function fail(dir:string,g:Game,e:unknown,blocked=false,stopped=false){
  g.status=stopped?'interrupted':blocked?'blocked':'failed'
  const problem=safeLine(e instanceof Error?e.message:String(e))
  g.problem=!stopped&&!blocked&&environmentFailure(e)?safeLine('本机验收环境异常，未占用返修，修复后运行 check 复验：'+problem):problem
  logState(dir,g,g.status)
}
function checkPrototype(folder:string){
  if(existsSync(join(folder,'loopit')))throw new Error('原型包含预留的 loopit/，请移开该目录')
  if(!lstatSync(join(folder,'index.html'),{throwIfNoEntry:false})?.isFile())
    throw new Error('原型根目录缺少 index.html')
  const page=readFileSync(join(folder,'index.html'),'utf8')
  const scripts=page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)
  for(const [,attrs,body] of scripts) {
    if(/\btype\s*=\s*['"](?:application\/json|importmap)/i.test(attrs))continue
    const src=attrs.match(/\bsrc\s*=\s*["']([^"']+)/i)?.[1]
    if(!src && body.trim().length>12)return
    if(!src || src.startsWith('//'))continue
    const path=resolve(folder,src.split(/[?#]/)[0].replace(/^\//,''))
    if(path.startsWith(folder+sep) && lstatSync(path,{throwIfNoEntry:false})?.isFile())return
  }
  throw new Error('原型没有可用的本地脚本入口')
}

type Probe = (source:string, digest:string, signal:AbortSignal, draft:string)=>Promise<void>
export async function savePrototype(dir:string,g:Game,signal:AbortSignal,probe?:Probe) {
  if(g.prototype || g.run.phase!=='create')throw new Error('每款游戏的原型只保留一次')
  bind(g,g.threadId)
  const tmp=mkdtempSync(join(dir,'.prototype-'))
  try{
    const draft=workPath(dir,g)
    copySource(draft,tmp)
    checkPrototype(tmp)
    const digest=digestSource(tmp)
    const launch=probe??(await import('./preview.ts')).probePrototype
    await launch(tmp,digest,signal,draft)
    signal.throwIfAborted()
    assertDigest(tmp,digest)
    assertDigest(workPath(dir,g),digest)
    const dest=join(dir,'prototype')
    // A crash can land between the rename and the ledger. Adopt only the identical seal.
    const sealed=lstatSync(dest,{throwIfNoEntry:false})
    if(sealed && (!sealed.isDirectory() || digestSource(dest)!==digest))throw new Error('原型已存在，拒绝覆盖')
    if(!sealed)renameSync(tmp,dest)
    g.prototype={runId:g.run.runId,methodId:g.run.methodId,digest}
    g.status='prototype'
    delete g.problem
    delete g.draft
    logState(dir,g,'prototype')
    discardDraft(dir,g,draft)
  }finally{rmSync(tmp,{recursive:true,force:true})}
}

export function integrate(dir:string,g:Game) {
  if(!g.prototype || g.run.phase!=='create' || g.current)throw new Error('仅可接入已封存的新作原型')
  bind(g,g.threadId)
  const work=join(dir,'work')
  const method=readMethod(dir,g.run.methodId)
  const tmp=mkdtempSync(join(dir,'.integration-'))
  try{
    copySource(join(dir,'prototype'),tmp)
    assertDigest(tmp,g.prototype.digest)
    installBase(tmp)
    assertDigest(join(tmp,'loopit'),method.foundationHash)
    // Only an untouched copy from an interrupted switch may stand in for a fresh one.
    const copied=lstatSync(work,{throwIfNoEntry:false})
    if(copied && (!copied.isDirectory() || digestSource(work)!==digestSource(tmp)))
      throw new Error('工作副本已有文件，拒绝覆盖')
    if(!copied)renameSync(tmp,work)
    g.run.phase='integrate'
    g.status='integrating'
    delete g.problem
    logState(dir,g,'integrating')
  }finally{rmSync(tmp,{recursive:true,force:true})}
}

// final 为假时还有返修机会，首个核心操作未证实也交给原会话修。返修后仍未证实则签收，
// 记录证据并停在本机，由人工决定是否公开。底座固定文件有改动时先放回原版再验收，
// 不单独占用返修。验收仍失败时，返修说明附上恢复过的文件。
export type Verifier=(cwd:string,signal:AbortSignal,log:Report)=>Promise<Evidence>
export async function check(dir:string,g:Game,signal:AbortSignal,log:Report,verifier?:Verifier,final=true) {
  if(!g.prototype || !g.threadId || g.run.phase!=='integrate' || g.current)throw new Error('当前没有待验收的接入版本')
  const input=join(dir,'work','loopit')
  g.status='checking'
  delete g.problem
  delete g.evidence
  logState(dir,g,'checking')
  const temp=mkdtempSync(join(tmpdir(),'Content_RSI_v4-verify-'))
  try {
    assertDigest(join(dir,'prototype'),g.prototype.digest)
    const method=readMethod(dir,g.run.methodId)
    if(method.checksHash!==checkHash())throw new SetupError('验收方法已变化，请核对原任务')
    if(method.foundationHash!==foundationDigest())throw new SetupError('1214 底座已变化，请核对原任务')
    const restored=restorePinned(input)
    const note=restored.length?'工坊已把 '+restored.join('、')+' 恢复为 1214 原版，本作改动请写在 Game.tsx、view.ts、rules.ts 等玩法文件中。':''
    if(note)log(note)
    copySource(input,temp)
    const digest=digestSource(temp)
    let evidence:Evidence
    try{
      if(verifier)evidence=await verifier(temp,signal,log)
      else {
        await verify(temp,signal,log)
        evidence=await verifyPlay(temp,signal,log)
      }
    }catch(e){
      if(note && e instanceof Error && !signal.aborted && !environmentFailure(e))e.message=note+e.message
      throw e
    }
    signal.throwIfAborted()
    assertDigest(input,digest)
    assertDigest(temp,digest)
    assertDigest(join(dir,'prototype'),g.prototype.digest)
    if(evidence.core!=='verified'){
      if(!final)throw new Error(note+evidence.problem)
      log('首个核心操作未证实，签收后不自动公开')
    }
    g.evidence={...evidence,digest}
    logState(dir,g,'evidence')
    return accept(dir,g,temp,digest)
  }catch(e){
    if(!existsSync(join(dir,'.switch','intent.json')))fail(dir,g,e,false,signal.aborted)
    throw e
  }finally{rmSync(temp,{recursive:true,force:true})}
}
