import { spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { readJSON, sha, writeJSON } from '../workshop/files.ts'
import { check, id, regular } from './loopit.ts'

type Pool = {
  allocationMode:string
  splitAccounts:string[]
  accounts:Record<string,{id:string,enabled:boolean,loopitHome:string,env?:string,uid?:string,keyId?:string}>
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
    return {accountId:row.id,home,profile:sha(home),path,env:row.env,uid:row.uid,keyId:row.keyId}
  })
  check(new Set(pool.map(x=>x.profile)).size===pool.length,'正式号池有重复账号')
  return pool
}

function selectOfficial(profiles:string, expected?:string, alias?:string) {
  const pool=officialPool(profiles)
  check(pool.length,'正式号池为空')
  const picked=expected ? pool.find(x=>x.profile===expected && (!alias||x.accountId===alias))
    : pool[randomInt(pool.length)]
  check(picked,'原正式号已停用、移除或目录变化，停止发布，不更换账号')
  regular(join(picked.home,'credentials.json'),'正式号登录文件')
  return picked
}

// 单作指定 UID 时，开工前和发布时都从启用池中精确核对，不能退回随机分配。
export function requestedOfficial(uid:string) {
  check(typeof uid==='string' && /^[0-9]+$/.test(uid),'--prod-uid 需要纯数字 UID')
  const {profiles,custom}=accountPaths()
  check(!custom,'自定义游戏库或账号目录不能使用 --prod-uid')
  const matches=officialPool(profiles).filter(p=>p.uid===uid)
  check(matches.length===1 && matches[0].env==='prod','指定 UID 未匹配唯一启用的正式号，不随机分配')
  const picked=matches[0]
  regular(join(picked.home,'credentials.json'),'指定正式号登录文件')
  return picked
}

// 改版查态只接受原绑定，从与首次分配相同的启用池重新核对，不另列名单。
export function boundOfficial(alias:string,profile:string,binary:string|undefined) {
  const {profiles,custom}=accountPaths()
  const current=realpathSync(defaultBinary())
  check(!custom && binary && realpathSync(binary)===current,'正式查态工具不符')
  const picked=selectOfficial(profiles,profile,alias)
  const staging=join(profiles,'staging')
  check(picked.accountId===alias && picked.profile===profile && picked.env==='prod' &&
    lstatSync(picked.path).isDirectory() && !/staging|stage|test|sandbox|dev|qa/i.test(basename(picked.home)) &&
    (!existsSync(staging) || picked.home!==realpathSync(staging)),'正式查态账号不符')
  return {home:picked.home,keyId:picked.keyId,lib:join(dirname(current),'../dist/localkit')}
}

function explicit(key:string){
  const path=process.env[key]
  check(path && isAbsolute(path),'请明确指定 '+key+' 账号目录的绝对路径')
  const home=realpathSync(path)
  check(lstatSync(home).isDirectory(),'账号路径必须是独立目录')
  return {home,profile:sha(home)}
}

const defaultBinary=()=>join(homedir(),'.loopit-ops/toolkits/current/runtime/bin/launch-loopit')
function accountPaths() {
  const env=process.env
  const custom=env.CONTENT_RSI_V4_GAMES_DIR!==undefined ||
    env.CONTENT_RSI_V4_STAGING_HOME!==undefined || env.CONTENT_RSI_V4_PROD_HOME!==undefined
  const profiles=join(homedir(),'.loopit-profiles')
  const binary=env.CONTENT_RSI_V4_LOOPIT_BIN ?? (custom ? undefined : defaultBinary())
  return {profiles,custom,binary}
}

function executable(binary?:string) {
  if(binary===undefined)return
  check(isAbsolute(binary),'CONTENT_RSI_V4_LOOPIT_BIN 必须是可执行文件的绝对路径')
  accessSync(binary,constants.X_OK)
}

// 按 PID 查找已归属的正式项目，不随机分配账号，也不创建作品绑定。
export function recommendationAccounts() {
  const {profiles,custom,binary}=accountPaths()
  const homes=custom ? [explicit('CONTENT_RSI_V4_PROD_HOME').home] : officialPool(profiles).map(p=>p.home)
  const staging=process.env.CONTENT_RSI_V4_STAGING_HOME ?? join(profiles,'staging')
  check(!existsSync(staging) || !homes.includes(realpathSync(staging)),'测试与正式账号目录必须分开')
  return {homes,binary}
}

