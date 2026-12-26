import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertPinned, base } from './foundation.ts'
import { installedRoomCheck, verifyRoom } from './roomCheck.ts'
import { SetupError,cleanEnv,isLate,late,run,safeLine,type Report } from './runtime.ts'
import { readListing } from '../release/listing.ts'
import { inspectSource } from '../release/loopit.ts'

function ensure(ok:unknown,msg:string):asserts ok {
  if (!ok) throw new Error(msg)
}
// 只拦会让构建、部署或发布失效的问题。玩法、文案、操作方式和测试写法都不在这里检查。
// 发布素材在封存前检查，缺失时还能返修。
export function audit(cwd:string,signed?:string){
  assertPinned(cwd,signed)
  inspectSource(cwd)
  readListing(cwd)
  const build=JSON.parse(readFileSync(join(cwd,'package.json'),'utf8')).scripts
  ensure(build?.build?.includes('check-workshop.mjs')&&build?.prebuild?.includes('pnpm test'),'请保留底座构建与测试入口')
}

export function openGame(cwd:string,signal:AbortSignal,log:Report) {
  const local=new AbortController()
  const both=AbortSignal.any([signal,local.signal])
  let ok!:(url:string)=>void,fail!:(err:Error)=>void
  const ready=new Promise<string>((resolve,reject)=>{ok=resolve;fail=reject})
  const timeout=setTimeout(()=>{fail(late(new Error('预览服务启动超时')));local.abort()},45000)
  const exit=run(process.execPath,['server/dev.mjs'],cwd,both,line=>{
    if(!line.startsWith('{'))return
    let url=''
    try{url=String(JSON.parse(line).url)}catch{return}
    if(/^http:\/\/(127\.0\.0\.1|localhost):\d+\/$/.test(url)){clearTimeout(timeout);ok(url)}
  },{
    error:s=>{if(/error/i.test(s))log(safeLine(s))},timeout:60*60*1000}).then(()=>{
    fail(new Error('预览服务已退出'))
  },e=>{fail(e)}).finally(()=>clearTimeout(timeout))
  return {ready,close:async()=>{local.abort();await exit},exit}
}
// 包管理器拉取失败属于本机网络，锁文件或代码问题仍交给作品返修。
const offline=/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_\d+|ERR_PNPM_NO_OFFLINE_TARBALL)\b/
export async function verify(cwd:string,signal:AbortSignal,log:Report,signed?:string){
  audit(cwd,signed)
  installedRoomCheck()
  const build=async(args:string[])=>{
    // 报错只带最后几行，完整输出在没过时写进日志，随现场一起留下。
    const last:string[]=[],all:string[]=[]
    try{
      await run('pnpm',args,cwd,signal,s=>{
        if(!s.trim())return
        last.push(safeLine(s));if(last.length>12)last.shift()
        all.push(safeLine(s));if(all.length>2000)all.shift()
        if(/^(ok \d|not ok|Workshop entry checked|# pass|# fail|.*error TS\d+)/.test(s))log(safeLine(s))
      },{env:{...cleanEnv(),CI:'true'},timeout:600000})
    }catch(e){
      if(signal.aborted || (e as NodeJS.ErrnoException).code)throw e
      const text=last.join('\n')||String(e)
      mkdirSync(join(cwd,'.screenshots/qa'),{recursive:true})
      writeFileSync(join(cwd,'.screenshots/qa/pnpm-'+args[0]+'.log'),all.join('\n')+'\n')
      if(isLate(e))throw late(new Error('pnpm '+args[0]+' 超过 10 分钟未完成：'+text))
      throw args[0]==='install'&&offline.test(text)?new SetupError('依赖下载失败，请检查本机网络：'+text):new Error(text)
    }
  }
  log('安装锁定依赖')
  await build(['install','--prefer-offline','--frozen-lockfile'])
  log('运行类型检查、房间测试、前后端构建')
  await build(['build'])
  for(const f of ['dist/index.html','dist/.vite/loopit-modules.json','dist/loopit-project-metadata.json'])ensure(existsSync(join(cwd,f)),'未找到 '+f)
  await verifyRoom(cwd,signal,log)
}
// 内购要实际点过才签收，含余额不够时能否直接买。整个套件被跳过也不算通过。
// 和 share 一样用工坊自己的套件核对副本。作品自存底座里的旧套件有误判时，在制作品也能用上修好的这份。
export async function verifyShop(cwd:string,signal:AbortSignal,log:Report){
  log('在本机模拟平台核对内购')
  let line=''
  try{
    await run(process.execPath,[join(base,'qa/run.mjs'),'shop'],cwd,signal,s=>{if(s.startsWith('shop '))line=safeLine(s)},
      {env:{...cleanEnv(),CI:'true',LP_QA_ROOT:cwd,LP_QA_BROWSER:process.env.CONTENT_RSI_V4_BROWSER||'chrome'},timeout:400000})
  }catch(e){if(signal.aborted || !line)throw e}
  ensure(line.startsWith('shop 通过'),'内购自测未通过，修好后用 pnpm -s qa shop 复查。'+line)
  log(line)
}
// 没登录的外部玩家从分享页打开作品：两个独立浏览器先后进来，第二位走房间链接，同房、互见、互动。
// 公开前必须通过，签收时就测，没过还能返修。用工坊自己的套件核对副本，旧底座装的作品也一样测。
// hook 要求作品写了 together，互动才算真的核对过。core 为假时不重复核对原先就未证实的首个核心操作。
export async function verifyShare(cwd:string,signal:AbortSignal,log:Report,{hook=true,core=true}={}){
  log('两位未登录玩家从分享页试玩')
  let line=''
  try{
    await run(process.execPath,[join(base,'qa/run.mjs'),'share'],cwd,signal,s=>{if(s.startsWith('share '))line=safeLine(s)},
      {env:{...cleanEnv(),CI:'true',LP_QA_ROOT:cwd,LP_QA_CORE:core?'1':'0',LP_QA_BROWSER:process.env.CONTENT_RSI_V4_BROWSER||'chrome'},timeout:400000})
  }catch(e){if(signal.aborted || !line)throw e}
  shareVerdict(line,hook)
  log(line)
}
// 只认明确的通过。被跳过不算，到点没等到的可能是本机太慢，标出来好让调用方重试。
export function shareVerdict(line:string,hook=true){
  if(!line.startsWith('share 通过')){
    const failed=new Error('未登录分享页自测未通过，不能公开，修好后用 pnpm -s qa share 复查。'+line)
    throw /\d+ 秒内/.test(line)?late(failed):failed
  }
  ensure(!hook || !line.includes('没有核对同房互动'),'未登录分享页自测没有核对两人互动，不能公开。请在 qa/game.mjs 写 together：a 做了什么，b 应当看到什么')
}
