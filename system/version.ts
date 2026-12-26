// 工坊版本：每款作品从开工到公开固定用同一版工坊代码，主目录怎么更新都不影响它。
// 一版就是某个提交里的 system/、method/ 和依赖清单，导出到 .Content_RSI_v4/versions/<版本>/，只读使用。
// 作品、登录和本机工具仍在主目录。新的一版先过固定样例才用于新作，没过就沿用上一个通过的版本。
import { execFileSync, spawn } from 'node:child_process'
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { abandoned, home, readJSON, recoverLock, sha, withLock, writeJSON, type Version } from './workshop/files.ts'
import { logState, readGame } from './workshop/ledger.ts'
import { safeLine, type Report } from './workshop/runtime.ts'

const root = join(home,'.Content_RSI_v4/versions')
const parts = ['system','method','package.json','package-lock.json']
const named = /^[a-f0-9]{12}$/
// 入口用它把选定的版本交给队列和 make，写作“版本:提交”。
export const versionKey = 'CONTENT_RSI_V4_VERSION'
const week = 7*24*60*60*1000
type Mark = Pick<Version,'id'|'commit'>
export type Checked = {at:string, passed:boolean, seconds?:number, problems:string[]}
export const short = (v:Mark) => v.commit.slice(0,7)

const git = (...args:string[]) => execFileSync('git',['-C',home,...args],{encoding:'utf8',maxBuffer:64*2**20,stdio:['ignore','pipe','pipe']}).trim()
// 内容相同就是同一版。只改文档或测试的提交不算新版本，不用重跑样例。
function mark(commit:string):Mark {
  const rows = git('ls-tree','-r',commit,'--',...parts).split('\n').filter(row => !row.includes('\tsystem/tests/'))
  return {id:sha(rows.join('\n')).slice(0,12),commit}
}
const tried = (...args:string[]) => { try { return git(...args) } catch { return } }
/** 主目录检出的那一版，队列调度和公开后的改版等命令直接用它。不是 Git 检出时没有。 */
export function local():Mark|undefined {
  const top = tried('rev-parse','--show-toplevel')
  if (top && realpathSync(top)===realpathSync(home)) return mark(git('rev-parse','HEAD'))
}
// 主目录固定在 main，新作取 GitHub 上 main 的最新提交，不用先更新主目录。在别的分支上或没有 origin 的检出用自己的提交。
const remote = 'refs/remotes/origin/main'
const follows = () => tried('symbolic-ref','--short','HEAD')==='main' && !!tried('remote','get-url','origin')
// 只更新远程引用，主目录的文件和分支都不动。
function fetchMain() {
  for (let left = 2; left; left--) try {
    execFileSync('git',['-C',home,'fetch','--quiet','--no-tags','origin','+refs/heads/main:'+remote],
      {stdio:'ignore',timeout:20000,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})
    return true
  } catch { /* 再试一次 */ }
  return false
}
/** 新作该用的提交，按最近一次取到的 GitHub main，这里不联网。取自提交而不是文件，没提交的改动不会混进来。 */
export function current():Mark|undefined {
  const mine = local(), latest = mine && follows() ? tried('rev-parse','--verify','--quiet',remote) : undefined
  return latest ? mark(latest) : mine
}
// 主目录里不会用到新作上的改动：没提交的，或提交了但不在 GitHub main 上的。
const unsaved = () => git('status','--porcelain','--',...parts)!=='' ||
  (follows() && !!tried('rev-parse','--verify','--quiet',remote) && tried('merge-base','--is-ancestor','HEAD',remote)===undefined)

const folder = (id:string) => {
  if (!named.test(id)) throw new Error('工坊版本无效')
  return join(root,id)
}
const read = <T>(id:string, name:string) => { try { return readJSON<T>(join(folder(id),name)) } catch { return } }
export const checked = (id:string) => read<Checked>(id,'samples.json')