function stagingHome(profiles:string, custom:boolean) {
  if(custom)return explicit('CONTENT_RSI_V4_STAGING_HOME')
  const home=realpathSync(join(profiles,'staging'))
  regular(join(home,'credentials.json'),'测试号登录文件')
  return {home,profile:sha(home)}
}

// 探路用的账号，测试号和启用中的正式号都算。
export function platformAccounts() {
  const {profiles,custom,binary}=accountPaths()
  const homes=custom ? [process.env.CONTENT_RSI_V4_PROD_HOME,process.env.CONTENT_RSI_V4_STAGING_HOME]
    : [...officialPool(profiles).map(p=>p.home),join(profiles,'staging')]
  executable(binary)
  return {binary,accounts:homes.flatMap(path=>{
    if(!path || !existsSync(path))return []
    const home=realpathSync(path)
    return [{home,profile:sha(home)}]
  })}
}

// 仅测试号的作品不分配正式号，但仍要确认测试号目录不是哪个正式号。
export function stagingAccount() {
  const {profiles,custom,binary}=accountPaths()
  const staging=stagingHome(profiles,custom)
  const homes=!custom ? officialPool(profiles).map(p=>p.home)
    : process.env.CONTENT_RSI_V4_PROD_HOME===undefined ? [] : [explicit('CONTENT_RSI_V4_PROD_HOME').home]
  check(!homes.includes(staging.home),'测试与正式账号目录必须分开')
  executable(binary)
  return {staging,prod:undefined,binary}
}

export function configureAccounts(dir:string, options?:{singleProd?:boolean,prodUid?:string}) {
  const {profiles,custom,binary}=accountPaths()
  const folder=join(dir,'releases'), file=join(folder,'official.json')
  const entry=lstatSync(folder,{throwIfNoEntry:false})
  check(!entry||entry.isDirectory(),'发布档案目录异常')
  const gameId=basename(dir)
  const saved=load<Selection>(file)
  const prior=load<{gameId:string,profile:string}>(join(folder,'prod.json'))
  const hasStaging=!!lstatSync(join(folder,'staging.json'),{throwIfNoEntry:false})
  const singleProd=!!options?.singleProd && !hasStaging
  check(!saved || (saved.gameId===gameId && saved.accountId && saved.profile),'正式号绑定不完整或作品不符')
  check(!prior || (prior.gameId===gameId && prior.profile && (!saved || saved.profile===prior.profile)),'正式号与既有发布回执不符')
  const expected=saved?.profile??prior?.profile
  const prod=options?.prodUid!==undefined ? requestedOfficial(options.prodUid)
    : custom ? {...explicit('CONTENT_RSI_V4_PROD_HOME'),accountId:'explicit'}
    : selectOfficial(profiles,expected,saved?.accountId)
  check(!expected || (prod.profile===expected && (options?.prodUid===undefined || !saved || prod.accountId===saved.accountId)),'指定的正式号与首次分配的账号不符')
  const staging=singleProd ? undefined : stagingHome(profiles,custom)
  // 不发测试号时不要求它能登录，但正式号仍不能指向它的目录。
  const test=staging?.home ?? process.env.CONTENT_RSI_V4_STAGING_HOME ?? join(profiles,'staging')
  check(!existsSync(test) || prod.home!==realpathSync(test),'测试与正式账号目录必须分开')
  executable(binary)
  if(!saved){
    mkdirSync(folder,{recursive:true,mode:0o700})
    writeJSON(file,{gameId,accountId:prod.accountId,profile:prod.profile})
  }
  const {accountId,home,profile}=prod
  // 只给默认工具使用的池内正式号提供删除操作。捕获分号当时的身份，不向回执写入账号资料。
  const removeRefused=!custom && binary===defaultBinary() && 'env' in prod && prod.env==='prod' && prod.uid && prod.keyId
    ? ()=>spawnSync('python3',['-I','-B',join(import.meta.dirname,'remove_refused.py')],{
        env:{HOME:homedir(),PATH:process.env.PATH},timeout:10_000,stdio:['pipe','ignore','ignore'],
        input:JSON.stringify({id:accountId,home,uid:prod.uid,keyId:prod.keyId})
      }).status===0
    : undefined
  return {staging,prod:{accountId,home,profile,removeRefused},binary}
}
