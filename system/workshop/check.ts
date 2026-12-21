import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { assertPinned } from './foundation.ts'
import { installedRoomCheck, verifyRoom } from './roomCheck.ts'
import { SetupError,cleanEnv,run,safeLine,type Report } from './runtime.ts'
import { readListing } from '../release/listing.ts'
import { inspectSource } from '../release/loopit.ts'

function ensure(ok:unknown,msg:string):asserts ok {
  if (!ok) throw new Error(msg)
}
// 只拦会让构建、部署或发布失效的问题。玩法、文案、操作方式和测试写法都不在这里检查。
// 发布素材在封存前检查，缺失时还能返修。
export function audit(cwd:string,current?:string){
  assertPinned(cwd,current)
  inspectSource(cwd)
  readListing(cwd)
  const build=JSON.parse(readFileSync(join(cwd,'package.json'),'utf8')).scripts
  ensure(build?.build?.includes('check-workshop.mjs')&&build?.prebuild?.includes('pnpm test'),'请保留底座构建与测试入口')
}

export function openGame(cwd:string,signal:AbortSignal,log:Report,probe=false) {
  let controller:ChildProcess|undefined
  const link = (action:'drop'|'online') => new Promise<void>((resolve,reject)=>{
    const child=controller
    if(!child?.connected) return reject(new Error('本地网络验收通道未就绪'))
    const done=(error?:Error)=>{
      clearTimeout(timer)
      child.off('message',ack)
      if(error)reject(error)
      else resolve()
    }
    const ack=(message:unknown)=>{
      if((message as {link?:string})?.link===action)done()
    }
    const timer=setTimeout(()=>done(new Error('本地网络切换超时，请保留 1214 的 server/dev.mjs')),4000)
    child.on('message',ack)
    child.send(action,error=>{if(error)done(error)})
  })
  const local=new AbortController()
  const both=AbortSignal.any([signal,local.signal])
  let ok!:(url:string)=>void,fail!:(err:Error)=>void
  const ready=new Promise<string>((resolve,reject)=>{ok=resolve;fail=reject})
  const timeout=setTimeout(()=>{fail(new Error('预览服务启动超时'));local.abort()},45000)
  const exit=run(process.execPath,['server/dev.mjs'],cwd,both,line=>{
    if(!line.startsWith('{'))return
    let url=''
    try{url=String(JSON.parse(line).url)}catch{return}
    if(/^http:\/\/(127\.0\.0\.1|localhost):\d+\/$/.test(url)){clearTimeout(timeout);ok(url)}
  },{
    // The shared 1214 dev server uses this key for its local IPC control channel.
    ...(probe?{env:{...cleanEnv(),CONTENT_RSI_V3_PROBE:'1'},onIpc:(child:ChildProcess)=>{controller=child}}:{}),
    error:s=>{if(/error/i.test(s))log(safeLine(s))},timeout:60*60*1000}).then(()=>{
    fail(new Error('预览服务已退出'))
  },e=>{fail(e)}).finally(()=>clearTimeout(timeout))
  return {ready,link,close:async()=>{local.abort();await exit},exit}
}
// 包管理器拉取失败属于本机网络，锁文件或代码问题仍交给作品返修。
const offline=/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_\d+|ERR_PNPM_NO_OFFLINE_TARBALL)\b/
export async function verify(cwd:string,signal:AbortSignal,log:Report,current?:string){
  audit(cwd,current)
  installedRoomCheck()
  const build=async(args:string[])=>{
    const last:string[]=[]
    try{
      await run('pnpm',args,cwd,signal,s=>{
        if(!s.trim())return
        last.push(safeLine(s));if(last.length>12)last.shift()
        if(/^(ok \d|not ok|Workshop entry checked|# pass|# fail|.*error TS\d+)/.test(s))log(safeLine(s))
      },{env:{...cleanEnv(),CI:'true'},timeout:600000})
    }catch(e){
      if(signal.aborted || (e as NodeJS.ErrnoException).code)throw e
      const text=last.join('\n')||String(e)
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