function dependencies(to:string) {
  const wanted = readJSON<{packages:Record<string,{version?:string,optional?:boolean}>}>(join(to,'package-lock.json')).packages
  const mine = join(home,'node_modules')
  let have:typeof wanted = {}
  try { have = readJSON<{packages:typeof wanted}>(join(mine,'.package-lock.json')).packages } catch { /* 主目录没装好，另装 */ }
  if (Object.entries(wanted).every(([name,p]) => !name || p.optional || have[name]?.version===p.version))
    cpSync(realpathSync(mine),join(to,'node_modules'),{recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE})
  // 断网时早点放弃，好沿用上一个通过的版本。
  else execFileSync('npm',['ci','--prefer-offline','--no-audit','--no-fund','--fetch-retries=1','--fetch-retry-mintimeout=1000','--fetch-timeout=20000'],
    {cwd:to,stdio:'ignore',timeout:120000,shell:process.platform==='win32'})
}
/** 导出一版。一周没用过的会清掉，再用到时从提交重建。 */
export function install(v:Mark):Version {
  const dir = folder(v.id), kept = read<Version>(v.id,'version.json')
  if (kept) {
    const at = new Date()
    utimesSync(join(dir,'version.json'),at,at)
    return kept
  }
  if (mark(v.commit).id!==v.id) throw new Error('提交 '+short(v)+' 与记录的工坊版本不符')
  mkdirSync(root,{recursive:true,mode:0o700})
  const temp = mkdtempSync(join(root,'.new-'))
  try {
    const tar = join(temp,'code.tar')
    git('archive','--format=tar','-o',tar,v.commit,'--',...parts)
    execFileSync('tar',['-xf',tar,'-C',temp])
    rmSync(tar)
    rmSync(join(temp,'system/tests'),{recursive:true,force:true})
    dependencies(temp)
    const made:Version = {id:v.id,commit:v.commit,home,at:new Date().toISOString()}
    writeJSON(join(temp,'version.json'),made)
    // 同时重建同一版时先到先得，内容一样，后到的直接用它。没有 version.json 的是残留。
    const ready = () => read<Version>(v.id,'version.json')
    if (!ready()) rmSync(dir,{recursive:true,force:true})
    try { renameSync(temp,dir) } catch (e) {
      const other = ready()
      if (!other) throw e
      return other
    }
    return made
  } finally { rmSync(temp,{recursive:true,force:true}) }
}
function prune(keep:string) {
  for (const id of readdirSync(root)) {
    if (id===keep || !named.test(id)) continue
    const used = statSync(join(root,id,'version.json'),{throwIfNoEntry:false})?.mtimeMs ?? 0
    if (Date.now()-used>week && id!==lastGood()?.id) rmSync(join(root,id),{recursive:true,force:true})
  }
}
function lastGood(except?:string):Version|undefined {
  if (!existsSync(root)) return
  const good = readdirSync(root).filter(id => named.test(id) && id!==except && checked(id)?.passed)
    .sort((a,b) => checked(b)!.at.localeCompare(checked(a)!.at))[0]
  return good ? read<Version>(good,'version.json') : undefined
}

// 几条命令同时用到新的一版时只导出、只跑一次样例，其余的等结果。
async function exclusive<T>(log:Report, work:() => Promise<T>) {
  mkdirSync(root,{recursive:true,mode:0o700})
  const lock = join(root,'.lock')
  for (let told = false;; told = true) {
    try { writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600}); break } catch (e) { if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e }
    try {
      const pid = Number(readFileSync(lock,'utf8'))
      if (abandoned(lock)) rmSync(lock,{force:true})
      else if (pid>1) process.kill(pid,0)
    } catch (e) { if (['ESRCH','ENOENT'].includes((e as NodeJS.ErrnoException).code ?? '')) rmSync(lock,{force:true}); else throw e }
    if (!told) log('另一条命令正在准备这一版工坊，稍等')
    await sleep(300)
  }
  try { return await work() } finally { rmSync(lock,{force:true}) }
}
// 用这一版自己的代码验收样例，和它将来验收作品时一模一样。
async function examine(v:Version, library:string):Promise<Checked & {slow?:boolean, unrun?:boolean}> {
  const child = spawn(process.execPath,['--experimental-strip-types','--no-warnings',join(folder(v.id),'system/samples/run.ts'),library],
    {stdio:['ignore','pipe','inherit'],windowsHide:true})
  let out = ''
  child.stdout.setEncoding('utf8').on('data',text => { out += text })
  const code = await new Promise<number|null>((ok,fail) => { child.once('error',fail); child.once('close',ok) })
  const at = new Date().toISOString()
  try {
    const row = JSON.parse(out.trim().split('\n').at(-1) ?? '') as {passed:boolean, seconds:number, problems:string[], slow?:boolean}
    return {at,...row,passed:row.passed===true && code===0}
  } catch { return {at,passed:false,problems:['固定样例没有跑成，原因见上面的输出'],unrun:true} }
}

