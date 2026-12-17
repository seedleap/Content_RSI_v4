import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { copySource, digestSource, repo, sha } from './files.ts'

const base = join(repo,'method/foundation/1214')

export function checkFoundation(dir:string) {
  for (const name of ['INTEGRATION.md','server/rules.ts','server/capacity.test.ts','server/dev.mjs',
    'src/continuity.ts','src/prejoinPractice.ts','src/RoomNotice.tsx','src/startupTiming.ts',
    'server/presence.ts','server/shared/pose.ts','src/presence.ts',
    'server/cloudSave.ts','backend/src/handler.ts','backend/dock.indexes.json']) {
    if (!lstatSync(join(dir,name),{throwIfNoEntry:false})?.isFile()) throw new Error('1214 底座缺少 '+name)
  }
}

// INTEGRATION.md 要求保留的底座实现：埋点、连接与回座、同房展示、云存档和工坊检查。
// 作品只改玩法文件，这些文件必须与底座逐字节一致。
export const pinnedFiles = [
  'src/events.ts','src/useSession.ts','src/startupTiming.ts','src/trial-schema.ts','src/room-digest.ts',
  'src/continuity.ts','src/prejoinPractice.ts','src/RoomNotice.tsx','src/presence.ts',
  'src/room/dockSandbox.ts','src/room/gameRoom.ts','src/room/gameSession.ts','src/room/managedSession.ts',
  'src/room/roomConnection.ts','src/room/useGameRoom.ts',
  'server/game.ts','server/presence.ts','server/cloudSave.ts','server/cloudSave.test.ts','server/capacity.test.ts',
  'server/dev.mjs','server/room/dock.ts','server/room/foundation.ts','server/room/persist.ts','server/shared/pose.ts',
  'backend/src/handler.ts','backend/dock.indexes.json','scripts/check-workshop.mjs',
]
const fingerprint = (dir:string, name:string) => {
  const file = join(dir,name)
  return lstatSync(file,{throwIfNoEntry:false})?.isFile() ? sha(readFileSync(file)) : undefined
}
export class PinnedFileError extends Error {
  files:string[]
  constructor(files:string[]) {
    super('1214 底座缺少或改动了 '+files.join('、')+'。这些文件须与底座原版一致，本作改动请写在 Game.tsx、view.ts、rules.ts 等玩法文件中')
    this.files = files
  }
}
export function assertPinned(dir:string) {
  const changed = pinnedFiles.filter(name => fingerprint(dir,name) !== fingerprint(base,name))
  if (changed.length) throw new PinnedFileError(changed)
}
// 返修前由工坊放回原版，原会话再把本作改动移到玩法文件。
export function restorePinned(dir:string, files:string[]) {
  const restored = files.filter(name => pinnedFiles.includes(name))
  for (const name of restored) {
    mkdirSync(dirname(join(dir,name)),{recursive:true})
    copyFileSync(join(base,name),join(dir,name))
  }
  assertPinned(dir)
  return restored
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
