/** Trusted local QA only. Cache dependency trees, never the project or test verdicts.
 * A cache hit always produces a checked, private copy for the caller. */
import {createHash,randomUUID} from 'node:crypto'
import {constants,copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,
  readlinkSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
import {spawnSync} from 'node:child_process'
import {cleanEnv} from './runtime.ts'
import {install} from './preview.ts'

type Step='hit'|'built'|'uncached'|'shared'
type Receipt={key?:string,step:Step,ms:number}
export type DependencyReceipt={root?:Receipt,server?:Receipt}
type Installer=(dir:string, signal:AbortSignal)=>Promise<void>
const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex')
const managed='qa-dependencies-v1'
const isInside=(base:string,p:string)=>{ const r=relative(base,p);return !isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep) }

function version(manager:'pnpm'|'npm', cwd:string) {
  const win=process.platform==='win32'
  const r=spawnSync(win?'cmd.exe':manager,win?['/d','/c',manager+'.cmd','--version']:['--version'],
    {env:cleanEnv(),timeout:12000,cwd,windowsHide:true,encoding:'utf8'})
  return r.status===0 ? r.stdout.trim() : ''
}

function cacheKey(dir:string, tool:(cmd:'pnpm'|'npm')=>string) {
  const pnpm=existsSync(join(dir,'pnpm-lock.yaml'))
  const lock=pnpm?'pnpm-lock.yaml':'package-lock.json'
  if(!existsSync(join(dir,lock))||!existsSync(join(dir,'package.json'))) return
  const pkg=JSON.parse(readFileSync(join(dir,'package.json'),'utf8'))
  if(pkg.workspaces || ['.pnpmfile.cjs','pnpmfile.cjs','npm-shrinkwrap.json','.pnpmfile.mjs','.npmrc'].some(f=>existsSync(join(dir,f))))return
  const workspace=join(dir,'pnpm-workspace.yaml')
  if(existsSync(workspace)&&readFileSync(workspace,'utf8').split('\n').some(line=>line.trim().startsWith('packages:')))return
  const files:string[]=['package.json',lock]
  if(existsSync(workspace))files.push('pnpm-workspace.yaml')
  function include(rel:string){
    for(const e of readdirSync(join(dir,rel),{withFileTypes:true})){
      const p=join(rel,e.name)
      if(e.isDirectory())include(p)
      else if(e.isFile())files.push(p)
      else throw new Error('依赖物料包含链接')
    }
  }
  for(const name of ['patches','vendor'])if(existsSync(join(dir,name)))include(name)
  // Untracked local inputs or linked workspaces use the original install path.
  const linked=(value:unknown):boolean=>{
    if(typeof value==='object'&&value!==null)return Object.values(value).some(linked)
    if(typeof value!=='string')return false
    if(value.startsWith('workspace:')||value.startsWith('link:')||value.startsWith('../')||isAbsolute(value))return true
    if(!value.startsWith('file:'))return false
    const p=relative(dir,resolve(dir,value.slice(5)))
    return !p.startsWith('vendor'+sep)||!p.endsWith('.tgz')||!files.includes(p)
  }
  if(linked([pkg.dependencies,pkg.devDependencies,pkg.optionalDependencies,pkg.overrides,pkg.pnpm?.overrides]))return
  if(pnpm && Object.values(pkg.pnpm?.patchedDependencies??{}).some(v=>typeof v!=='string' || !files.includes(relative(dir,resolve(dir,v)))))return
  const manager=pnpm?'pnpm':'npm',ver=tool(manager)
  if(!ver)return
  return hash(JSON.stringify([managed,process.platform,process.arch,process.version,process.versions.modules,
    manager,ver,'frozen-ignore-scripts',files.sort().map(f=>[f,hash(readFileSync(join(dir,f)))])]))
}