export type Ready = {version:Version, note?:string}
/** 新作该用的版本：GitHub main 最新的一版，通过固定样例才行，否则沿用上一个通过的版本。没有 Git 检出时不固定。 */
export async function ready(library:string, log:Report, again=false):Promise<Ready|undefined> {
  if (!local()) { log('主目录不是 Git 检出，本次不固定工坊版本'); return }
  return exclusive(log,async () => {
    const fresh = !follows() || fetchMain(), now = current()!
    if (!fresh) log('连不上 GitHub，新作用上次取到的 '+short(now))
    if (unsaved()) log('主目录有没提交或不在 GitHub main 上的改动，新作按 '+short(now)+' 制作，不含这些改动')
    let version:Version|undefined, seen:Awaited<ReturnType<typeof examine>>|undefined
    try {
      version = install(now)
      seen = again ? undefined : checked(version.id)
      if (!seen) {
        log('工坊 '+short(now)+' 第一次用于新作，先用固定样例走一遍验收，约一分钟')
        seen = await examine(version,library)
        // 太慢或没跑成说明不了好坏，不记，下次再跑。
        if (!seen.slow && !seen.unrun) writeJSON(join(folder(version.id),'samples.json'),{at:seen.at,passed:seen.passed,seconds:seen.seconds,problems:seen.problems} satisfies Checked)
        else rmSync(join(folder(version.id),'samples.json'),{force:true})
      }
    } catch (e) { seen = {at:new Date().toISOString(),passed:false,problems:['这一版没有准备好：'+((e as Error)?.message ?? e)]} }
    if (version && seen.passed) { prune(version.id); return {version} }
    const why = safeLine(seen.problems.join('；')), prior = lastGood(now.id)
    if (!prior) throw new Error('工坊 '+short(now)+' 没有通过固定样例，也没有可以沿用的上一版，先不开新作。'+why)
    const note = '工坊 '+short(now)+' 没有通过固定样例，新作沿用上一个通过的 '+short(prior)+'。'+why
    log(note)
    return {version:install(prior),note}
  })
}
/** 让在制作品改用另一版，只在用户明确要求时。原操作还在进行时拒绝。 */
export async function adopt(dir:string, v:Mark) {
  recoverLock(dir)
  await withLock(dir,async () => {
    const g = readGame(dir)
    if (g.version?.id===v.id) return
    g.version = {id:v.id,commit:v.commit}
    logState(dir,g,'version')
  })
}
export const entry = (v:Mark) => join(folder(v.id),'system/cli.ts')

/** 各版本的样例结果，以及还没公开的作品各用哪一版。 */
export function overview(library:string) {
  const now = current(), games:Record<string,string[]> = {}
  for (const id of existsSync(library) ? readdirSync(library) : []) try {
    const v = readJSON<{version?:Mark}>(join(library,id,'game.json')).version
    if (v) (games[v.id] ??= []).push(id)
  } catch { /* 不是作品目录 */ }
  const ids = new Set([...(now ? [now.id] : []),...Object.keys(games),...(existsSync(root) ? readdirSync(root).filter(id => named.test(id)) : [])])
  const mine = local(), behind = mine && now ? Number(git('rev-list','--count',mine.commit+'..'+now.commit)) : 0
  // behind 是主目录落后新作所用提交的个数。落后不影响新作，只影响直接用主目录的命令。
  return {current:now?.id,commit:now && short(now),...(mine ? {local:short(mine),behind} : {}),versions:[...ids].map(id => {
    const v = read<Version>(id,'version.json') ?? (now?.id===id ? now : undefined), seen = checked(id)
    return {id,commit:v && short(v),samples:!seen ? '还没跑过' : seen.passed ? '通过' : '没通过：'+seen.problems.join('；'),games:games[id] ?? []}
  })}
}
