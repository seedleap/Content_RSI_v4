import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { check, parse, type Json } from '../../system/release/loopit.ts'
import { cleanEnv, run as runProcess, safeLine } from '../../system/workshop/runtime.ts'

export type Call = (tool:string, args:Json) => Promise<Json>

// Creator runs check-room *before* its own build installs dependencies.
// Each new or resumed delivery uses a clean copy without node_modules.
export function withRoomDependencies(call:Call, install=runProcess):Call {
  return async (name,args)=>{
    if(name==='deploy_colyseus'){
      const server=join(args.workspace,'server')
      const timeout=300_000
      await install('pnpm',['install','--frozen-lockfile','--prefer-offline'],server,
        AbortSignal.timeout(timeout),()=>{}, {timeout,env:{...cleanEnv(),CI:'true'}})
    }
    return call(name,args)
  }
}

export function toolkit() {
  const roots = [process.env.LOOPIT_CREATOR_ROOT, join(homedir(),'.loopit-ops/toolkits/current'),
    join(homedir(),'.codex/plugins/loopit-creator')]
  const bin=roots.filter(Boolean).map(root=>join(root!,'runtime/bin/loopit.mjs')).find(p=>existsSync(p))
  check(bin,'未找到 Creator 插件，可用 LOOPIT_CREATOR_ROOT 指向插件目录')
  return bin
}

// The official plugin owns login, deployment, build and upload. Only one request
// is in flight at a time. Never retry a lost write on a new connection.
export async function creator<T>(run:(call:Call,list:()=>Promise<string[]>)=>Promise<T>, bin=toolkit()) {
  const child=spawn(process.execPath,[bin,'mcp','--plugin'],{
    env:{...cleanEnv(),LOOPIT_NO_BROWSER:'1'},stdio:['pipe','pipe','ignore'],windowsHide:true,
  })
  const lines=createInterface({input:child.stdout})
  let seq=0
  let pending:((error?:Error, result?:Json)=>void)|undefined
  let stopped:Error|undefined
  const stop=(error:Error)=>{ stopped=error; pending?.(error) }
  child.on('error',stop)
  child.stdin.on('error',stop)
  child.on('close',()=>stop(new Error('Creator MCP 已断开，请查原交付')))
  lines.on('line',line=>{
    try {
      const msg=parse(line)
      if(msg.id!==String(seq))return
      if(msg.error) throw new Error(safeLine(String(msg.error.message)))
      pending?.(undefined,msg.result)
    } catch(e) { stop(e as Error) }
  })
  const send=(data:Json)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n')
  const request=(method:string,params:Json)=>new Promise<Json>((resolve,reject)=>{
    if(stopped)return reject(stopped)
    const timer=setTimeout(()=>stop(new Error('Creator MCP 超时，先查原交付')),method==='tools/call'?1_500_000:30_000)
    pending=(error,result)=>{
      clearTimeout(timer)
      pending=undefined
      if(error || !result)reject(error ?? new Error('Creator MCP 回执为空'))
      else resolve(result)
    }
    send({id:++seq,method,params})
  })
  try {
    await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'loopit-create',version:'1'}})
    send({method:'notifications/initialized'})
    const call:Call=async (name,args)=>{
      const result=await request('tools/call',{name,arguments:args})
      const text=result.content?.[0]?.text
      if(result.isError)throw new Error(name+' '+safeLine(String(text)))
      return result.structuredContent ?? parse(text)
    }
    return await run(withRoomDependencies(call),async ()=>(await request('tools/list',{})).tools.map((t:Json)=>t.name))
  } finally {
    child.stdin.end()
    const timer=setTimeout(()=>child.kill(),3000)
    timer.unref()
  }
}
