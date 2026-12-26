// 独立接入作者。只用本机 Codex 的持久会话，续作必须明确指定本作已绑定的编号。
import { ensureBroker, reviewSocket } from '../review/client.ts'
import { reviewProfile } from '../review/cdp.ts'
import { integrationBrowser } from './integrationBrowser.ts'
import type { Request } from './opus.ts'
import { cleanEnv, run, safeLine } from './runtime.ts'

export function integrationArgs({actor,thread,review}:Request,browser?:string){
  // 允许安装依赖、起本机房间和浏览器。观看工具还需追加本作的观看记录。
  return ['--no-daemon','-c','approval_policy="never"','-c','allow_login_shell=false',
    '-c','project_root_markers=[]','-c','project_doc_max_bytes=0','-c','skills.include_instructions=false',
    '-c','mcp_servers={}','-c','sandbox_workspace_write.network_access=true',
    ...(browser?['-c','shell_environment_policy.set.SELENIUM_REMOTE_URL='+JSON.stringify(browser)]:[]),
    ...(review?['-c','sandbox_workspace_write.writable_roots='+JSON.stringify([review.record])]:[]),
    ...['apps','plugins','hooks','image_generation','memories','shell_snapshot'].flatMap(name=>['--disable',name]),
    'exec','--ignore-user-config','--ignore-rules',...(thread?[]:['--no-subagents']),'--web-search','disabled',
    '--sandbox','workspace-write','--skip-git-repo-check','--json','--model',actor.model,'--effort',actor.effort,
    ...(thread?['resume',thread]:[]),'-']
}

export async function runIntegration(req:Request,input:string,timeout:number){
  let id='',result='',completed=false
  let tokens:{input_tokens:number,output_tokens:number}|undefined
  const env={...cleanEnv(),...(process.env.CODEX_HOME?{CODEX_HOME:process.env.CODEX_HOME}:{})}
  const browser=process.platform==='darwin'?await integrationBrowser():undefined
  // 回看仍经原观看命令。保持代理连接，避免长回合中代理空闲退出后只能在沙箱内重启 Chrome。
  const profile=browser && req.review ? reviewProfile() : undefined
  const broker=profile && await ensureBroker(reviewSocket(profile),profile,req.signal).catch(()=>undefined)
  try{
    await run('codex',integrationArgs(req,browser?.url),req.cwd,req.signal,line=>{
      let event
      try{event=JSON.parse(line)}catch{return}
      if(event.type==='thread.started'){
        const actual=event.thread_id
        if(!actual || (req.thread && req.thread!==actual) || (id && id!==actual))
          throw new Error('Codex 接入会话与原记录不一致')
        id=actual
        req.onThread(id)
      }else if(event.type==='item.completed' && event.item?.type==='agent_message'){
        result=String(event.item.text??'')
      }else if(event.type==='turn.completed'){
        completed=true
        tokens=event.usage
      }else if(event.type==='turn.failed'){
        throw new Error(event.error?.message||'回合失败')
      }
    },{input,env,timeout,error:()=>{}})
  }catch(e){
    req.signal.throwIfAborted()
    throw new Error('Codex 接入回合未完成 '+safeLine((e as Error).message))
  }finally{
    if(broker)broker.close()
    await browser?.close()
  }
  if(!id || !completed || !result.trim())throw new Error('未收到 Codex 接入会话的完整交付')
  req.log(safeLine(result))
  return {id,result,tokens}
}
