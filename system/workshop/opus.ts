// Use the local interactive Claude launcher. The session UUID, not the terminal,
// is the durable handle. A reply can move from the draft into the sealed copy.
import { homedir } from 'node:os'
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Phase, Request } from './codex.ts'
import { run, safeLine, SetupError } from './runtime.ts'

const hub=()=>join(homedir(),'.codex/skills/claude-control-hub/scripts/hub.mjs')

// The interactive launcher accepts text and a directory, not custom environment
// variables. Put short commands for the existing tools in an excluded scratch folder.
function toolsIn(cwd:string){
  const temp=join(cwd,'.tmp')
  mkdirSync(temp,{recursive:true})
  if(!lstatSync(temp).isDirectory())throw new Error('工具临时目录无效')
  return mkdtempSync(join(temp,'v4-'))
}
function tool(dir:string,cwd:string,name:string,script:string,args:string[],env:Record<string,string>){
  const file=join(dir,name+'.mjs')
  writeFileSync(file,[
    "import {execFileSync} from 'node:child_process'",
    'execFileSync('+JSON.stringify(process.execPath)+',[...'+JSON.stringify([script,...args])+',...process.argv.slice(2)],'+
    '{stdio:"inherit",env:{...process.env,...'+JSON.stringify(env)+'}})',
  ].join('\n'),{flag:'wx',mode:0o600})
  return 'node '+relative(cwd,file)
}

export async function invokeOpus(req:Request,phase:Exclude<Phase,'cover'>,note:string,boundary:string,
  room?:string,review?:Record<string,string>){
  req.signal.throwIfAborted()
  const launcher=hub()
  if(!lstatSync(launcher,{throwIfNoEntry:false})?.isFile())throw new SetupError('未安装 Claude 制作工具 claude-control-hub')
  const timeout=req.timeout??90*60*1000
  const args=[launcher,...(req.thread?['reply','--session',req.thread]:['run']),
    '--owner','codex','--cwd',req.cwd,'--model',req.actor.model,'--effort',req.actor.effort,
    '--title','V4 '+phase,'--timeout-sec',String(Math.ceil(timeout/1000)),'--text','-']
  const tmp=room||review ? toolsIn(req.cwd) : undefined
  let id='',term='',output='',problem=''
  try{
    if(review){
      const watch=tool(tmp!,req.cwd,'review','--experimental-strip-types',
        [join(import.meta.dirname,'../review/mcp.ts'),'--view'],review)
      note+='用 '+watch+' watch [起始秒] [时长] 或 '+watch+' frame [起始秒] [张数] [间隔秒] 观看测评，读取返回的图片。'
    }else if(phase==='create'){
      note+='参考视频仅供观看，不要放进成品，临时画面放 .tmp/。'
    }
    if(room){
      const check=tool(tmp!,req.cwd,'room',room,['--workspace',phase==='integrate'?join(req.cwd,'loopit'):req.cwd],{CI:'true'})
      note+='装好依赖后在工作目录运行 '+check+'，确认 TWO-PLAYER CHECK PASSED 后交付。'
    }
    if(phase!=='blind')note+='仅创作原创游戏，音频仅可使用 Sound 插件，无法使用时保持静音。'
    const input=(note+boundary+'\n\n'+req.prompt).replaceAll('127.0.0.1','localhost')
    try {
      await run(process.execPath,args,req.cwd,req.signal,line=>{output+=line+'\n'},{
        input,timeout:timeout+60000,error:line=>{
          let event
          try{event=JSON.parse(line)}catch{return}
          if(event.event==='started'){
            term=event.termId
            id=event.sessionId
            if(!id || (req.thread && id!==req.thread))throw new Error('Claude 会话与原记录不一致')
            req.onThread(id)
          }else if(event.error)problem=event.error
        },
      })
    }catch(e){
      // The launcher intentionally leaves the interactive session running on SIGTERM.
      if(term && (req.signal.aborted || !output))await run(process.execPath,[launcher,'stop','--term',term],
        req.cwd,new AbortController().signal,()=>{},{timeout:15000}).catch(()=>{})
      req.signal.throwIfAborted()
      let issue
      try{issue=JSON.parse(output)}catch{}
      throw new Error('Claude 回合未完成 '+safeLine(String(issue?.error || problem || (e as Error).message)))
    }
    const done=JSON.parse(output)
    if(!id || !done.ok || done.status!=='completed' || done.sessionId!==id || !done.result?.trim())
      throw new Error('未收到原 Claude 会话的完整交付')
    req.log(safeLine(done.result))
    return {id,result:String(done.result),tokens:done.tokens as {input_tokens:number,output_tokens:number}|undefined}
  }finally{
    if(tmp)rmSync(tmp,{recursive:true,force:true})
  }
}
