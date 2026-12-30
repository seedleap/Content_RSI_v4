import { constants, copyFileSync, cpSync, realpathSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { assertDigest, copySource, digestSource, nextGameId, validGame, version, writeJSON } from './files.ts'
import { checkHash, beginRun, logState, now, readMethod, references, accept, type Actor, type Evidence, type Game, type VideoKind } from './ledger.ts'
import { installBase, restorePinned } from './foundation.ts'
import { foundationFor, keepFoundation } from './ownFoundation.ts'
import { audit, verify, verifyShare, verifyShop } from './check.ts'
import { verifyDock } from './dockCheck.ts'
import { fillCopy } from './copy.ts'
import { failures, keepScene, sceneDir, together } from './scene.ts'
import { verifyPlay } from './touch.ts'
import { heavy } from './heavy.ts'
import { environmentFailure, isLate, safeLine, type Report } from './runtime.ts'
import { tidyQuietly } from './tidy.ts'
import { checkLaunch, installLaunch, launchInstruction, registerLaunch } from '../trial.ts'
import { discardDraft, workPath } from './workspace.ts'
import { findLinks, videoLink } from '../review/link.ts'

// 一段文案里的全部链接，同一条视频只留一次。用不了的单独列出，不带查询参数。
export function reviewLinks(text:string) {
  const links = new Set<string>(), wrong = new Map<string,string>()
  for (const raw of findLinks(text)) {
    try { links.add(checkLink(raw)) } catch (e) { wrong.set(raw.split('?')[0].slice(0,120),(e as Error).message) }
  }
  return {links:[...links],wrong}
}
// 链接或带链接的分享文案，里面只能有一条视频。
export function reviewLink(text:string) {
  const {links,wrong} = reviewLinks(text)
  if (links.length>1) throw new Error('里面有 '+links.length+' 条不同的链接，这里只接受一条，批量请用 queue add')
  if (!links.length) throw new Error([...wrong.values()][0] ?? '需要一条无凭据的公开 HTTPS 测评链接')
  return links[0]
}
function checkLink(raw:string) {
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
  return videoLink(link)??link.href
}
// Only local files take this route. URLs ending in a video extension still use the browser.
export function localVideo(value:string){
  if(/^[a-z][a-z\d+.-]*:|https?:\/\//i.test(value.trim()))return
  const ext=value.match(/\.(mov|mp4|webm|m4v|mkv|avi)$/i)?.[1]
  if(!ext)return
  if(!lstatSync(value,{throwIfNoEntry:false})?.isFile())throw new Error('找不到本地视频文件')
  return 'reference.'+ext.toLowerCase()
}
export function bind(g:Game, id?:string){
  if(!id || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id))
    throw new Error('制作会话编号无效')
  if(g.threadId && g.threadId!==id)throw new Error('会话与原制作记录不一致')
  g.threadId=id
  delete g.handoff
}

// 素材库备好的一条。有原视频的交原视频制作，抖音这类只能顺播的交按时间排好的画面。两种都有画面，判断视频类型时用。
// about 是标题、简介这些网页上的信息。
export type Reference = {id:string, url:string, video?:string, frames?:string, about:object}

// blind 在接入后盲玩一次，仅 make --blind 开启。选择和提示词都随方法记录固定，后台制作与续作照此执行。
export function create(root:string,from:string|Reference,actor:Actor,opts:{id?:string,localOnly?:boolean,stagingOnly?:boolean,card?:string,blind?:boolean,iap?:boolean,queue?:string,merged?:boolean,noTag?:boolean,videoKind?:VideoKind,prodUid?:string,playHours?:number}={}){
  const link=typeof from==='string'?from:undefined, material=typeof from==='string'?undefined:from
  const video=link===undefined?undefined:localVideo(link), url=link===undefined||video?'':reviewLink(link)
  mkdirSync(root,{recursive:true})
  const at=now(), gameId=opts.id??nextGameId(root,new Date(at))
  if(!validGame.test(gameId))throw new Error('无效的游戏编号')
  const dir=join(root,gameId)
  if(lstatSync(dir,{throwIfNoEntry:false}))throw new Error('该编号已存在，请换新编号')
  const temp=mkdtempSync(join(root,'.new-'))
  try{
    const g:Game={schemaVersion:1,gameId,title:gameId,url,localOnly:opts.localOnly,createdAt:at,updatedAt:at,status:'creating',
      run:beginRun(temp,actor,{blind:opts.blind,merged:opts.merged,kind:opts.videoKind?.kind,playHours:opts.playHours})}
    if(video){
      copyFileSync(link!,join(temp,video),constants.COPYFILE_FICLONE)
      g.video=video
    }
    // 作品自己存一份，之后不再依赖素材库和网站。
    if(material){
      const name=material.video ? 'reference'+extname(material.video).toLowerCase() : 'reference'
      cpSync(material.video??material.frames!,join(temp,name),{recursive:true,mode:constants.COPYFILE_FICLONE})
      writeJSON(join(temp,'reference.json'),material.about)
      g.material={id:material.id,url:material.url,files:[name,'reference.json']}
    }
    if(opts.localOnly===true)g.pendingLocalMake=g.run.runId
    if(opts.stagingOnly)g.stagingOnly=true
    if(opts.prodUid!==undefined)g.prodUid=opts.prodUid
    if(opts.playHours!==undefined)g.playHours=opts.playHours
    if(opts.card)registerLaunch(temp,g,opts.card)
    if(opts.iap)g.iap=true
    if(opts.merged)g.merged=true
    if(opts.videoKind)g.videoKind=opts.videoKind
    if(opts.noTag)g.noTag=true
    if(opts.queue)g.queue=opts.queue
    if(version)g.version={id:version.id,commit:version.commit}
    logState(temp,g,'started')
    renameSync(temp,dir)
    return g
  }finally{rmSync(temp,{recursive:true,force:true})}
}

// The only source of session prompts, sent verbatim. Round one sees the creative
// prompt and the review. Integration opens to the original session only over the sealed,
// intact prototype, and the foundation only with it. A merged production has one prompt
// for both, so its round one also gets what would have come with integration.
// A forged ledger or a reopened round one is refused.
export function instructions(dir:string,g:Game,handoff=false){
  const method=readMethod(dir,g.run.methodId)
  const {actor}=method
  const phase=g.run.phase
  const extra=()=>launchInstruction(dir,g)+(g.iap?iapInstruction:'')
  if(phase==='done')throw new Error('当前制作已交付')
  if(phase==='create'){
    if(g.prototype || g.current)throw new Error('原型已封存，首轮不能重开')
    if(method.create.split('{{review_url}}').length!==2)
      throw new Error('首轮提示词必须且只能包含一个测评链接占位符')
    const files=references(g)
    const prompt=files.length
      ? method.create.replace(/^.*\{\{review_url\}\}.*$/m,files[0]==='reference'
        ? 'Refer to the video frames in reference/ under the current directory. They are arranged in time order from start to finish, their file names are in milliseconds, and there is no sound. The title and description are in reference.json.'
        : 'Refer to the video '+files[0]+' in the current directory'+(files[1] ? '. The title and description are in '+files[1] : '')+'.')
      : method.create.replace('{{review_url}}',()=>g.url)
    return {phase,work:workPath(dir,g),prompt:g.merged?prompt+extra():prompt,actor}
  }
  if(!g.prototype)throw new Error('原型尚未封存，不开放后续要求')
  if(!g.threadId && !handoff && !g.handoff)throw new Error('缺少原会话，停止制作')
  assertDigest(join(dir,'prototype'),g.prototype.digest)
  const work=workPath(dir,g)
  if(!lstatSync(work,{throwIfNoEntry:false})?.isDirectory())throw new Error('工作副本缺失，停止制作')
  return {phase,work,prompt:(method.integrate??'')+extra(),actor}
}
// INTEGRATION.md is in Chinese, so its section title is quoted as written there.
const iapInstruction='\n\nIn-app purchases are enabled for this game. Integrate the shop according to the section “内购（按需）” (in-app purchases, as needed) of loopit/INTEGRATION.md, and put at least one permanent item on sale; what to sell is up to you, based on the gameplay. Free players must also be able to play the complete core loop. When you sell resources that get spent, the spend button must still be tappable when the balance is not enough, and tapping it opens the payment directly. Use `pnpm -s qa shop` to get insufficient coins, cancellation, purchase, taking effect, and re-entry all working; sign-off will run it once more.'
// 商品会随正式发布真实上架，只有建档时开启内购的作品才能带。
function checkIap(g:Game,work:string){
  const file=join(work,'public/commerce.json'), sells=existsSync(file)
  if(g.iap && !sells)throw new Error('本作要求内购，但没有 public/commerce.json。请按 INTEGRATION.md 的“内购（按需）”接入')
  // 商品表的其余规则由 pnpm build 核对。
  if(g.iap && !/"enabled"\s*:\s*true/.test(readFileSync(file,'utf8')))throw new Error('本作要求内购，但 public/commerce.json 没有已上架的商品，备好图片后把 enabled 改为 true')
  if(!g.iap && sells)throw new Error('本作没有要求内购，请移除 public/commerce.json 和商店，backend/src/extend.ts 恢复底座默认版')
}
// A stop requested by the user is not a verdict. Keep it apart so resume can rerun the step.
export function fail(dir:string,g:Game,e:unknown,blocked=false,stopped=false){
  g.status=stopped?'interrupted':blocked?'blocked':'failed'
  const problem=safeLine(e instanceof Error?e.message:String(e))
  g.problem=!stopped&&!blocked&&environmentFailure(e)?safeLine('本机验收环境异常，未占用返修，修复后运行 check 复验：'+problem):problem
  logState(dir,g,g.status)
}
// Round one is free to build and play its game however it likes. The seal only
// keeps what it left: at least one source file and no loopit/, the folder the
// foundation is installed into. Starting the game is round two's job.
// A merged round one started from the foundation, so there loopit/ is the game itself.
function checkPrototype(folder:string,merged?:boolean){
  if(!readdirSync(folder).length)throw new Error('首轮工作区没有可封存的源文件')
  const loopit=lstatSync(join(folder,'loopit'),{throwIfNoEntry:false})
  if(merged && !loopit?.isDirectory())throw new Error('首轮工作区缺少 loopit/，没有可验收的游戏')
  if(!merged && loopit)throw new Error('原型包含预留的 loopit/，请移开该目录')
}

export function savePrototype(dir:string,g:Game,handoff=false) {
  if(g.prototype || g.run.phase!=='create')throw new Error('每款游戏的原型只保留一次')
  if(g.threadId || (!handoff && !g.handoff))bind(g,g.threadId)
  const tmp=mkdtempSync(join(dir,'.prototype-'))
  try{
    const draft=workPath(dir,g)
    // The input copy in the draft is not a prototype asset. The private original is outside the source tree.
    for(const name of references(g))rmSync(join(draft,name),{recursive:true,force:true})
    copySource(draft,tmp)
    checkPrototype(tmp,g.merged)
    const digest=digestSource(tmp)
    // A process the session left running may still be writing. Seal a settled draft only.
    assertDigest(draft,digest)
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

function copyPrototype(dir:string,g:Game,prepare:(folder:string)=>void){
  const work=join(dir,'work')
  const tmp=mkdtempSync(join(dir,'.integration-'))
  try{
    copySource(join(dir,'prototype'),tmp)
    assertDigest(tmp,g.prototype!.digest)
    prepare(tmp)
    // Only an untouched copy from an interrupted switch may stand in for a fresh one.
    const copied=lstatSync(work,{throwIfNoEntry:false})
    if(copied && (!copied.isDirectory() || digestSource(work)!==digestSource(tmp)))
      throw new Error('工作副本已有文件，拒绝覆盖')
    if(!copied)renameSync(tmp,work)
  }finally{rmSync(tmp,{recursive:true,force:true})}
}

// The untouched foundation plus this game's experiment files, as every session receives it.
// The first installation keeps the game its own copy, and every later step uses that copy.
export function addFoundation(dir:string,g:Game,folder:string){
  installBase(folder,keepFoundation(dir,g))
  assertDigest(join(folder,'loopit'),g.foundation!)
  installLaunch(dir,g,join(folder,'loopit'))
}
// 一步到位的草稿一建好就有底座。和重新装的一份相同，才说明还没有会话动过它。
export function untouchedFoundation(dir:string,g:Game,work:string){
  const temp=mkdtempSync(join(tmpdir(),'Content_RSI_v4-base-'))
  try{
    // 查状态时也会走到这里，只读，不自存。
    installBase(temp,foundationFor(dir,g))
    installLaunch(dir,g,join(temp,'loopit'))
    return digestSource(join(temp,'loopit'))===digestSource(join(work,'loopit'))
  }finally{rmSync(temp,{recursive:true,force:true})}
}

export function integrate(dir:string,g:Game,handoff=false) {
  if(!g.prototype || g.run.phase!=='create' || g.current)throw new Error('仅可接入已封存的新作原型')
  if(g.threadId || (!handoff && !g.handoff))bind(g,g.threadId)
  keepFoundation(dir,g)
  copyPrototype(dir,g,folder=>{
    if(!g.merged)addFoundation(dir,g,folder)
  })
  g.run.phase='integrate'
  g.status='integrating'
  delete g.problem
  logState(dir,g,'integrating')
}

// final 为假时本作还没返修过，首个核心操作未证实也交给原会话修。返修后仍未证实则签收，
// 记录证据并停在本机，由人工决定是否公开。底座固定文件有改动时先放回原版再验收，
// 不单独占用返修。验收仍失败时，返修说明附上恢复过的文件。
export type Verifier=(cwd:string,signal:AbortSignal,log:Report)=>Promise<Evidence>
export async function check(dir:string,g:Game,signal:AbortSignal,log:Report,verifier?:Verifier,final=true,handoff=false) {
  if(!g.prototype || (!g.threadId && !handoff && !g.handoff) || g.run.phase!=='integrate' || g.current)throw new Error('当前没有待验收的接入版本')
  const input=join(dir,'work','loopit')
  g.status='checking'
  delete g.problem
  delete g.evidence
  logState(dir,g,'checking')
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-verify-')))
  // 副本删掉之前留下当次的日志和截图，报错里的路径改指这一份。停止和本机环境问题不算作品没过。
  const scene=(e:unknown,retried=false)=>{
    if(!signal.aborted && !environmentFailure(e))
      keepScene(e,{temp,source:input,into:sceneDir(dir,g),work:input,gameId:g.gameId,retried},log)
  }
  try {
    assertDigest(join(dir,'prototype'),g.prototype.digest)
    const method=readMethod(dir,g.run.methodId)
    const own=keepFoundation(dir,g)
    if(method.checksHash!==checkHash())log('本作按旧验收方法建档，改按当前验收核对')
    const restored=restorePinned(input,own)
    const note=restored.length?'工坊已把 '+restored.join('、')+' 恢复为 1214 原版，本作改动请写在 Game.tsx、view.ts、rules.ts 等玩法文件中。':''
    if(note)log(note)
    await fillCopy(input,signal,log)
    copySource(input,temp)
    const digest=digestSource(temp)
    let evidence:Evidence
    try{
      checkIap(g,temp)
      const examine=()=>heavy(dirname(dir),signal,log,async():Promise<Evidence>=>{
        if(verifier)return verifier(temp,signal,log)
        // 几项没过时一起报，原会话一次修完。首个核心操作的问题只报一次。
        const failed:Error[]=[]
        const collect=(e:unknown)=>{
          if(signal.aborted || !(e instanceof Error) || environmentFailure(e))throw e
          failed.push(e)
        }
        // 类型检查只看 backend/，不用等依赖和构建。没过也接着查后面的。
        // 交付文件已经不合格时，本机没条件跑类型检查也照样派返修。
        let incomplete=false
        try{audit(temp,own)}catch(e){collect(e);incomplete=true}
        const dock=await verifyDock(temp,signal,log).catch(e=>{
          if(!incomplete || signal.aborted || !environmentFailure(e))collect(e)
        })
        if(incomplete)throw together(failed)
        const play=async()=>{
          await verify(temp,signal,log,own)
          return verifyPlay(temp,signal,log)
        }
        const played=await play().catch(collect)
        if(!played)throw together(failed)
        const core=played.core==='verified'
        if(g.iap)await verifyShop(temp,signal,log).catch(collect)
        await verifyShare(temp,signal,log,{core}).catch(collect)
        if(failed.length)throw together(failed,core?undefined:played.problem)
        return {...played,share:'verified',...(dock?{dock:'verified'}:{})}
      })
      evidence=await examine().catch(e=>{
        if(signal.aborted || !isLate(e))throw e
        // 换一份干净的副本，从安装依赖开始重来。仍超时才算作品的问题。
        log('验收超时，可能是本机太慢，原样重试一次：'+safeLine(String((e as Error).message)))
        scene(e,true)
        logState(dir,g,'check-retry')
        rmSync(temp,{recursive:true,force:true})
        copySource(input,temp)
        assertDigest(temp,digest)
        return examine()
      })
    }catch(e){
      if(note && e instanceof Error && !signal.aborted && !environmentFailure(e))failures(e,(e as {problems?:string[]}).problems ?? [e.message]).message=note+e.message
      throw e
    }
    signal.throwIfAborted()
    checkLaunch(dir,g,temp)
    assertDigest(input,digest)
    assertDigest(temp,digest)
    assertDigest(join(dir,'prototype'),g.prototype.digest)
    if(evidence.core!=='verified'){
      if(!final)throw failures(new Error(note+evidence.problem),[evidence.problem])
      log('首个核心操作未证实，签收后不自动公开')
    }
    g.evidence={...evidence,digest}
    logState(dir,g,'evidence')
    const signed=accept(dir,g,temp,digest)
    tidyQuietly([join(dir,'work')],log)
    return signed
  }catch(e){
    if(!existsSync(join(dir,'.switch','intent.json'))){
      scene(e)
      fail(dir,g,e,false,signal.aborted)
    }
    throw e
  }finally{rmSync(temp,{recursive:true,force:true})}
}
