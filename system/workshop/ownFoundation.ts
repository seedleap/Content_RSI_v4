// 每款作品第一次装入底座时自存一份，之后的比对、复原、验收和续作都只认这一份。
// 主目录更新底座只影响还没装过底座的作品，不影响在制作品。
import { lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { copySource, digestSource, writeJSON } from './files.ts'
import { base, foundationDigest } from './foundation.ts'
import { knownFoundation, readMethod, type Game } from './ledger.ts'
import { SetupError } from './runtime.ts'

const place = (dir:string) => join(dir,'foundation')
// 分步作品到接入才装底座，一步到位的作品开草稿时就装。
const installed = (g:Game) => g.run.phase!=='create' || (!!g.merged && !!(g.draft || g.prototype))

// 本作该用的底座，只读。自存之前就装好底座的旧作没有记录，仍须与建档时一致或已登记兼容。
export function foundationFor(dir:string, g:Game) {
  if (g.foundation) {
    const own = place(dir)
    if (!lstatSync(own,{throwIfNoEntry:false})?.isDirectory() || digestSource(own)!==g.foundation)
      throw new SetupError('本作自存的底座缺失或有改动，请核对 '+own)
    return own
  }
  if (installed(g) && !knownFoundation(readMethod(dir,g.run.methodId).foundationHash))
    throw new SetupError('1214 底座已变化，本作装的是旧底座且没有自存，请核对原任务')
  return base
}

// 装入或验收前调用，须持有写锁。先存好并记入档案，再由调用方装进作品。没有记录的残留没有作品用过，直接换掉。
export function keepFoundation(dir:string, g:Game) {
  const from = foundationFor(dir,g)
  if (g.foundation) return from
  const digest = foundationDigest(), own = place(dir), temp = mkdtempSync(join(dir,'.foundation-'))
  try {
    copySource(from,temp)
    // 主目录可能正在更新，新旧文件混在一起的不能用。
    if (digestSource(temp)!==digest || foundationDigest()!==digest)
      throw new SetupError('保存底座时主目录正在更新，请稍后用 resume 续作')
    rmSync(own,{recursive:true,force:true})
    renameSync(temp,own)
  } finally { rmSync(temp,{recursive:true,force:true}) }
  g.foundation = digest
  writeJSON(join(dir,'game.json'),g)
  return own
}
