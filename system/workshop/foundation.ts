import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { copySource, digestSource, repo, sha } from './files.ts'

export const base = join(repo,'method/foundation/1214')

export function checkFoundation(dir:string) {
  for (const name of ['INTEGRATION.md','server/rules.ts','server/dev.mjs',
    'src/continuity.ts','src/prejoinPractice.ts','src/RoomNotice.tsx','src/startupTiming.ts',
    'server/presence.ts','server/shared/pose.ts','src/presence.ts',
    'server/cloudSave.ts','server/commerce.ts','src/commerce.ts','src/dock/index.ts',
    'backend/src/handler.ts','backend/src/extend.ts','backend/src/commerce.ts','backend/dock.indexes.json']) {
    if (!lstatSync(join(dir,name),{throwIfNoEntry:false})?.isFile()) throw new Error('1214 底座缺少 '+name)
  }
}

// INTEGRATION.md 要求保留的底座实现：埋点、连接与回座、同房展示、云存档和工坊检查。
// 作品只改玩法文件，这些文件必须与底座逐字节一致。
export const pinnedFiles = [
  'src/events.ts','src/useSession.ts','src/startupTiming.ts','src/trial-schema.ts','src/room-digest.ts',
  'src/continuity.ts','src/prejoinPractice.ts','src/RoomNotice.tsx','src/presence.ts','src/guestRoom.ts',
  'src/locale.ts','src/baseCopy.ts',
  'src/room/dockSandbox.ts','src/room/gameRoom.ts','src/room/gameSession.ts','src/room/managedSession.ts',
  'src/room/roomConnection.ts','src/room/useGameRoom.ts',
  'server/game.ts','server/presence.ts','server/cloudSave.ts','server/cloudSave.test.ts',
  'server/dev.mjs','server/room/dock.ts','server/room/foundation.ts','server/room/persist.ts','server/shared/pose.ts',
  'backend/src/handler.ts','backend/dock.indexes.json','scripts/check-workshop.mjs',
  // 内购。没开启的作品不引用这些文件，成品不变。
  'src/dock/index.ts','src/dock/bootstrap.ts','src/commerce.ts','server/commerce.ts','server/shared/purchases.ts','server/localDock.mjs',
  'backend/src/commerce.ts','scripts/commerce.mjs','qa/suites/shop.mjs',
]
// 固定文件会引用、但内容归作品的文件。旧底座的副本里没有，验收前补上底座默认版，已有的不动。
const ownedFiles = ['backend/src/extend.ts']
const fingerprint = (dir:string, name:string) => {
  const file = join(dir,name)
  return lstatSync(file,{throwIfNoEntry:false})?.isFile() ? sha(readFileSync(file)) : undefined
}
const changedPinned = (dir:string, reference=base) => pinnedFiles.filter(name => fingerprint(dir,name) !== fingerprint(reference,name))
const events='src/events.ts'
const priorEvents=[
  'a13a75b9834a5860ad160d05889be0dd386035ec3d487528cceda7b3179dfc4a',
  '9325b62e71ff8e28e15b9bf13900ec5a7563903dd076ef320535cebac01db88f',
  '77c075507ad9a0892ba2aaca535f3a012cf940cf47e8e911e5be025fa5116627',
  '10e423d6d534aa701014f7a4dd455403401676a1e6b56d0aa4f12587a1c02851',
]
// 已签收作品里仍在用的旧版。基于这些作品新建改版时换成现行版，其余固定文件不动。
// 一组文件互相配合，全是登记过的旧版才整组换。购买页引用底座文案，更早的作品没有文案文件，换不了。
const upgrades:{name:string,files:Record<string,readonly string[]>}[]=[
  {name:'通用埋点',files:{[events]:priorEvents}},
  {name:'购买',files:{
    'src/commerce.ts':[
      '90159472b2bfe8b13c4aa47c2f948b2997401aabbfd45c087d4675cc05aff5bb',
      '68fcfe550c0ee0a0cf818dc95fdfa1a2ca22b8aef9a3e5a3e3239c1eaa249746',
      'ca9a5790cd2709996e7e0359f8253e9371d57fc6b4fba14666ba7c3a44eb517c',
    ],
    'src/baseCopy.ts':['cb7d01b9a69dd8b5706e51f222fed064fc95a4cf425cd4c7876d9ae03bc8c67c','2889c1cd3a5f93a7b8da10710c770424c54eafde743a0cdc624b595f1cd86776'],
  }},
]
const outdated=(dir:string)=>upgrades.filter(({files})=>
  Object.entries(files).every(([file,prior])=>prior.includes(fingerprint(dir,file)??'')))
