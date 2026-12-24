import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { copySource, digestSource, repo, sha } from './files.ts'
import { hasPublishedFoundation } from './publishedFoundation.ts'

const base = join(repo,'method/foundation/1214')

export function checkFoundation(dir:string) {
  for (const name of ['INTEGRATION.md','server/rules.ts','server/dev.mjs',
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
  'server/game.ts','server/presence.ts','server/cloudSave.ts','server/cloudSave.test.ts',
  'server/dev.mjs','server/room/dock.ts','server/room/foundation.ts','server/room/persist.ts','server/shared/pose.ts',
  'backend/src/handler.ts','backend/dock.indexes.json','scripts/check-workshop.mjs',
]
const fingerprint = (dir:string, name:string) => {
  const file = join(dir,name)
  return lstatSync(file,{throwIfNoEntry:false})?.isFile() ? sha(readFileSync(file)) : undefined
}
const changedPinned = (dir:string, reference=base) => pinnedFiles.filter(name => fingerprint(dir,name) !== fingerprint(reference,name))
// 10f83fa（SDK retry 更新前）的完整 1214 固定文件集合。只在改版时接受已经核过
// 正式回执和源码摘要的 current；按整套匹配，不能逐文件混用两个底座。
const beforeSdkRetry='40ab382efd9376b9f01a8c55ee12d10ccdb4537a1dbe58789668cf04a04c85c3'
// 7b112c1（对方移动改为底座回放前）的完整固定文件集合，用法同上。
const beforePoseTrack='6595a544cfe67beffaa4210bb29827d7128b76c6e6cd7ba8a35b82241d9caafe'
// 2bc4c74（试玩转正式改为不重建场景前）的完整固定文件集合，用法同上。
const beforeOneScene='e7088dccc01be5bcfe00d73a9b63a270172ad128a4d88c174cb30aa16a782992'
// 3203619（读写档失败改为在房期间一直重试前）的完整固定文件集合，用法同上。
const beforeSaveRetry='8398c594a7f7652e2ad889f0ea1d8c3de7efd4b1b6c9c9554f79efaf8bd13147'
const previousEvents='9325b62e71ff8e28e15b9bf13900ec5a7563903dd076ef320535cebac01db88f'
const positiveOnly='77c075507ad9a0892ba2aaca535f3a012cf940cf47e8e911e5be025fa5116627'
const pairedRoom='119d39e3a9b5f1d854648782e87e2e23543715215ba34e5b4a172d0bd6ba4f32'
const priorEvents=[previousEvents,positiveOnly,pairedRoom]
const older=(hash?:string)=>!!hash && priorEvents.includes(hash)
const events='src/events.ts'
function forward(from:string, to:string) {
  const i=priorEvents.indexOf(fingerprint(from,events)??'')
  const target=fingerprint(to,events)
  return i>=0 && !!target && (target===fingerprint(base,events) || priorEvents.indexOf(target)>i)
}
// Only the known events file can be upgraded on a previously signed full foundation.
function revisionReference(current?:string) {
  if(!current)return base
  const hash=fingerprint(current,events)
  if(!older(hash) && hash!==fingerprint(base,events))return base
  const digest=sha(JSON.stringify(pinnedFiles.map(name=>[name,name===events?previousEvents:fingerprint(current,name)])))
  return [beforeSdkRetry,beforePoseTrack,beforeOneScene,beforeSaveRetry].includes(digest) || changedPinned(current).every(n=>n===events) ? current : base
}
export function upgradeOutcomeEvents(work:string, file=events) {
  if(older(fingerprint(work,file)))copyFileSync(join(base,events),join(work,file))
}
// Called only while creating a fresh revision of the verified current source.
// Restores, imported services and already open candidates keep their exact pins.
export function upgradeRevisionEvents(work:string,current:string) {
  if (older(fingerprint(current,events)) && revisionReference(current)===current &&
      !changedPinned(work,current).length) upgradeOutcomeEvents(work)
}
// Only selects which signed archive to compare against. Never accepts a loose events.ts replacement.
export function previousEventSet(work:string,current:string){
  return forward(work,current) &&
    revisionReference(current)===current && changedPinned(work,current).every(name=>name===events)
}
export function assertPinned(dir:string, current?:string) {
  const ref=revisionReference(current)
  // Some imported releases have an independently verified service implementation.
  // Keep the standard client, workshop and dev server pins. Never assemble a base
  // out of individual historical files or carry the event upgrade into this path.
  if (current && current!==base && ref===base) {
    const diff=changedPinned(current)
    const services=(name:string)=>name.startsWith('backend/') ||
      (name.startsWith('server/') && name!=='server/dev.mjs')
    if (diff.some(services) && diff.every(n=>services(n) || (n===events && older(fingerprint(current,n))))) {
      const changed=pinnedFiles.filter(n=>!fingerprint(current,n) || fingerprint(dir,n)!==fingerprint(current,n))
      if(changed.length)throw new Error('1214 底座缺少或改动了 '+changed.join('、')+'。请核对原签收版本')
      if (!hasPublishedFoundation(current,dir))throw new Error('1214 底座缺少或改动了 '+diff.join('、')+'。历史签收、回拉记录或服务文件未通过核验')
      return
    }
  }
  const changed = changedPinned(dir,ref).filter(n=>!(n===events && ref===current && forward(ref,dir)))
  if (changed.length) throw new Error('1214 底座缺少或改动了 '+changed.join('、')+'。这些文件须与底座原版一致，本作改动请写在 Game.tsx、view.ts、rules.ts 等玩法文件中')
}
// 验收前由工坊把改动过的固定文件放回原版，再照常验收，不单独占用返修。
// 只沿真实目录逐级进入，原位置的软链接或目录只删除该项，不会写到副本以外。
export function restorePinned(dir:string) {
  if (!lstatSync(dir).isDirectory()) throw new Error('工作副本不是普通目录')
  const changed = changedPinned(dir)
  for (const name of changed) {
    let folder = dir
    for (const part of dirname(name).split('/')) {
      folder = join(folder,part)
      const entry = lstatSync(folder,{throwIfNoEntry:false})
      if (!entry) mkdirSync(folder)
      else if (!entry.isDirectory()) throw new Error('底座目录 '+dirname(name)+' 被替换为文件或软链接')
    }
    rmSync(join(dir,name),{recursive:true,force:true})
    copyFileSync(join(base,name),join(dir,name))
  }
  assertPinned(dir)
  return changed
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
