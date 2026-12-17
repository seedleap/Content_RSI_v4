import { lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { copySource, digestSource, repo } from './files.ts'

const base = join(repo,'method/foundation/1214')

export function checkFoundation(dir:string) {
  for (const name of ['INTEGRATION.md','server/rules.ts','server/capacity.test.ts','server/dev.mjs',
    'src/continuity.ts','src/prejoinPractice.ts','src/RoomNotice.tsx','src/startupTiming.ts',
    'server/presence.ts','server/shared/pose.ts','src/presence.ts',
    'server/cloudSave.ts','backend/src/handler.ts','backend/dock.indexes.json']) {
    if (!lstatSync(join(dir,name),{throwIfNoEntry:false})?.isFile()) throw new Error('1214 底座缺少 '+name)
  }
}

export function foundationDigest() {
  checkFoundation(base)
  if (!lstatSync(join(base,'src/SharedScene.tsx'),{throwIfNoEntry:false})?.isFile())
    throw new Error('1214 底座缺少 src/SharedScene.tsx')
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