export function upgradeEvents(work:string,file=events) {
  if(!priorEvents.includes(fingerprint(work,file)??''))return false
  copyFileSync(join(base,events),join(work,file))
  return true
}
/** 返回换过的是哪几组。 */
export function upgradeSigned(work:string) {
  const due=outdated(work)
  for(const {files} of due)for(const file of Object.keys(files))copyFileSync(join(base,file),join(work,file))
  return due.map(group=>group.name)
}
// 固定文件整套与现行底座一致，或整套与 signed 一致，不能逐个文件混用。signed 是调用方已核对过的来源：
// 新作是本作自存的底座，改版是已核对摘要和公开回执的签收快照。快照里登记过的旧版可以整组换成现行版。
export function assertPinned(dir:string, signed?:string) {
  let changed=changedPinned(dir)
  if(signed && changed.length){
    const upgraded=outdated(signed).map(group=>Object.keys(group.files)).filter(files=>!files.some(name=>changed.includes(name))).flat()
    const rest=changedPinned(dir,signed).filter(name=>!upgraded.includes(name))
    if(rest.length<changed.length)changed=rest
  }
  // 现行后端入口会引用这些文件，缺了要到部署时才报错。沿用旧版整套的作品不引用。
  else if(!changed.length){
    const lost=ownedFiles.filter(name=>!fingerprint(dir,name))
    if(lost.length)throw new Error('缺少 '+lost.join('、')+'，请从底座放回默认版')
  }
  if (changed.length) throw new Error('1214 底座缺少或改动了 '+changed.join('、')+'。这些文件须与底座原版一致，本作改动请写在 Game.tsx、view.ts、rules.ts 等玩法文件中')
}
// 验收前由工坊把改动过的固定文件放回原版，再照常验收，不单独占用返修。
// 只沿真实目录逐级进入，原位置的软链接或目录只删除该项，不会写到副本以外。reference 是本作自存的底座，
// 它可能早于某个固定文件，没有的不复原。
export function restorePinned(dir:string, reference=base) {
  if (!lstatSync(dir).isDirectory()) throw new Error('工作副本不是普通目录')
  const available = (name:string) => fingerprint(reference,name)!==undefined
  const changed = changedPinned(dir,reference).filter(available)
  const absent = ownedFiles.filter(name=>available(name) && !lstatSync(join(dir,name),{throwIfNoEntry:false}))
  for (const name of [...changed,...absent]) {
    let folder = dir
    for (const part of dirname(name).split('/')) {
      folder = join(folder,part)
      const entry = lstatSync(folder,{throwIfNoEntry:false})
      if (!entry) mkdirSync(folder)
      else if (!entry.isDirectory()) throw new Error('底座目录 '+dirname(name)+' 被替换为文件或软链接')
    }
    rmSync(join(dir,name),{recursive:true,force:true})
    copyFileSync(join(reference,name),join(dir,name))
  }
  assertPinned(dir,reference)
  return [...changed,...absent]
}

export function foundationDigest() {
  checkFoundation(base)
  if (!lstatSync(join(base,'src/SharedScene.tsx'),{throwIfNoEntry:false})?.isFile())
    throw new Error('1214 底座缺少 src/SharedScene.tsx')
  return digestSource(base)
}

export function installBase(work:string, from=base) {
  const dest=join(work,'loopit')
  if (lstatSync(dest,{throwIfNoEntry:false})) throw new Error('已有 loopit 目录，请在新的原型副本里接入')
  const temp=mkdtempSync(join(work,'.base-'))
  try {
    copySource(from,temp)
    renameSync(temp,dest)
  } finally {
    rmSync(temp,{recursive:true,force:true})
  }
}
