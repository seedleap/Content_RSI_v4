// Creator 部署 Dock 前用 Deno 检查 backend/ 的类型，没过就不能发布。本作自己的构建不看这个目录。
// 所以签收前先跑同一个检查，没过还能返修。
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { unfinished } from '../release/diagnostics.ts'
import { dockPath } from '../release/loopit.ts'
import { copySource } from './files.ts'
import { toolkit } from './roomCheck.ts'
import { SetupError, environmentFailure, isLate, run, safeLine, type Report } from './runtime.ts'

const missing = '找不到 Creator 的 Dock 部署模块 local-publisher.js，无法检查云存档类型。请安装匹配的 Creator 工具包，或用 CONTENT_RSI_V4_DOCK_CHECK 指定其绝对路径。'
export function installedDockCheck() {
  const override = process.env.CONTENT_RSI_V4_DOCK_CHECK
  if (override !== undefined && !isAbsolute(override)) throw new SetupError(missing)
  try {
    const path = realpathSync(override ?? join(toolkit(), 'runtime/dist/localkit/local-publisher.js'))
    if (!lstatSync(path).isFile()) throw Error()
    return path
  } catch { throw new SetupError(missing) }
}

// 检查在另一处临时目录里跑。按路径末段认回本作的源码，backend/ 优先，因为 src/ 下有同名文件。
function sourceOf(cwd:string, path:string) {
  let parts:string[]
  try { parts = decodeURI(path.replace(/^file:\/\//,'')).split('/').filter(Boolean) } catch { return }
  for (let i = 0; i < parts.length; i++) for (const root of ['backend/','']) {
    const name = root+parts.slice(i).join('/')
    if (!name.includes('..') && lstatSync(join(cwd,name),{throwIfNoEntry:false})?.isFile()) return name
  }
}
export type DockIssue = {code?:string, text:string, file?:string, line?:number, sdk:boolean}
/** 每条报错的第一个位置才是出错的地方，后面的是关联声明，常在 SDK 里。 */
export function dockIssues(output:string, cwd:string):DockIssue[] {
  return output.split(/^(?=TS\d+\b|error: )/m).flatMap(block => {
    const head = /^(?:(TS\d+) *(?:\[\w+\])?:? *|error: )(.*)/.exec(block)
    if (!head || /^error: Type checking failed/.test(block)) return []
    const at = /(file:\/\/\S+?):(\d+):\d+/.exec(block), file = at ? sourceOf(cwd,at[1]) : undefined
    return [{...(head[1] ? {code:head[1]} : {}),text:head[2].replace(/\s*\bat file:\/\/\S+/,'').trim(),
      ...(file ? {file,line:Number(at![2])} : {}),sdk:!file && !!at?.[1].includes('/_shared/')}]
  })
}

const dockLog = '.screenshots/qa/dock.log'
async function probe(publisher:string, source:string, temp:string, path:string|undefined, signal:AbortSignal) {
  let verdict:{passed:boolean, problem?:string}|undefined
  try {
    await run(process.execPath,['--experimental-strip-types','--no-warnings',join(import.meta.dirname,'dockProbe.ts'),publisher,source],
      source,signal,line => { if (line.startsWith('DOCK CHECK ')) verdict = JSON.parse(line.slice(11)) },{
        timeout:150000,error:() => {},env:{
          HOME:temp,PATH:path ?? '',LANG:process.env.LANG ?? 'C',TMPDIR:temp,TEMP:temp,TMP:temp,CI:'true',
          LOOPIT_SKILLS_ROOT:resolve(publisher,'../../../../skills'),
          ...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {}),
        }})
  } catch (e) {
    if (signal.aborted || environmentFailure(e)) throw e
    if (isLate(e)) return {late:true as const}
    throw new SetupError('Creator 的云存档类型检查没有跑起来，请核对工具包版本。'+safeLine((e as Error).message))
  }
  if (!verdict) throw new SetupError('Creator 的云存档类型检查没有给出结论，请核对工具包版本')
  const problem = (verdict.problem ?? '').replace(/\x1b\[[\d;]*m/g,'')
  return verdict.passed ? {passed:true as const} : {problem,late:unfinished.test(problem)}
}

/** 返回是否确认 Deno 实际跑过。没有 Dock 后端的旧作不检查。 */
export async function verifyDock(cwd:string, signal:AbortSignal, log:Report):Promise<boolean> {
  if (!existsSync(join(cwd,'backend/src/handler.ts'))) return false
  signal.throwIfAborted()
  const publisher = installedDockCheck()
  log('运行 Creator 部署前的云存档类型检查')
  const temp = realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-dock-')))
  try {
    // 另拷一份源码，Creator 写下什么都不影响验收副本。
    const source = join(temp,'game'), dock = dockPath(temp)
    copySource(cwd,source)
    let seen = await probe(publisher,source,temp,dock.path,signal)
    if (seen.late) {
      log('云存档类型检查没有跑完，再试一次')
      seen = await probe(publisher,source,temp,dock.path,signal)
    }
    // 断网或首次下载 SDK 太慢，与作品无关，不占返修。
    if (seen.late) throw new SetupError('云存档类型检查没有跑完，多半是断网或首次下载 SDK 太慢，请稍后复验')
    if (seen.problem !== undefined) throw refusal(seen.problem,cwd,temp)
    const sure = dock.path !== process.env.PATH && dock.used()
    log(sure ? '云存档类型检查通过' : 'Creator 没有报错，但无法确认 Deno 实际检查过云存档类型，发布时 Creator 会再查')
    return sure
  } finally { rmSync(temp,{recursive:true,force:true}) }
}

function refusal(problem:string, cwd:string, temp:string) {
  const tidy = (line:string) => safeLine(line.replace(/file:\/\/[^\s:]+/g,path => sourceOf(cwd,path) ?? '…/'+basename(path))
    .replaceAll(temp,'…').replaceAll(homedir(),'~'))
  const [,body] = problem.split(/Dock backend type-check failed:\s*/), issues = body === undefined ? [] : dockIssues(body,cwd)
  // 不是类型检查的结论，或 SDK 自己就没过，改作品没有用。
  if (!issues.length) return new SetupError('Creator 没能检查云存档类型，请核对工具包版本。'+tidy(problem).slice(0,300))
  if (issues.some(i => i.sdk))
    return new SetupError('Creator 自带的 Dock SDK 没有通过类型检查，不是作品的问题。请按 README 的“升级 Creator”跑预检。'+tidy(issues.find(i => i.sdk)!.text))
  const file = dockLog
  mkdirSync(join(cwd,'.screenshots/qa'),{recursive:true})
  writeFileSync(join(cwd,file),body.split('\n').map(line => /^\s*/.exec(line)![0]+tidy(line)).join('\n')+'\n')
  const shown = issues.slice(0,4).map(i => (i.file ? i.file+':'+i.line+' ' : '')+(i.code ? i.code+' ' : '')+tidy(i.text).slice(0,150))
  return new Error('云存档类型检查未通过，发布时 Creator 会拒绝部署，请修好 backend/ 的类型错误（共 '+issues.length+' 处）。'+
    shown.join(' ')+'。明细 '+file)
}

// 制作会话交付前用同一个检查自查，见 opus.ts。本机查不了时如实说，不让会话为它改作品。
if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const cwd = resolve(process.argv[process.argv.indexOf('--workspace')+1])
  const later = (why:string) => console.log('DOCK CHECK SKIPPED 本机暂时查不了，不用为此改作品，可以交付，验收时会再查。'+why)
  try {
    if (await verifyDock(cwd,new AbortController().signal,() => {})) console.log('DOCK CHECK PASSED')
    else later('')
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    if (environmentFailure(e)) later(why)
    else {
      const [short,log] = why.split('。明细 ')
      console.log('DOCK CHECK FAILED '+short+(log ? '\n\n'+readFileSync(join(cwd,log),'utf8') : ''))
      process.exitCode = 1
    }
  }
}
