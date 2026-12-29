// 跟进 Loopit Creator 新版。平台换版后会拒绝旧版，所以官方一发版就装。
// 新版先放在旧版旁边，预检通过才把 current 指过去，之前的步骤都不碰正在用的那一版。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { readJSON, repo, writeJSON } from '../workshop/files.ts'
import { cleanEnv } from '../workshop/runtime.ts'
import { check } from './loopit.ts'

const source = 'seedleap/codex-agent', tag = 'loopit-toolkit-v'
const exec = promisify(execFile)
const run = (file:string, args:string[], minutes=2, env:Record<string,string>={}) =>
  exec(file,args,{env:{...cleanEnv(),...env},timeout:minutes*60*1000,maxBuffer:16*2**20})
const newer = (a:string, b:string) => a.localeCompare(b,undefined,{numeric:true})>0

// kits 放工坊用的各版，current 链接指向正在用的那一版。终端里的 loopit 命令和 Codex 插件另有一份。
export type Places = {kits:string, command:string, plugin:string}
const places = (home=homedir()):Places =>
  ({kits:join(home,'.loopit-ops/toolkits'),command:join(home,'.local/bin/loopit'),plugin:join(home,'.codex/plugins/loopit-creator')})
function versionOf(kit:string):string|undefined {
  try { return JSON.parse(readFileSync(join(kit,'build-info.json'),'utf8')).version } catch { return }
}
const installed = (at:Places) => ({current:versionOf(join(at.kits,'current')),plugin:versionOf(at.plugin)})

async function newest() {
  const {stdout} = await run('gh',['api','repos/'+source+'/releases/latest','--jq','.tag_name'])
  const version = stdout.trim().replace(tag,'')
  check(/^\d+\.\d+\.\d+$/.test(version),'没有查到 Creator 的最新版本')
  return version
}

async function precheck(kit:string) {
  const test = () => run(process.execPath,['--experimental-strip-types',join(repo,'system/tests/dock-precheck.ts'),kit],3)
    .then(() => '',e => String(e.stdout)+e.stderr)
  let failure = await test()
  // 0.2.22 及更早的版本缺这处依赖映射，补上再查一遍。
  if (failure.includes('TS2307')) {
    await run('git',['-C',kit,'apply',join(repo,'system/release/loopit-creator-dock.patch')])
    failure = await test()
  }
  const why = /\bTS\d+\b.*|Command failed: deno check|Cannot find module.*/.exec(failure.replace(/\x1b\[[0-9;]*m/g,''))?.[0]
  check(!failure,'Dock 预检没有通过'+(why ? '，'+why : ''))
}

async function prepare(kits:string, version:string) {
  const kit = join(kits,'loopit-creator-'+version)
  if (existsSync(kit)) return precheck(kit)
  const temp = mkdtempSync(join(kits,'.new-')), zip = 'loopit-creator-'+version+'.zip'
  try {
    await run('gh',['release','download',tag+version,'-R',source,'-p',zip,'-p','SHA256SUMS','-D',temp],20)
    const sum = createHash('sha256').update(readFileSync(join(temp,zip))).digest('hex')
    check(readFileSync(join(temp,'SHA256SUMS'),'utf8').split('\n').includes(sum+'  '+zip),'安装包校验不符')
    await run('unzip',['-q',join(temp,zip),'-d',temp])
    const fresh = join(temp,'loopit-creator')
    check(versionOf(fresh)===version,'安装包里的版本不符')
    await precheck(fresh)
    renameSync(fresh,kit)
  } finally { rmSync(temp,{recursive:true,force:true}) }
}

// 先建好新链接再改名换上，中途退出也不会没有可用的版本。只换链接，不动真实的文件和目录。
function point(link:string, target:string) {
  check(lstatSync(link).isSymbolicLink(),link+' 不是链接，请人工处理')
  const temp = link+'.'+process.pid
  rmSync(temp,{force:true})
  symlinkSync(target,temp)
  renameSync(temp,link)
}

export type Update = {current?:string, plugin?:string, latest:string, ready?:string, updated?:true, problem?:string}
/** 只查版本。 */
export const versions = async (at=places()):Promise<Update> => ({...installed(at),latest:await newest()})
/** 装到最新版。wait 表示队列在运行：只备好并返回 ready，由队列等在发的作品发完再切换。 */
export async function update(wait:boolean, at=places()):Promise<Update> {
  const {current,latest} = await versions(at), done = (more:Partial<Update>={}) => ({...installed(at),latest,...more})
  check(current,'没有找到工坊正在用的 Creator')
  const link = join(at.kits,'current'), kit = join(at.kits,'loopit-creator-'+latest), behind = newer(latest,current)
  if (behind) try {
    await prepare(at.kits,latest)
    if (wait) return done({ready:latest})
    point(link,kit)
    // 本机原有的安装脚本按这份记录回退，跟着写上换下来的是哪一版。
    const record = join(at.kits,'.active-version.json')
    if (existsSync(record)) writeJSON(record,{...readJSON<object>(record),current:latest,previous:current})
    // 终端里的命令原来指向工坊这几份时才一起换。
    if (lstatSync(at.command,{throwIfNoEntry:false})?.isSymbolicLink() && readlinkSync(at.command).startsWith(at.kits+sep))
      point(at.command,join(kit,'runtime/bin/launch-loopit'))
  } catch (e) { return done({problem:'Creator '+latest+' 没有装好，工坊现在用的是 '+versionOf(link)+'：'+(e as Error).message}) }
  // 用官方安装命令换 Codex 插件，它会刷新 Codex 的缓存，失败时自己退回旧版。不让它改终端里的命令。
  const plugin = versionOf(at.plugin), updated = behind ? {updated:true as const} : {}
  if (plugin && newer(latest,plugin)) try {
    await run(process.execPath,[join(link,'runtime/bin/loopit.mjs'),'install'],5,{LOOPIT_NO_AUTO_LINK:'1'})
  } catch { return done({...updated,problem:'工坊的 Creator 已是 '+versionOf(link)+'，Codex 插件没有升级成功，仍是 '+versionOf(at.plugin)}) }
  return done(updated)
}
