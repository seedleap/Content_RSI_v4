import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { base, checkFoundation, pinnedFiles } from '../../system/workshop/foundation.ts'
import { readJSON, repo, sha, writeJSON } from '../../system/workshop/files.ts'
import { check, project } from '../../system/release/loopit.ts'

const stat = (path:string) => lstatSync(path,{throwIfNoEntry:false})
const stamp = 'create-base.json'
const perf = 'qa/own/perf.mjs'
const source = (file:string) => file === perf ? join(import.meta.dirname,'perf.mjs') : join(base,file)
type Snapshot = { files:Record<string,string>, fresh:boolean }

export function local(dir:string) {
  for (const path of [dir,join(dir,'.loopit'),join(dir,'.loopit/local')]) {
    if (!stat(path)) mkdirSync(path,{mode:0o700})
    check(stat(path)?.isDirectory(), '目录或链接无效 '+path)
  }
  return join(dir,'.loopit/local')
}
export function canCreate(dir:string) {
  const file=join(local(dir),stamp)
  return !!stat(file)?.isFile() && readJSON<Snapshot>(file).fresh === true
}

// Older copies have no manifest. Recognize pristine upstream files by their Git blob
// and path. An incomplete or shallow history can only reduce automatic updates.
function previousBlobs() {
  const prefix = relative(repo,base).split(sep).join('/')+'/'
  try {
    const output=execFileSync('git',['rev-list','--objects','HEAD','--',prefix],{cwd:repo,encoding:'utf8'})
    const rows=new Set(output.split('\n'))
    return (name:string,bytes:Buffer) => {
      const data=Buffer.from(bytes.toString().replaceAll('\r\n','\n'))
      const hash=createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex')
      return rows.has(hash+' '+prefix+name)
    }
  } catch { return () => false }
}
function entries(root:string, prefix=''):string[] {
  return readdirSync(root,{withFileTypes:true}).flatMap(entry=>{
    if (/^(node_modules|dist|\.loopit|\.screenshots|\.git|\.env.*|\.npmrc|\.DS_Store|\.agents|\.claude|\.codex|\.cursor|AGENTS.*\.md|CLAUDE\.md)$/i.test(entry.name)
      || /\.(log|tsbuildinfo|key|pem)$/i.test(entry.name)) return []
    const name=prefix+entry.name
    if(entry.isDirectory())return entries(join(root,entry.name),name+'/')
    check(entry.isFile(),'底座含链接或特殊文件 '+name)
    return [name]
  })
}

function target(dir:string, name:string) {
  let path=dir
  for(const part of name.split('/').slice(0,-1)){
    path=join(path,part)
    if(stat(path))check(stat(path)?.isDirectory(),'作品目录存在链接或同名文件 '+path)
  }
  const file=join(dir,name)
  if(stat(file))check(stat(file)?.isFile(),'作品文件不是普通文件 '+file)
  return file
}

export function sync(dir:string, initial=false, accept:string[]=[]) {
  checkFoundation(base)
  check(stat(dir)?.isDirectory(),'需要游戏目录')
  if(!initial)check(['src/useSession.ts','server/rules.ts','src/Game.tsx'].every(n=>existsSync(target(dir,n))),
    '非 V4 原型请用 make 新目录 提示词 --from 原型路径')
  const file=join(local(dir),stamp)
  const prior = stat(file)?.isFile() ? readJSON<Snapshot>(file) : undefined
  const old = prior?.files ?? {}
  const historical = !initial && !prior ? previousBlobs() : () => false
  const files:Record<string,string>={}
  const repairs=new Map<string,string>()
  const updated:string[]=[], merge:string[]=[]
  const names=entries(base)
  if(!names.includes(perf)) names.push(perf)
  for(const name of names){
    const src=source(name), dest=target(dir,name)
    const bytes=stat(dest) ? readFileSync(dest) : undefined
    const current=bytes && sha(bytes)
    const next=files[name]=sha(readFileSync(src))
    // The original canvas starter was layered over the base after stamping.
    // Repair only that exact file. Author changes to the view take precedence.
    if(name==='src/view.ts' && bytes &&
        sha(bytes.toString().replaceAll('\r\n','\n'))==='81f77b7545ffce4c402e887510f06c1004d951cae7a67eb32684d104274fb7cd'){
      repairs.set(name,join(import.meta.dirname,'canvas',name))
      updated.push(name)
      continue
    }
    if(current===next || (bytes && accept.includes(name)))continue
    if(current===old[name] || (bytes && historical(name,bytes))) updated.push(name)
    else if(old[name]!==next)merge.push(name)
  }
  for(const name of accept)check(names.includes(name) && existsSync(target(dir,name)),'请提供已合并的相对文件名 '+name)
  // Do not silently replace a locally customized member of a tightly coupled RoomKit.
  if(merge.some(n=>pinnedFiles.includes(n))){
    for(const name of updated.filter(n=>pinnedFiles.includes(n))){
      updated.splice(updated.indexOf(name),1)
      merge.push(name)
    }
  }
  for(const name of updated) {
    const dest=target(dir,name)
    mkdirSync(dirname(dest),{recursive:true})
    writeFileSync(dest,readFileSync(repairs.get(name) ?? source(name)),{flag:stat(dest)?'w':'wx'})
  }
  // Keep the last accepted ancestor of each conflict until it has actually been resolved.
  for(const name of merge) {
    if(old[name])files[name]=old[name]
    else delete files[name]
  }
  writeJSON(file,{files,fresh:initial || prior?.fresh===true})
  return {workspace:dir, foundation:base, updated, merge, retired:Object.keys(old).filter(n=>!names.includes(n)),
    guide:join(dir,'INTEGRATION.md')}
}

export function make(dir:string, prompt:string, from?:string, canvas=false) {
  check(prompt.trim() || from,'需要创意、视频或原型')
  if(from)check(stat(from)?.isDirectory() || stat(from)?.isFile(),'原型路径无效')
  if(!stat(dir)) mkdirSync(dir,{recursive:true})
  check(stat(dir)?.isDirectory() && !readdirSync(dir).length,'请选空目录。已有原型用 --from，已有 V4 工程用 sync')
  const src=from && (stat(from)?.isDirectory()?from:dirname(from))
  const binding=src && join(src,'.loopit/local/project.json')
  if(src && binding && stat(binding)){
    check(stat(binding)?.isFile() && !existsSync(join(src,'.loopit/local/delivery.json')),'原项目有交付在途或绑定无效')
    project(src)
    copyFileSync(binding,join(local(dir),'project.json'))
  }
  const {updated,...result}=sync(dir,true)
  // A working example is a starting point for the author's own gameplay files.
  // Keep the stock base hashes so sync preserves the game after it is edited.
  if(canvas){
    const example=join(import.meta.dirname,'canvas')
    for(const name of entries(example))copyFileSync(join(example,name),target(dir,name))
  }
  writeJSON(join(local(dir),'brief.json'),{prompt,from})
  return {...result, installed:updated.length, prompt, from, canvas,
    edit:['src/Game.tsx','src/view.ts','server/shared/protocol.ts','server/rules.ts']}
}
