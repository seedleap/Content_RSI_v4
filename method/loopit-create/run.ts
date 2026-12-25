import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { check } from '../../system/release/loopit.ts'
import { verifyShare } from '../../system/workshop/check.ts'
import { cleanEnv, safeLine } from '../../system/workshop/runtime.ts'
import { make, sync } from './base.ts'
import { creator, toolkit } from './mcp.ts'
import { publish } from './publish.ts'

const help = [
  'make <新目录> [创意] [--video 本地视频] [--from 原型文件或目录] [--canvas]',
  'frames <视频> [--at 秒] [--step 秒]',
  'sync <V4 目录> [--accept 已合并的相对路径]',
  'room <目录> 本地运行 Creator 官方双人房间检查',
  'preview <目录> | publish <目录> [--cover 图片] | status <目录> | tools',
]
function frames(video:string,at?:string,step?:string) {
  const dir=mkdtempSync(join(tmpdir(),'loopit-frames-'))
  try {
    const duration=Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',video],
      {encoding:'utf8',windowsHide:true,timeout:30000,stdio:['ignore','pipe','pipe']}))
    const start=Number(at??0), interval=Number(step??(duration-start)/12)
    check(Number.isFinite(start) && start>=0 && start<duration && Number.isFinite(interval) && interval>0,'取帧时间无效')
    execFileSync('ffmpeg',['-nostdin','-loglevel','error','-ss',String(start),'-i',video,'-an','-vf',
      'fps=1/'+interval+':round=up,scale=640:640:force_original_aspect_ratio=decrease','-frames:v','12',join(dir,'%02d.jpg')],
      {stdio:'pipe',windowsHide:true,timeout:90000})
    return {duration,start,interval,images:readdirSync(dir).sort().map(n=>join(dir,n))}
  } catch {
    return {video,note:'未取得画面，请用视频阅读能力或检查 ffmpeg、ffprobe 和时间范围。'}
  }
}
async function main() {
  const {positionals:[cmd,path,...args],values}=parseArgs({allowPositionals:true,options:{
    video:{type:'string'},from:{type:'string'},cover:{type:'string'},at:{type:'string'},step:{type:'string'},help:{type:'boolean'},
    canvas:{type:'boolean'},accept:{type:'string',multiple:true},
  }})
  if(!cmd || values.help)return help
  if(cmd==='tools')return creator((_call,list)=>list())
  check(path,'缺少路径')
  const dir=resolve(path)
  if(cmd==='frames')return frames(dir,values.at,values.step)
  if(cmd==='make'){
    const video=values.video && resolve(values.video)
    if(video)check(statSync(video).isFile(),'需要本地视频文件')
    const result=make(dir,args.join(' ') || (video?'参考视频创作原创游戏':''),values.from && resolve(values.from),values.canvas)
    return {...result,video,reference:video?frames(video):undefined}
  }
  check(!args.length && !values.from && !values.video,'仅 make 接受创意、原型和视频')
  if(cmd==='sync')return sync(dir,false,values.accept)
  if(cmd==='room'){
    const script=resolve(toolkit(),'../../../skills/loopit-game-colyseus/scripts/check-room.mjs')
    execFileSync(process.execPath,[script,'--workspace',dir],{
      cwd:dir,env:cleanEnv(),windowsHide:true,stdio:'inherit',timeout:180_000,
    })
    return {workspace:dir,room:'passed'}
  }
  if(cmd==='preview' || cmd==='publish' || cmd==='status'){
    check(statSync(dir).isDirectory(),'请提供游戏目录')
    // 公开之前，两位没登录的玩家要能从分享页打开、同房、互见和互动。预览和查状态不受影响。
    if(cmd==='publish'){
      check(existsSync(join(dir,'node_modules')) && existsSync(join(dir,'server/node_modules')),'先在游戏目录和 server/ 里运行 pnpm install，公开前要实际打开游戏核对')
      await verifyShare(dir,AbortSignal.timeout(600_000),line=>console.error(line))
    }
    const result=await creator(call=>publish(dir,cmd,call,values.cover && resolve(values.cover)))
    if(['unknown','failed'].includes(result.status))process.exitCode=1
    return result
  }
  throw new Error('未知命令，请查看 --help')
}

try { console.log(JSON.stringify(await main(),null,2)) }
catch(error) { console.error(safeLine(String(error))); process.exitCode=1 }
