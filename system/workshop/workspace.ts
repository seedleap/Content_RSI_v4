import { constants, cpSync, existsSync, lstatSync, mkdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { assertDigest, home, sha } from './files.ts'
import { logState, references, type Game } from './ledger.ts'

// 草稿放在用户目录，重启和系统清理临时文件都不会带走它。目录名不透露作品和底座。
const drafts=()=>process.env.CONTENT_RSI_V4_DRAFTS_DIR || join(process.env.HOME||homedir(),'.v4-drafts')
const real=(path:string)=>existsSync(path)?realpathSync(path):resolve(path)

// Keep the first writer away from the repository tree and the two-turn method
// snapshot. Derive the directory from the run, never from a user-supplied path.
function location(dir:string,g:Game,parent=drafts()) {
  const base=real(parent)
  for(const root of [realpathSync(home),dirname(realpathSync(dir))]){
    if(base===root || base.startsWith(root+sep))throw new Error('首轮工作区必须位于仓库与游戏库之外，请检查草稿目录')
  }
  const key=sha(realpathSync(dir)+'\n'+g.run.runId)
  return join(base,'draft-'+key,'work')
}
// 更新前开的草稿在系统临时目录，在途作品照原位置续作。
const known=(dir:string,g:Game,work?:string)=>work===location(dir,g) || work===location(dir,g,tmpdir())

// prepare 在记入档案之前放好开工前就要有的文件，中途失败时整个草稿作废。
export function openDraft(dir:string,g:Game,prepare?:(work:string)=>void){
  if(g.draft || g.prototype || g.run.phase!=='create')throw new Error('首轮工作区不能重复创建')
  mkdirSync(drafts(),{recursive:true,mode:0o700})
  const work=location(dir,g)
  mkdirSync(dirname(work),{mode:0o700})
  try {
    mkdirSync(work,{mode:0o700})
    for(const name of references(g))cpSync(join(dir,name),join(work,name),{recursive:true,mode:constants.COPYFILE_FICLONE})
    prepare?.(work)
  } catch(e) {
    rmSync(dirname(work),{recursive:true,force:true})
    throw e
  }
  g.draft=work
  logState(dir,g,'draft')
}

export function workPath(dir:string,g:Game){
  if(g.run.phase==='integrate')return join(dir,'work')
  const work=g.draft
  if(!work || !known(dir,g,work) || g.run.phase!=='create' ||
    !lstatSync(dirname(work),{throwIfNoEntry:false})?.isDirectory() ||
    !lstatSync(work,{throwIfNoEntry:false})?.isDirectory())
    throw new Error('首轮工作区缺失或与原记录不符，已停止，未更换工作区')
  return work
}

// Cleanup cannot invalidate a successful seal. Leave late edits or unexpected
// files outside work/ alone.
export function discardDraft(dir:string,g:Game,work:string){
  try{
    if(!g.prototype || !known(dir,g,work) || !lstatSync(dirname(work)).isDirectory())return
    assertDigest(work,g.prototype.digest)
    rmSync(work,{recursive:true})
    rmdirSync(dirname(work))
  }catch{ /* The archived copy is authoritative. Keep any remaining draft. */ }
}

// 首轮因原槽位长期限额需要换新会话重开时，清掉半截草稿目录。
export function clearDraft(dir:string,g:Game){
  const work=g.draft
  if(!work)return
  if(g.prototype || g.run.phase!=='create' || !known(dir,g,work))
    throw new Error('当前状态不能清理首轮草稿')
  rmSync(dirname(work),{recursive:true,force:true})
  delete g.draft
}
