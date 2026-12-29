import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readJSON, sha, writeJSON } from '../workshop/files.ts'
import type { Game } from '../workshop/ledger.ts'
import { heavy } from '../workshop/heavy.ts'
import type { Report } from '../workshop/runtime.ts'
import { clearance } from './guest.ts'
import { latest, type Receipt } from './index.ts'
import { readListing } from './listing.ts'
import { check, regular } from './loopit.ts'

// One cover per game. It is drawn once before the first release and then reused by
// every account it goes to, every retry and every later version until a person replaces it.
export type CoverSource = 'ai' | 'manual' | 'legacy'
export type Pin = {
  schemaVersion:1, gameId:string, digest:string, source:CoverSource, pinnedAt:string, replaces?:string, threadId?:string
}
export type Cover = {cover:Buffer, coverDigest:string}

const digestPattern = /^[a-f0-9]{64}$/
const maxCover = 10*1024*1024
const record = (dir:string, name:string) => join(dir,'releases',name)

function folder(dir:string, create=false) {
  const releases = join(dir,'releases'), covers = join(releases,'covers')
  if (create) mkdirSync(covers,{recursive:true,mode:0o700})
  for (const path of [releases,covers]) {
    const entry = lstatSync(path,{throwIfNoEntry:false})
    check(!entry || entry.isDirectory(),'封面存档路径异常')
  }
  return covers
}
// New covers carry an extension for viewing. Screenshots pinned by older releases keep the bare digest.
export function coverFile(dir:string, digest:string) {
  check(digestPattern.test(digest),'封面摘要异常')
  const base = join(folder(dir),digest)
  return lstatSync(base+'.png',{throwIfNoEntry:false}) ? base+'.png' : base
}
function load(dir:string, digest:string):Cover {
  const file = coverFile(dir,digest)
  regular(file,'已固定的封面',maxCover)
  const cover = readFileSync(file)
  check(sha(cover)===digest,'封面存档与摘要不符，停止发布，不会重新生成')
  return {cover,coverDigest:digest}
}

export function readPin(dir:string, gameId:string):Pin|undefined {
  folder(dir)
  const file = record(dir,'cover.json')
  if (!lstatSync(file,{throwIfNoEntry:false})) return
  regular(file,'封面记录',65536)
  const pin = readJSON<Pin>(file)
  check(pin?.schemaVersion===1 && pin.gameId===gameId && digestPattern.test(pin.digest) &&
    ['ai','manual','legacy'].includes(pin.source),'封面记录不完整或与作品不符，请人工核对')
  return pin
}

// The image is stored before the record. A crash in between leaves only an unused file.
function save(dir:string, gameId:string, png:Buffer|undefined, digest:string,
  fields:{source:CoverSource, replaces?:string, threadId?:string}) {
  const covers = folder(dir,true)
  if (png) {
    check(sha(png)===digest,'封面摘要异常')
    const file = join(covers,digest+'.png')
    if (!lstatSync(file,{throwIfNoEntry:false})) writeFileSync(file,png,{mode:0o600,flag:'wx'})
  }
  load(dir,digest)
  const pin:Pin = {schemaVersion:1,gameId,digest,...fields,pinnedAt:new Date().toISOString()}
  writeJSON(record(dir,'cover.json'),pin)
  appendFileSync(record(dir,'covers.jsonl'),JSON.stringify(pin)+'\n',{mode:0o600,flush:true})
  return pin
}

async function draw(dir:string, g:Game, signal:AbortSignal, log:Report) {
  check(g.current,'还没有通过验收的成品')
  const source = join(dir,'current')
  const listing = readListing(source)
  const file = join(source,'README.md')
  regular(file,'根目录 README.md',65536)
  const readme = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file))
  const {generateCover} = await import('./cover.ts')
  return generateCover(source,g.current.digest,{title:listing.title,description:listing.description,readme},signal,log,
    undefined,work => heavy(dirname(dir),signal,log,work))
}

// Called before any platform write. Never redraws a cover that was already pinned or sent.
export async function ensureCover(dir:string, g:Game, staging:Receipt|undefined, signal:AbortSignal, log:Report):Promise<Cover> {
  const pin = readPin(dir,g.gameId)
  if (pin) return load(dir,pin.digest)
  if (staging) {
    // Games released before AI covers keep the screenshot their first release used.
    check(staging.coverDigest,'首发回执缺封面摘要，请人工核对')
    const cover = load(dir,staging.coverDigest)
    save(dir,g.gameId,undefined,cover.coverDigest,{source:'legacy'})
    log('沿用首发时已固定的封面')
    return cover
  }
  const {png,threadId} = await draw(dir,g,signal,log)
  signal.throwIfAborted()
  const digest = sha(png)
  save(dir,g.gameId,png,digest,{source:'ai',threadId})
  log('已生成并固定封面 '+coverFile(dir,digest))
  return load(dir,digest)
}

// 首发前把不用联系平台的事先做完：缺未登录分享页记录的先补验，再画封面。已有封面的不动，可以反复执行。
export async function prepareCover(dir:string, g:Game, signal:AbortSignal, log:Report) {
  check(g.status==='ready' && g.current && g.run.phase==='done','只能为已验收的成品准备封面')
  const staging = latest(dir,'staging')
  check(staging || !latest(dir,'prod') || readPin(dir,g.gameId),'只有正式号的旧作沿用线上封面，需要更换时用 --redraw')
  await clearance(dir,g,join(dir,'current'),signal,log)
  await ensureCover(dir,g,staging,signal,log)
}

export type Replacement = {file:string} | {redraw:true}
// Only on an explicit request. Pending releases must be settled first, so an
// unconfirmed submission can never be resent with a different cover.
export async function replaceCover(dir:string, g:Game, choice:Replacement, signal:AbortSignal, log:Report) {
  check(g.status==='ready' && g.current && g.run.phase==='done','只能为已验收的成品更换封面')
  const staging = latest(dir,'staging'), prod = latest(dir,'prod')
  for (const r of [staging,prod]) {
    if (r) check(r.status==='live' && r.step==='release-status','有未确认的发布，请先用 publish 核对原任务，再更换封面')
  }
  const before = readPin(dir,g.gameId)?.digest ?? staging?.coverDigest
  let png:Buffer, threadId:string|undefined
  if ('file' in choice) {
    check(existsSync(choice.file),'未找到封面图片 '+choice.file)
    const file = realpathSync(choice.file)
    regular(file,'封面图片',20*1024*1024)
    const {normalizeCover} = await import('./cover.ts')
    png = await normalizeCover(readFileSync(file),signal)
  } else {
    ({png,threadId} = await draw(dir,g,signal,log))
  }
  signal.throwIfAborted()
  const digest = sha(png)
  if (digest===before) {
    log('新图与当前封面相同，未更换')
    return
  }
  save(dir,g.gameId,png,digest,{source:'file' in choice ? 'manual' : 'ai',replaces:before,threadId})
  log('已固定新封面 '+coverFile(dir,digest)+(staging && prod ? '。运行 publish 后两端按更新流程同步' : staging || prod ? '。运行 publish 后按更新流程换上' : '。首次发布时使用'))
}
