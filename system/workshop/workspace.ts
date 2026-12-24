import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { assertDigest, repo, sha } from './files.ts'
import { logState, type Game } from './ledger.ts'

// Keep the first writer away from the repository tree and the two-turn method
// snapshot. Derive the directory from the run, never from a user-supplied path.
function location(dir:string,g:Game) {
  const base=realpathSync(tmpdir())
  for(const root of [realpathSync(repo),dirname(realpathSync(dir))]){
    if(base===root || base.startsWith(root+sep))throw new Error('首轮工作区必须位于仓库与游戏库之外，请检查临时目录')
  }
  const key=sha(realpathSync(dir)+'\n'+g.run.runId)
  return join(base,'draft-'+key,'work')
}

export function openDraft(dir:string,g:Game){
  if(g.draft || g.prototype || g.run.phase!=='create')throw new Error('首轮工作区不能重复创建')
  const work=location(dir,g)
  mkdirSync(dirname(work),{mode:0o700})
  try {
    mkdirSync(work,{mode:0o700})
    if(g.video)copyFileSync(join(dir,g.video),join(work,g.video),constants.COPYFILE_FICLONE)
  } catch(e) {
    rmSync(dirname(work),{recursive:true,force:true})
    throw e
  }
  g.draft=work
  logState(dir,g,'draft')
}

export function workPath(dir:string,g:Game){
  if(g.run.phase==='multiplayer' || g.run.phase==='integrate')return join(dir,'work')
  const work=location(dir,g)
  if(g.draft!==work || g.run.phase!=='create' ||
    !lstatSync(dirname(work),{throwIfNoEntry:false})?.isDirectory() ||
    !lstatSync(work,{throwIfNoEntry:false})?.isDirectory())
    throw new Error('首轮工作区缺失或与原记录不符，已停止，未更换工作区')
  return work
}

// Cleanup cannot invalidate a successful seal. Leave late edits or unexpected
// files outside work/ alone.
export function discardDraft(dir:string,g:Game,work:string){
  try{
    if(!g.prototype || work!==location(dir,g) || !lstatSync(dirname(work)).isDirectory())return
    assertDigest(work,g.prototype.digest)
    rmSync(work,{recursive:true})
    rmdirSync(dirname(work))
  }catch{ /* The archived copy is authoritative. Keep any remaining draft. */ }
}
