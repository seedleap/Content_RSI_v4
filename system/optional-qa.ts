/** Optional workshop QA. An isolated copy, no publication or sign-off. */
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { evidenceRoot } from './playtest.ts'
import { assertDigest, copySource, digestSource, repo, writeJSON } from './workshop/files.ts'
import { installBase } from './workshop/foundation.ts'
import { install } from './workshop/preview.ts'
import { cleanEnv, run, safeLine } from './workshop/runtime.ts'

export const suites = {
  core: '进入游戏、入房与首个核心操作',
  room: '双人互见、断线回座和离座',
  full: '八人满房、第九人分房与回座',
  offline: '练习、掉线与恢复。验证进度需本作钩子',
  layout: '多语言、卡片与全屏拼图。画布内容由制作人看图核实'
}
type Name = keyof typeof suites
type Options = { source:string, out?:string, hooks?:boolean, languages?:string, signal?:AbortSignal }
type Verdict = { name:Name, state:'passed'|'skipped'|'failed', ms:number, details:string[], images:string[] }

function requested(names:string[]) {
  if (!names.length) throw new Error('请选择要运行的套件。--list 只列出选项')
  for(const name of names) if (!Object.hasOwn(suites,name)) throw new Error('未知套件 '+name)
  return [...new Set(names)] as Name[]
}

function prepare(tmp:string,project:string,hooks:boolean) {
  // Install the workshop's unmodified kit next to, never over, a game's own qa/.
  installBase(tmp)
  const base=join(tmp,'loopit','qa')
  const tools=mkdtempSync(join(project,'.qa-'))
  for (const file of ['run.mjs','kit.mjs']) copyFileSync(join(base,file),join(tools,file))
  copySource(join(base,'suites'),join(tools,'suites'))
  writeFileSync(join(tools,'game.mjs'),hooks?'export {default} from "../qa/game.mjs"\n':'export default {}\n',{flag:'wx'})
  mkdirSync(join(tools,'node_modules'))
  // Old games need not install or pin their own Playwright.
  symlinkSync(realpathSync(join(repo,'node_modules','playwright')),join(tools,'node_modules','playwright'),
    process.platform==='win32'?'junction':'dir')
  return tools
}

async function one(name:Name,project:string,tools:string,out:string,options:Options,signal:AbortSignal):Promise<Verdict> {
  const started=Date.now(), details:string[]=[], images:string[]=[]
  const folder=join(out,name)
  mkdirSync(folder)
  const log:string[]=[]
  let reply:{notes?:unknown,skip?:unknown,error?:unknown}|undefined
  let state:Verdict['state']='failed'
  try {
    // Use the same per-suite IPC as qa/run.mjs. Never infer pass/fail from a console string.
    await run(process.execPath,[join(tools,'run.mjs')],project,signal,line=>{
      if (log.length<1000) log.push(safeLine(line))
    },{
      timeout:300000,
      env:{...cleanEnv(),CI:'true',LP_QA_SUITE:name,LP_QA_FILE:join(tools,'suites',name+'.mjs'),
           LP_QA_BROWSER:process.env.LP_QA_BROWSER||process.env.CONTENT_RSI_V4_BROWSER||'chrome',
           LP_QA_LANGUAGES:options.languages??process.env.LP_QA_LANGUAGES??''},
      onIpc:child=>child.on('message',v=>{if (v && typeof v==='object') reply=v})
    })
    if (typeof reply?.skip==='string') {
      state='skipped'
      details.push(safeLine(reply.skip))
    } else if (Array.isArray(reply?.notes) && !reply.error) {
      state='passed'
      details.push(...reply.notes.map(n=>safeLine(String(n))))
    } else throw new Error('未收到本套件的完成记录')
  } catch (error) {
    details.push(safeLine(String(reply?.error??error)))
  } finally {
    writeFileSync(join(folder,'run.log'),log.join('\n'),{flag:'wx'})
    const qa=join(project,'.screenshots','qa')
    if(existsSync(qa)){
      if(realpathSync(qa)!==qa)throw new Error('证据目录不是临时副本内的真实目录')
      for (const file of readdirSync(qa,{withFileTypes:true})) {
        if(!file.isFile()||!['.jpg','.png','.webp','.jpeg'].includes(extname(file.name).toLowerCase()))continue
        copyFileSync(join(qa,file.name), join(folder,file.name))
        images.push(name+'/'+file.name)
      }
      rmSync(qa,{recursive:true,force:true})
    }
  }
  return {name,state,details,images,ms:Date.now()-started}
}

