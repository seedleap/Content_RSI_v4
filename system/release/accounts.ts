import { randomInt } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { readJSON, sha, writeJSON } from '../workshop/files.ts'
import { check, id, regular } from './loopit.ts'

type Pool = {
  allocationMode:string
  splitAccounts:string[]
  accounts:Record<string,{id:string,enabled:boolean,loopitHome:string}>
}
type Selection = {gameId:string,accountId:string,profile:string}

function load<T>(path:string):T|undefined {
  if (!lstatSync(path,{throwIfNoEntry:false})) return
  regular(path,'正式号配置或绑定')
  try {return readJSON<T>(path)}
  catch {throw new Error('正式号配置或绑定无法解析')}
}

function officialPool(profiles:string) {
  const cfg=load<Pool>(join(homedir(),'.loopit-publisher-private/official-accounts.json'))
  check(cfg?.allocationMode==='random' && Array.isArray(cfg.splitAccounts) && cfg.accounts,'缺少正式号随机分配配置')
  const pool=cfg.splitAccounts.map(key=>{
    id(key,'正式号别名')
    const row=cfg.accounts[key]
    check(row && row.id===key,'正式号配置不匹配')
    return row
  }).filter(row=>row.enabled===true).map(row=>{
    const path=resolve(profiles,row.loopitHome||row.id)
    const home=existsSync(path)?realpathSync(path):path
    return {accountId:row.id,home,profile:sha(home)}
  })
  check(pool.length>0 && new Set(pool.map(x=>x.profile)).size===pool.length,'正式号池为空或有重复账号')
  return pool
}

function selectOfficial(profiles:string, expected?:string, alias?:string) {
  const pool=officialPool(profiles)
  const picked=expected ? pool.find(x=>x.profile===expected && (!alias||x.accountId===alias))
    : pool[randomInt(pool.length)]
  check(picked,'原正式号已停用、移除或目录变化，停止发布，不更换账号')
  regular(join(picked.home,'credentials.json'),'正式号登录文件')
  return picked
}

function explicit(key:string){
  const path=process.env[key]
  check(path && isAbsolute(path),'请明确指定 '+key+' 账号目录的绝对路径')
  const home=realpathSync(path)
  check(lstatSync(home).isDirectory(),'账号路径必须是独立目录')
  return {home,profile:sha(home)}
}

function accountPaths() {
  const env=process.env
  const custom=env.CONTENT_RSI_V4_GAMES_DIR!==undefined ||
    env.CONTENT_RSI_V4_STAGING_HOME!==undefined || env.CONTENT_RSI_V4_PROD_HOME!==undefined
  const profiles=join(homedir(),'.loopit-profiles')
  const binary=env.CONTENT_RSI_V4_LOOPIT_BIN ?? (custom ? undefined : join(homedir(),'.loopit-ops/toolkits/current/runtime/bin/launch-loopit'))
  return {profiles,custom,binary}
}

// 按 PID 查找已归属的正式项目，不随机分配账号，也不创建作品绑定。
export function recommendationAccounts() {
  const {profiles,custom,binary}=accountPaths()
  const homes=custom ? [explicit('CONTENT_RSI_V4_PROD_HOME').home] : officialPool(profiles).map(p=>p.home)
  const staging=process.env.CONTENT_RSI_V4_STAGING_HOME ?? join(profiles,'staging')
  check(!existsSync(staging) || !homes.includes(realpathSync(staging)),'测试与正式账号目录必须分开')
  return {homes,binary}
}

// 单正式号模式：按已登记的正式号别名和目录摘要定位账号，不要求测试号存在。
export function resolveOfficialAccount(accountId:string, expectedProfile?:string) {
  id(accountId,'正式号别名')
  const {profiles,custom,binary}=accountPaths()
  if(binary!==undefined){
    check(isAbsolute(binary),'CONTENT_RSI_V4_LOOPIT_BIN 必须是可执行文件的绝对路径')
    accessSync(binary,constants.X_OK)
  }
  if(custom){
    const prod={...explicit('CONTENT_RSI_V4_PROD_HOME'),accountId}
    check(!expectedProfile || prod.profile===expectedProfile,'指定的正式号与登记账号不符')
    return {prod,binary}
  }
  const pool=officialPool(profiles)
  const picked=pool.find(x=>x.accountId===accountId && (!expectedProfile || x.profile===expectedProfile))
  check(picked,'原正式号已停用、移除或目录变化，停止发布，不更换账号')
  regular(join(picked.home,'credentials.json'),'正式号登录文件')
  return {prod:picked,binary}
}

export function configureAccounts(dir:string) {
  const {profiles,custom,binary}=accountPaths()
  const folder=join(dir,'releases'), file=join(folder,'official.json')
  const entry=lstatSync(folder,{throwIfNoEntry:false})
  check(!entry||entry.isDirectory(),'发布档案目录异常')
  const gameId=basename(dir)
  const saved=load<Selection>(file)
  const prior=load<{gameId:string,profile:string}>(join(folder,'prod.json'))
  check(!saved || (saved.gameId===gameId && saved.accountId && saved.profile),'正式号绑定不完整或作品不符')
  check(!prior || (prior.gameId===gameId && prior.profile && (!saved || saved.profile===prior.profile)),'正式号与既有发布回执不符')
  const expected=saved?.profile??prior?.profile
  const staging=custom ? explicit('CONTENT_RSI_V4_STAGING_HOME') : {home:realpathSync(join(profiles,'staging')),profile:''}
  if(!custom){
    regular(join(staging.home,'credentials.json'),'测试号登录文件')
    staging.profile=sha(staging.home)
  }
  const prod=custom ? {...explicit('CONTENT_RSI_V4_PROD_HOME'),accountId:'explicit'}
    : selectOfficial(profiles,expected,saved?.accountId)
  check(!expected || prod.profile===expected,'指定的正式号与首次分配的账号不符')
  check(prod.home!==staging.home,'测试与正式账号目录必须分开')
  if(binary!==undefined){
    check(isAbsolute(binary),'CONTENT_RSI_V4_LOOPIT_BIN 必须是可执行文件的绝对路径')
    accessSync(binary,constants.X_OK)
  }
  if(!saved){
    mkdirSync(folder,{recursive:true,mode:0o700})
    writeJSON(file,{gameId,accountId:prod.accountId,profile:prod.profile})
  }
  return {staging,prod,binary}
}
