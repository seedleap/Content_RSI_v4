import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { CommandFailure, releaseResult } from './diagnostics.ts'
import type { ReleaseTags } from './revs.ts'

export type Target = 'staging' | 'prod'
export const releasePolicy = {visibility:'public',allowRemix:true} as const
export type Json = Record<string, any>
export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}
export function parse(text: string): Json {
  try {
    // Node 22 的 source 保留 JSON 数字原文，不能先转成双精度再转回字符串。
    return JSON.parse(text, (_k, value, ctx?: {source:string}) => {
      if (typeof value !== 'number') return value
      if (ctx?.source) return ctx.source
      check(Number.isSafeInteger(value), '编号超出安全范围')
      return String(value)
    })
  } catch { throw new Error('JSON 无效或编号精度不足') }
}
export function id(value: unknown, label: string): string {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value), label + ' 无效或缺失')
  return value
}
export function regular(file:string, label:string, max = Infinity) {
  const st=lstatSync(file, {throwIfNoEntry:false})
  check(st?.isFile() && st.size > 0 && st.size <= max, label + ' 缺失、为空、超限或不是普通文件')
}
export function project(source:string) {
  const path = join(source,'.loopit/local/project.json')
  regular(path,'本地项目绑定', 65536)
  const data=parse(readFileSync(path,'utf8'))
  return {
    projectId:id(data.project_id,'项目编号'),
    taskId:data.base_task_id == null ? undefined : id(data.base_task_id,'提交任务编号')
  }
}
export function verifyReleaseLink(source:string,state:{projectId?:string,taskId?:string,deliveryTaskId?:string,baseTaskId?:string|null}){
  const link=project(source)
  check(link.projectId===state.projectId && !!state.taskId && state.taskId===state.deliveryTaskId &&
    state.taskId===link.taskId && state.taskId!==state.baseTaskId,'交付任务与提交不符')
}

