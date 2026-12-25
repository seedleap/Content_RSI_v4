import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createInterface } from 'node:readline'

const windows = process.platform === 'win32'
export const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|TMPDIR|TERM|TZ|TEMP|TMP|PNPM_HOME|SystemRoot|ComSpec|PATHEXT|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_CACHE_HOME|NO_COLOR|HTTPS?_PROXY|NO_PROXY)$/i.test(key))) as Record<string, string>
export function safeLine(value: string) {
  return value.replace(/\x1b\[[0-9;]*m/g,'').replace(/(https?:\/\/[^\s?]+)\?\S+/g,'$1')
    .replace(/(bearer|authorization|token|password|cookie|api[_-]?key|sessdata)\b\s*[:= ]\s*\S+/ig,'$1 [已隐藏]')
    .replace(/sk-[\w-]{12,}/g,'[已隐藏]').trim().slice(0,850)
}
export type Report = (text: string) => void

// 本机工具、资源或验收方法的问题，不是作品错误，不能占用返修。
export class SetupError extends Error {}
const systemCodes = new Set(['ENOSPC','ENOMEM','EMFILE','ENFILE','EROFS','EACCES','EPERM'])
export function environmentFailure(e: unknown) {
  if (e instanceof SetupError) return true
  const failure = e as NodeJS.ErrnoException | null
  if (systemCodes.has(failure?.code ?? '') || (failure?.code === 'ENOENT' && failure.syscall?.startsWith('spawn'))) return true
  return e instanceof Error && /^browserType\.launch:/.test(e.message)
}
// 到点还没等到结果。可能只是本机太慢，验收会先原样重试一次。
export const late = <T extends Error>(e:T) => Object.assign(e,{late:true})
export const isLate = (e:unknown) => e instanceof Error && ((e as {late?:boolean}).late===true || e.name==='TimeoutError')
export function stopGroup(pid?:number, sig: NodeJS.Signals='SIGTERM') {
  if (!pid || pid <= 1) return
  if (windows) {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide:true }, () => {})
  } else {
    try { process.kill(-pid, sig) } catch { /* already exited */ }
  }
}
// Only the package managers' .cmd shims need a shell on Windows.
const packageArgs = ['install','ci','build','test','run','check:iteration','--prefer-offline','--offline','--frozen-lockfile',
  '--ignore-scripts','--no-audit','--no-fund']
export function run(cmd:string,args:string[],cwd:string,signal:AbortSignal,onLine:Report,
  options:{env?:Record<string,string>,input?:string,error?:Report,timeout?:number}={}) {
  signal.throwIfAborted()
  return new Promise<void>((ok,fail)=>{
    const config:SpawnOptions = {
      cwd, detached:!windows, windowsHide:true, shell:false, env:options.env ?? cleanEnv(),
      stdio:['pipe','pipe','pipe'],
    }
    let child:ChildProcess
    const shim = windows && (cmd==='pnpm' ? 'pnpm' : cmd==='npm' ? 'npm' : undefined)
    if (shim) {
      const flags = args.map(arg => {
        const flag = packageArgs.find(value => value===arg)
        if (!flag) throw new Error('无效的包管理器参数')
        return flag
      })
      config.env = {...config.env,npm_config_shell_emulator:'true'}
      child = spawn('cmd.exe', ['/d','/c',shim,...flags], config)
    } else {
      // Script and workspace paths are passed as literal arguments, including on Windows.
      child = spawn(cmd, args, config)
    }
    let issue:Error|undefined, killTimer:NodeJS.Timeout|undefined,tail=''
    function terminate(e:Error) {
      if(issue) return
      issue=e;stopGroup(child.pid)
      killTimer=setTimeout(()=>stopGroup(child.pid,'SIGKILL'),3000)
    }
    const cancel=()=>terminate(new Error('任务已停止'))
    const timer=setTimeout(()=>terminate(late(new Error('执行超时，进度已保留'))), options.timeout??90*60*1000)
    signal.addEventListener('abort',cancel,{once:true})
    child.once('error',e=>terminate(e))
    for(const stream of [child.stdout!,child.stderr!]){
      createInterface({input:stream,crlfDelay:Infinity}).on('line',line=>{
        if(issue) return
        try {
          if(stream===child.stderr) {tail=safeLine((tail+'\n'+line).slice(-560));(options.error??onLine)(line)}
          else onLine(line)
        } catch(e){terminate(e as Error)}
      })
    }
    child.stdin!.on('error',()=>{})
    child.stdin!.end(options.input)
    child.once('close',(code)=>{
      clearTimeout(timer);clearTimeout(killTimer);signal.removeEventListener('abort',cancel)
      if(issue) fail(issue)
      else if(code!==0) fail(new Error(cmd+' 退出 '+code+' '+tail))
      else ok()
    })
  })
}
