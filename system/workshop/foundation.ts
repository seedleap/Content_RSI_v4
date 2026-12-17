import { lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { copySource, digestSource, repo } from './files.ts'

const base = join(repo,'method/foundation/1214')

export function foundationDigest() {
  for (const name of ['INTEGRATION.md','server/rules.ts','server/capacity.test.ts','server/dev.mjs',
    'src/continuity.ts','src/RoomNotice.tsx','server/presence.ts','server/shared/pose.ts','src/presence.ts','src/SharedScene.tsx']) {
    if (!lstatSync(join(base,name),{throwIfNoEntry:false})?.isFile()) throw new Error('1214 底座缺少 '+name)
  }
  return digestSource(base)
}

export function installBase(work:string) {
  const dest=join(work,'loopit')
  if (lstatSync(dest,{throwIfNoEntry:false})) throw new Error('已有 loopit 目录，请在新的原型副本里接入')
  const temp=mkdtempSync(join(work,'.base-'))
  try {
    copySource(base,temp)
    renameSync(temp,dest)
  } finally {
    rmSync(temp,{recursive:true,force:true})
  }
}