// A fresh delivery may already be visible. Never infer that from the workspace link.
export function publicBeforeRelease(raw:string,base:{projectId?:string,taskId?:string},next:{projectId?:string,taskId?:string}){
  const doc=parse(raw)
  const results=Array.isArray(doc)?doc:doc?.results??doc?.games
  check(Array.isArray(results) && results.length===1,'需要且仅接受一份发布回执')
  const row=results[0], pub=row?.publication
  const task=pub?.task_id??pub?.taskId??row?.task_id??row?.taskId
  check(base.projectId && base.projectId===next.projectId && task && next.taskId!==base.taskId,'发布项目不符')
  if(task===base.taskId){
    check(verifyReceipt(raw,base).status==='live','原项目已有待审版本，停止改版')
    return 'baseline'
  }
  const current=verifyReceipt(raw,next,releasePolicy.allowRemix)
  // 跳过送审前，必须从平台确认本次任务的两项公开设置。
  check(pub.visibility===releasePolicy.visibility,'平台回执不是公开发布')
  check((pub.allow_remix??pub.allowRemix)===releasePolicy.allowRemix,'平台回执未确认允许 Remix')
  return current.status
}
// Creator writes the public binding before uploading. Never archive the private Dock receipt.
export function dockBound(source:string, projectId:string, functionUrl:string) {
  try {
    const file=join(source,'dist/dock-binding.json')
    regular(file,'Dock',65536)
    const binding=parse(readFileSync(file,'utf8'))
    return binding.schemaVersion==='1' && binding.projectId===projectId && !binding.disabled &&
      binding.formal?.functionUrl===functionUrl
  } catch { return false }
}
export function inspectSource(source:string, options?:{singleProd?:boolean}) {
  check(!existsSync(join(source,'.loopit/local')), '隔离工作区不应带有原项目绑定')
  const required = options?.singleProd
    ? ['package.json','pnpm-lock.yaml']
    : ['package.json','pnpm-lock.yaml','server/package.json','server/pnpm-lock.yaml','public/colyseus.json']
  for (const path of required) {
    regular(join(source,path),path)
  }
  const file = join(source,'README.md')
  regular(file,'根目录 README.md（上限 64 KiB）',65536)
  const readme = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file))
  check(!/^(?:ok(?:ay)?|done|完成|好[的]?|继续[吧]?|continue|yes|no)?$/i.test(readme.replace(/[\s#。.!！?？]/g,'')), 'README.md 需说明玩法和操作')
}

// 仅传入必要环境。Loopit 自行读取显式账号，构建过程不传递 Loopit 授权。
const exec=promisify(execFile)
// A fresh release HOME has no pnpm store. Share only an existing user-owned cache,
// never the profile, credentials, npm configuration, or writable hard links to packages.
export function installEnv(home=homedir(),platform:string=process.platform):Record<string,string> {
  const options:Record<string,string>={npm_config_fetch_retries:'1',npm_config_fetch_timeout:'45000',
    npm_config_fetch_retry_mintimeout:'2000'}
  if(platform!=='darwin'||!isAbsolute(home)||!process.getuid)return options
  const store=join(home,'Library/pnpm/store')
  try{
    for(const dir of [store,join(store,'v10')]){
      const st=lstatSync(dir)
      if(!st.isDirectory()||realpathSync(dir)!==dir||st.uid!==process.getuid()||(st.mode&0o022))return options
    }
    return {...options,npm_config_store_dir:store,npm_config_package_import_method:'copy',npm_config_verify_store_integrity:'true'}
  }catch{return options}
}
// Creator checks the Dock backend with deno under a new HOME each time, so the SDK is downloaded
// again within its 60 second limit. Put a deno with a lasting cache first on the PATH of that one
// step. Its arguments, permissions and results stay as they are. Without deno nothing changes.
export function dockPath(temp:string,path=process.env.PATH,home=homedir(),platform:string=process.platform) {
  const plain={path,used:()=>true}
  if(platform==='win32'||!isAbsolute(home)||!process.getuid)return plain
  try{
    const deno=(path??'').split(delimiter).filter(isAbsolute).map(dir=>join(dir,'deno')).find(file=>{
      try{accessSync(file,constants.X_OK);return statSync(file).isFile()}catch{return false}
    })
    if(!deno)return plain
    const cache=join(realpathSync(home),platform==='darwin'?'Library/Caches':'.cache','Content_RSI_v4/deno')
    mkdirSync(cache,{recursive:true,mode:0o700})
    const st=lstatSync(cache)
    if(realpathSync(cache)!==cache||st.uid!==process.getuid()||(st.mode&0o022))return plain
    const dir=join(temp,'deno-bin'),mark=join(dir,'used')
    mkdirSync(dir,{recursive:true,mode:0o700})
    const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'"
    writeFileSync(join(dir,'deno'),'#!/bin/sh\n: > '+quote(mark)+'\nDENO_DIR='+quote(cache)+' exec '+quote(deno)+' "$@"\n',{mode:0o700})
    return {path:dir+delimiter+path,used:()=>existsSync(mark)}
  }catch{return plain}
}
// Creator reinstalls and rebuilds the game inside these steps. Without the shared store it sees another HOME,
// drops node_modules and downloads every package again, which can outlast its own 300 second wait.
const rebuilds=['deploy-colyseus','publish']
export function commands(home:string, temp:string, signal?:AbortSignal, binary=process.env.CONTENT_RSI_V4_LOOPIT_BIN,
  tags?:ReleaseTags, options?:{optionalServer?:boolean;report?:(message:string)=>void}) {
  if(binary!==undefined) check(isAbsolute(binary),'CONTENT_RSI_V4_LOOPIT_BIN 必须是可执行文件的绝对路径')
  const env={...tags,PATH:process.env.PATH, LANG:process.env.LANG, HOME:temp, CI:'true', TMPDIR:process.env.TMPDIR}
  async function run(cwd:string, tool:'pnpm'|'loopit', args:string[], extra?:Record<string,string>) {
    let releaseProject:string|undefined
    if(tool==='loopit'&&args[0]==='release'){
      try{releaseProject=project(cwd).projectId}catch{} // Optional, never confer authority.
    }
    const dock=tool==='loopit' && args[0]==='deploy-dock' ? dockPath(temp) : undefined
    const start=performance.now()
    const deadline=AbortSignal.timeout(args[0].startsWith('deploy-')?1_500_000:1_200_000)
    const stop=signal?AbortSignal.any([signal,deadline]):deadline
    let result
    try {
      stop.throwIfAborted()
      result=await exec(tool==='loopit' && binary ? binary : tool,args,{
        cwd, signal:stop, env:tool==='loopit' ? {...env,...(rebuilds.includes(args[0]) ? installEnv() : {}),...(dock ? {PATH:dock.path} : {}),LOOPIT_HOME:home,LOOPIT_NO_BROWSER:'1'}
          : args[0]==='install' ? {...env,...installEnv()} : {...env,...extra},
        encoding:'utf8', maxBuffer:8*1024*1024, killSignal:'SIGKILL'
      })
    } catch (e) {
      const stopped=!stop.aborted ? undefined : deadline.aborted&&stop.reason===deadline.reason ? 'timeout' : 'interrupted'
      throw new CommandFailure(tool,args[0],performance.now()-start,e,stopped,releaseProject)
    }
    if(dock && !dock.used())options?.report?.('Dock 类型检查没有用上固定缓存，请核对 Creator 启动脚本的 PATH')
    // 部分版本的工具将错误放在 JSON 中，进程仍正常退出。
    if(tool==='loopit' && args[0]==='release' && releaseResult(result.stdout,releaseProject))
      throw new CommandFailure(tool,'release',performance.now()-start,{code:0,stdout:result.stdout},'command',releaseProject)
    if(tool==='loopit' && (args[0]==='publish'||args[0].startsWith('deploy-'))){
      let response
      try { response=parse(result.stdout) } catch { response=null }
      if(!response||typeof response!=='object'||Array.isArray(response))
        throw new CommandFailure(tool,args[0],performance.now()-start,{code:0,...result},'invalidResponse')
      if(response.error||response.isError||response.status==='failed')
        throw new CommandFailure(tool,args[0],performance.now()-start,{code:0,...result})
    }
    return result.stdout
  }
  return {
    // tested 表示同一成品已跑通构建前的检查和测试，pnpm 只跳过 prebuild，构建和入口检查照跑。
    async build(cwd:string, tested=false) {
      const folders=options?.optionalServer && !existsSync(join(cwd,'server/package.json'))
        ? [cwd] : [cwd,join(cwd,'server')]
      for(const folder of folders) {
        await run(folder,'pnpm',['install','--prefer-offline','--frozen-lockfile','--prod=false'])
      }
      await run(cwd,'pnpm',['run','build'],tested ? {npm_config_enable_pre_post_scripts:'false'} : undefined)
      regular(join(cwd,'dist/index.html'),'构建输出 dist/index.html')
    },
    call:(cwd:string, name:string,...args:string[]) => run(cwd,'loopit',[name,'--workspace',cwd,...args])
  }
}

export function checkBundle(source:string,tags:string[]){
  const dist=join(source,'dist')
  const wanted=new Set(tags)
  for(const file of readdirSync(dist,{recursive:true,encoding:'utf8'})){
    if(!/\.m?js$/.test(file))continue
    const path=join(dist,file)
    if(!lstatSync(path).isFile())continue
    const bytes=readFileSync(path)
    for(const tag of wanted)if(bytes.includes(tag))wanted.delete(tag)
    if(!wanted.size)return
  }
  throw new Error('构建产物缺发布标记或实验批次，检查环境注入和实际引用')
}

export type BuildSource = 'publication' | 'upload' | 'taskId'
export function verifyReceipt(raw:string, expected:{projectId?:string, taskId?:string, build?:string, buildSource?:BuildSource}, expectedRemix?:boolean) {
  const json=parse(raw)
  const results = Array.isArray(json) ? json : json?.results ?? json?.games
  check(Array.isArray(results) && results.length===1,'需要且仅接受一份发布回执')
  const r=results[0], pub=r?.publication
  check(pub && !r.error && (r.status==='live'||r.status==='in_review') && pub.state===r.status,'尚未证实公开发布或送审')
  check(pub.visibility==null||pub.visibility===releasePolicy.visibility,'平台回执不是公开发布')
  // 常规回执可能省略权限。若有返回，两个字段都不得与本次送审设置冲突。
  if(expectedRemix!==undefined)
    check([pub.allow_remix,pub.allowRemix].every(v=>v==null||v===expectedRemix),'平台回执的 Remix 权限与送审设置不符')
  check((r.projectId ?? r.project_id ?? pub.project_id ?? pub.projectId)===expected.projectId,'发布项目不符')
  for (const actual of [r.projectId,r.project_id,pub.project_id,pub.projectId]) {
    if(actual!=null) check(actual===expected.projectId,'发布项目不符')
  }
  const task=pub.task_id ?? pub.taskId ?? r.taskId ?? r.task_id
  const reported=pub.build_id ?? pub.buildId ?? r.build_id ?? r.buildId
  const known=expected.buildSource==='taskId' ? undefined : expected.build
  check(expected.taskId && (task!=null ? task===expected.taskId : reported===(known??expected.taskId)), '回执未对应本次提交')
  check([pub.task_id,pub.taskId,r.task_id,r.taskId].every(v=>v==null||v===expected.taskId),'回执未对应本次提交')
  check([pub.build_id,pub.buildId,r.build_id,r.buildId].every(v=>v==null||v===reported) &&
    (reported==null || !known || reported===known),'发布构建号不符')
  const build=id(reported ?? known ?? task,'发布构建号')
  const buildSource:BuildSource = reported!=null?'publication':known ? (expected.buildSource??'upload'):'taskId'
  const published=pub.published_at ?? pub.publishedAt ?? r.liveAt
  const liveAt=typeof published==='string' && Number.isFinite(Date.parse(published)) ? published : undefined
  return {status:r.status as 'live'|'in_review',build,buildSource,liveAt:r.status==='live'?liveAt:undefined}
}
