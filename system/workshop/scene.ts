// 验收在临时副本里跑，结束就删。没通过时先把当次的日志、截图和基本事实留下来，返修才不用靠一句报错去猜。
// 工坊在本作的运行记录里留底，每次失败一个目录。另放一份到制作会话读得到的 .screenshots/failed-<次数>/，它不进封存和发布包。
// 同一报错接连出现在多款作品上，多半是检查工具或底座的问题，也从这些记录里认。
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism, loadavg } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { digestSource, readJSON, sha, validGame, writeJSON } from './files.ts'
import { base } from './foundation.ts'
import { checkHash, type Game } from './ledger.ts'
import { isLate, late, safeLine, type Report } from './runtime.ts'

type Scene = {
  at:string, n:number, gameId:string, digest:string, tools:string,
  // 每项没过的检查一个，去掉编号、数量和路径后用来比对。原文在 problems。
  keys:string[], problems:string[],
  // 超时后原样重试前的那次，不算一次验收结论。
  retried?:true,
  // 因同一报错太多而没有派返修。用户看过后再续办，就照常返修。
  held?:true,
}
const shots = '.screenshots/qa'
const biggest = 5*2**20, most = 60
const day = 24*60*60*1000
export const suspectAt = 3

const plain = (path:string) => lstatSync(path,{throwIfNoEntry:false})
const folders = (dir:string, name:RegExp) => plain(dir)?.isDirectory()
  ? readdirSync(dir,{withFileTypes:true}).filter(e => e.isDirectory() && name.test(e.name)).map(e => e.name) : []
const numbered = /^failed-[1-9]\d*$/
const count = (name:string) => Number(name.slice(7))

// 几项检查一起没过时，每项单独记，方便认出其中哪一项在别的作品上也出现过。
export const failures = <T extends Error>(e:T, problems:string[]) => Object.assign(e,{problems})
/** 几项没过时合成一个，原会话一次修完。只有一项时原样交回，保留它的类型和摘录。 */
export function together(failed:Error[], core?:string):Error {
  if (failed.length===1 && core===undefined) return failed[0]
  const problems = [...(core===undefined ? [] : [core]),...failed.flatMap(problemsOf)]
  const detail = failed.map(e => (e as {detail?:string}).detail).find(Boolean)
  const all = Object.assign(failures(new Error(problems.join('；')),problems),detail ? {detail} : {})
  return failed.some(isLate) ? late(all) : all
}
const problemsOf = (e:unknown) => (e as {problems?:string[]})?.problems ?? [e instanceof Error ? e.message : String(e)]

// 只去掉每款必然不同的部分：明细路径、页面报错、房间号、带下划线的编号和数字。文件名和其他文字照留，作品自己的错误不会被并到一起。
export const keyOf = (problem:string) => problem.replace(/。明细 [\s\S]*$/,'').replace(/。页面报错：[\s\S]*$/,'')
  .replace(/(房间 |\/ )[\w-]{6,}/g,'$1#').replace(/[\w-]*_[\w-]*/g,'#').replace(/\d+/g,'#').replace(/\s+/g,' ').trim().slice(0,400)

// 检查工具的版本：验收代码和工坊自己的自测套件。修好工具后版本变了，之前的次数不再算。
function toolsHash() {
  const dir = join(base,'qa')
  return sha([checkHash(),...readdirSync(dir,{recursive:true,encoding:'utf8'}).sort().map(name => join(dir,name))
    .filter(file => plain(file)?.isFile()).map(file => sha(readFileSync(file)))].join('/'))
}

function put(files:string[], dest:string) {
  for (const file of files) copyFileSync(file,join(dest,basename(file)))
}
// 只沿真实目录建目录，软链接指向别处时不写。
function realDir(root:string, ...parts:string[]) {
  let path = root
  for (const part of parts) {
    path = join(path,part)
    if (!plain(path)) mkdirSync(path,{mode:0o700})
    else if (!plain(path)!.isDirectory()) throw new Error(part+' 不是普通目录')
  }
  return path
}