export async function runSuites(options:Options,names:string[]) {
  const chosen=requested(names)
  const src=resolve(options.source)
  const digest=digestSource(src)
  const out=realpathSync(evidenceRoot(src,options.out??'evidence'))
  const checks:Verdict[]=[]
  const record={schema:'local-qa/1',started:new Date().toISOString(),sourceDigest:digest,
    hooks:options.hooks===true,requested:chosen,checks,localOnly:true,signoff:false}
  const save=(state:'complete'|'failed'|'unsupported'|'running'|'partial'|'skipped',note='')=>{
    const report={...record,state,note}
    writeJSON(join(out,'result.json'),report)
    return {out,report}
  }
  if(!lstatSync(join(src,'server/dev.mjs'),{throwIfNoEntry:false})?.isFile())
    return save('unsupported','需要兼容的本机房间。可自行启动预览并用 playtest --url，或沿用本作测试')
  if(options.hooks && !lstatSync(join(src,'qa/game.mjs'),{throwIfNoEntry:false})?.isFile())
    return save('unsupported','没有本作 qa/game.mjs。可省略 --hooks 使用基础套件')
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'loopit-optional-qa-')))
  const project=join(tmp,'project')
  const signal=options.signal??new AbortController().signal
  try {
    signal.throwIfAborted()
    copySource(src,project)
    assertDigest(project,digest)
    const tools=prepare(tmp,project,options.hooks===true)
    await install(project,signal)
    await install(join(project,'server'),signal)
    for(const name of chosen) {
      signal.throwIfAborted()
      checks.push(await one(name,project,tools,out,options,signal))
      save('running')
      signal.throwIfAborted()
    }
    assertDigest(src,digest)
    if (checks.some(c=>c.state==='failed')) return save('failed')
    if (checks.every(c=>c.state==='skipped')) return save('skipped')
    return save(checks.some(c=>c.state==='skipped')?'partial':'complete')
  } catch(error) {
    save('failed',safeLine(String(error)))
    throw new Error(safeLine(String(error))+'，证据 '+out)
  } finally {
    rmSync(tmp,{recursive:true,force:true})
  }
}

async function main(){
  const {values:v,positionals}=parseArgs({allowPositionals:true,options:{
    source:{type:'string'},out:{type:'string'},hooks:{type:'boolean'},languages:{type:'string'},
    list:{type:'boolean'},help:{type:'boolean'}}})
  if(v.list||v.help||!positionals.length) {
    console.log('qa --source 源码目录 [--out 证据目录] [--hooks] [--languages en-US,zh-CN] 套件名 ...')
    for(const [name,title] of Object.entries(suites))console.log(name,title)
    return
  }
  if(!v.source)throw new Error('请指定 --source')
  const ctrl=new AbortController()
  const stop=()=>ctrl.abort()
  process.once('SIGINT',stop); process.once('SIGTERM',stop)
  try {
    const {out,report}=await runSuites({source:v.source,out:v.out,hooks:v.hooks,languages:v.languages,signal:ctrl.signal},positionals)
    console.log(JSON.stringify({out,...report}))
    if(report.state==='unsupported') process.exitCode=2
    if(report.state==='failed') process.exitCode=1
  } finally {
    process.off('SIGINT',stop);process.off('SIGTERM',stop)
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main().catch(e=>{console.error(safeLine(String(e)));process.exitCode=1})