// No external symlinks, no hard links between a running project and a cached tree.
// Verify contents as they are copied, without evaluating any module.
function copyTree(src:string,dest:string){
  if(realpathSync(src)!==src || !lstatSync(src).isDirectory())throw new Error('依赖目录不是普通目录')
  const h=createHash('sha256')
  function visit(sub:string){
    const to=join(dest,sub)
    mkdirSync(to,{mode:0o700})
    for(const item of readdirSync(join(src,sub),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
      const name=join(sub,item.name)
      const from=join(src,name),out=join(dest,name)
      if(item.isDirectory()){
        h.update(JSON.stringify([name,'dir']))
        visit(name)
      }else if(item.isSymbolicLink()){
        const link=readlinkSync(from)
        if(isAbsolute(link)||!isInside(src,resolve(from,'..',link))||!isInside(src,realpathSync(from)))
          throw new Error('依赖目录含外部链接')
        h.update(JSON.stringify([name,'link',link]))
        symlinkSync(link,out)
      }else if(item.isFile()){
        copyFileSync(from,out,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE)
        h.update(JSON.stringify([name,'file',lstatSync(out).mode&0o111,hash(readFileSync(out))]))
      }else throw new Error('依赖目录含特殊文件')
    }
  }
  visit('')
  return h.digest('hex')
}

function entryRoot(base:string,source:string){
  const root=resolve(base,managed)
  if(isInside(source,root))return
  let ancestor=root
  while(!existsSync(ancestor) && dirname(ancestor)!==ancestor)ancestor=dirname(ancestor)
  if(isInside(source,resolve(realpathSync(ancestor),relative(ancestor,root))))return
  mkdirSync(root,{recursive:true,mode:0o700})
  const entry=realpathSync(root), st=lstatSync(root)
  if(!st.isDirectory() || isInside(source,entry) ||
      (process.getuid && (st.uid!==process.getuid() || (st.mode & 0o077))))return
  return entry
}

export function dependencySession(source:string,signal:AbortSignal,params:{
  cache:boolean,cacheDir?:string,install?:Installer,version?:(cmd:'pnpm'|'npm')=>string
}){
  const installFn=params.install??install
  const versions=new Map<string,string>()
  function tool(cmd:'pnpm'|'npm'){
    if(!versions.has(cmd))versions.set(cmd,params.version?.(cmd)??version(cmd,homedir()))
    return versions.get(cmd)!
  }
  const cacheBase=params.cacheDir??join(homedir(),'.cache','content-rsi-v4')
  let root:string|undefined
  if(params.cache){
    try {root=entryRoot(cacheBase,realpathSync(source))} catch { /* read-only host */ }
  }
  async function prepare(dir:string,first?:string):Promise<Receipt>{
    const started=Date.now()
    let key:string|undefined
    if(root)try{key=cacheKey(dir,tool)}catch{/* unsupported layouts install normally */}
    const done=(step:Step):Receipt=>({key:key?.slice(0,16),step,ms:Date.now()-started})
    const modules=join(dir,'node_modules')
    if(lstatSync(modules,{throwIfNoEntry:false}))throw new Error('预期新的依赖副本')
    if(root&&key){
      const entry=join(root,key)
      const stage=join(dir,'.deps-'+randomUUID())
      if(existsSync(entry)){
        try{
          const receipt=join(entry,'manifest.json')
          if(realpathSync(entry)!==entry||!lstatSync(receipt).isFile())throw new Error('无效的依赖归档')
          const meta=JSON.parse(readFileSync(receipt,'utf8'))
          if(meta.key!==key||copyTree(join(entry,'modules'),stage)!==meta.digest)throw new Error('依赖摘要变化')
          renameSync(stage,modules)
          return done('hit')
        }catch{
          rmSync(stage,{recursive:true,force:true})
          // Never consume or delete an entry that failed validation.
          try{renameSync(entry,join(root,'.invalid-'+randomUUID()))}catch{}
        }
      }
    }
    signal.throwIfAborted()
    if(first&&key&&cacheKey(first,tool)===key){
      try{
        copyTree(join(first,'node_modules'),modules)
        return done('shared')
      }catch{rmSync(modules,{recursive:true,force:true})}
    }
    await installFn(dir,signal)
    signal.throwIfAborted()
    if(root&&key&&existsSync(modules)){
      let stage:string|undefined
      try{
        if(cacheKey(dir,tool)!==key)return done('uncached')
        stage=mkdtempSync(join(root,'.new-'))
        const digest=copyTree(modules,join(stage,'modules'))
        writeFileSync(join(stage,'manifest.json'),JSON.stringify({key,digest}),{flag:'wx',mode:0o600})
        renameSync(stage,join(root,key))
        stage=undefined
        return done('built')
      }catch{ /* Caching is optional. A parallel builder may have published the same entry. */ }
      finally{if(stage)rmSync(stage,{recursive:true,force:true})}
    }
    return done('uncached')
  }
  return async (project:string,first?:string):Promise<DependencyReceipt>=>{
    signal.throwIfAborted()
    const main=await prepare(project,first)
    signal.throwIfAborted()
    const server=await prepare(join(project,'server'),first?join(first,'server'):undefined)
    return {root:main,server}
  }
}