// source 是送验的源码，work 是会话的工作副本。会话已经不在改的成品没有 work。
type Kept = {temp:string, source:string, into:string, work?:string, gameId:string, retried?:boolean}
/** 删掉验收副本之前调用。报错里的路径随后改成当次现场的真实位置，没存成就直说，不再指向会话自己的旧文件。 */
export function keepScene(e:unknown, {temp,source,into,work,gameId,retried}:Kept, log:Report) {
  const problems = problemsOf(e)
  let shown:string|undefined, saved:string|undefined
  try {
    const digest = digestSource(source), prior = folders(into,numbered).map(count), n = Math.max(0,...prior)+1, name = 'failed-'+n
    const from = join(temp,shots)
    const files = (plain(from)?.isDirectory() ? readdirSync(from).sort().map(file => join(from,file)) : [])
      .filter(file => { const s = plain(file)!; return s.isFile() && s.size<=biggest }).slice(0,most)
    const scene:Scene = {at:new Date().toISOString(),n,gameId,digest,tools:toolsHash(),keys:problems.map(keyOf),
      problems:problems.map(safeLine),...(retried ? {retried:true} : {})}
    mkdirSync(into,{recursive:true})
    const kept = realDir(into,name)
    const detail = (e as {detail?:string})?.detail
    const last = latest(into,n-1)
    writeFileSync(join(kept,'summary.md'),[
      '# 第 '+n+' 次验收没过'+(retried ? '（超时，随后原样重试了一次）' : ''),'',
      '- 时间：'+scene.at,'- 作品内容摘要：'+digest.slice(0,12),'- 检查工具版本：'+scene.tools.slice(0,12),
      '- 本机负载：'+loadavg()[0].toFixed(1)+'，'+availableParallelism()+' 核',
      ...(last?.retried && last.digest===digest ? ['- 重试之前的那次在 failed-'+last.n] : []),'',
      '## 报错','',...scene.problems.map(p => '- '+p.replaceAll(shots+'/','').replace(/\n/g,'\n  ')),
      ...(detail ? ['','## 官方房间检查摘录（已脱敏）','','```',detail,'```'] : []),'',
      '## 文件','',...(files.length ? files.map(file => '- '+basename(file)) : ['这一项没有产生日志或截图']),'',
      '各套件的 .log 末尾有失败时每台手机的状态、最近的事件和每帧用时。事件密集时可能被底座限流，断线会有连接变化事件，每帧用时很长说明画面跟不上。',''
    ].join('\n'),{mode:0o600})
    put(files,kept)
    writeJSON(join(kept,'scene.json'),scene)
    saved = join(basename(dirname(into)),basename(into),name)
    log('当次验收的日志和截图已保存到 '+join(kept,'summary.md'))
    if (work) {
      const copy = realDir(work,'.screenshots',name)
      put([...files,join(kept,'summary.md')],copy)
      shown = '.screenshots/'+name
    }
  } catch (cause) {
    log('当次验收的日志和截图没有'+(saved ? '放进工作副本：' : '保存成功：')+safeLine(String((cause as Error)?.message ?? cause)))
  }
  if (!(e instanceof Error)) return
  Object.assign(e,{scene:shown,saved})
  const path = work ? shown : saved
  e.message = path ? e.message.replaceAll(shots+'/',path+'/')
    : e.message.replace(/。明细 [^；]*/g,saved ? '。当次的日志和截图没能放进工作副本，工坊留底在 '+saved : '。当次的日志和截图没有保存成功')
}

function latest(into:string, n?:number):Scene|undefined {
  const all = folders(into,numbered).map(count).filter(k => n===undefined || k===n).sort((a,b) => b-a)
  for (const k of all) try { return readJSON<Scene>(join(into,'failed-'+k,'scene.json')) } catch { /* 没写完的不算 */ }
}
const runs = (dir:string, g:Game) => join(dir,'runs',g.run.runId)
export const sceneDir = runs

/** 这次没过的现场在工作副本里的位置，相对 loopit/。没放进去时没有。 */
export const sceneOf = (e:unknown) => (e as {scene?:string})?.scene
/** 换回快照会把 .screenshots 一起换掉。接着做中断的返修时，把说明里提到的那份现场放回去。 */
export function putBack(dir:string, g:Game, name:string) {
  const from = join(runs(dir,g),name), work = join(dir,'work/loopit')
  if (!plain(from) || plain(join(work,'.screenshots',name))) return
  put(readdirSync(from).filter(file => file!=='scene.json').map(file => join(from,file)),realDir(work,'.screenshots',name))
}
/** 上次因同一报错太多而停下，还没有人决定。 */
export const heldBack = (dir:string, g:Game) => g.status==='failed' && latest(runs(dir,g))?.held===true

// 一天之内、同一版检查工具下，这一项还在哪些作品上没过，含本作。
function seenIn(library:string, key:string, now:Scene) {
  const games = new Set([now.gameId])
  for (const id of folders(library,validGame)) for (const run of folders(join(library,id,'runs'),/./)) {
    const into = join(library,id,'runs',run)
    for (const name of folders(into,numbered)) try {
      const s = readJSON<Scene>(join(into,name,'scene.json'))
      if (!s.retried && s.tools===now.tools && Date.parse(now.at)-Date.parse(s.at)<day && s.keys.includes(key)) games.add(id)
    } catch { /* 读不了的不算 */ }
  }
  return [...games].sort()
}
/**
 * 派返修之前看这次的报错是不是已经出现在第 3 款作品上。每一项都是才停下，stop 是给用户看的说明。
 * 还有作品自己的问题时照常返修，note 写明哪一项不用为它改作品。用户看过后续办的，不再拦。
 */
export function suspect(dir:string, g:Game, e:unknown):{stop?:string, note?:string} {
  const into = runs(dir,g), scene = (e as {saved?:string})?.saved ? latest(into) : undefined
  if (!scene) return {}
  const shared = scene.keys.map(key => seenIn(dirname(dir),key,scene))
  const common = shared.flatMap((games,i) => games.length>=suspectAt ? [{games,problem:scene.problems[i],key:scene.keys[i]}] : [])
  if (!common.length) return {}
  const told = folders(into,numbered).some(name => {
    try { const s = readJSON<Scene>(join(into,name,'scene.json')); return s.held && s.tools===scene.tools && common.every(c => s.keys.includes(c.key)) } catch { return false }
  })
  if (told) return {}
  if (common.length<scene.keys.length)
    return {note:common.map(c => '“'+c.problem.replace(/。明细 [\s\S]*$/,'')+'” has already appeared on '+c.games.length+' games within one day and may be a problem with the checking tool. Do not change this game for it; fix the others first.').join('\n')}
  const games = [...new Set(common.flatMap(c => c.games))]
  writeJSON(join(into,'failed-'+scene.n,'scene.json'),{...scene,held:true})
  return {stop:'同一报错一天内已出现在 '+games.length+' 款作品上（'+games.join('、')+'），可能是检查工具或底座的问题，没有派返修。查清后再续办：先复验，还不通过才返修。'}
}
