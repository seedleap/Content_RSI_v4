// npm run v4 的入口，只决定这条命令用哪一版工坊，其余交给那一版的 cli.ts。
// 新作用 GitHub main 上通过固定样例的最新一版，建档后一直用到公开。没有记录版本的旧作和不属于某款作品的命令用主目录现行代码。
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gamePath, home, readJSON } from './workshop/files.ts'
import { safeLine } from './workshop/runtime.ts'
import { adopt, entry, install, overview, ready, versionKey } from './version.ts'

const library = resolve(process.env.CONTENT_RSI_V4_GAMES_DIR || join(home,'games'))
const key = versionKey
const log = (text:string) => console.error(safeLine(text))
// 一款作品从续作到公开的命令。改版、推荐、标签在公开之后，始终用现行代码。
const own = ['status','wait','play','publish','resume','check','cover','restore']
const upgradable = ['resume','check','publish']

async function route(args:string[]):Promise<string|undefined> {
  const [command,value,...rest] = args, latest = args.indexOf('--latest')
  if (command==='version') {
    if (args.length>2 || (value!==undefined && value!=='--check')) throw new Error('version 只接受 --check')
    if (value) { const r = await ready(library,log,true); if (r?.note) process.exitCode = 1 }
    console.log(JSON.stringify(overview(library),null,process.stdout.isTTY ? 2 : undefined))
    return ''
  }
  if (command==='queue' && ((value==='add' && rest.length) || (value==='retry' && latest>0))) {
    // 同一次加入的整批固定用同一版，排在后面的开工再晚也不变。
    const r = await ready(library,log)
    if (r) process.env[key] = r.version.id+':'+r.version.commit
    return
  }
  if (!value || value.startsWith('-')) return
  if (command==='make') {
    const given = process.env[key]?.split(':')
    if (given) return entry(install({id:given[0],commit:given[1]}))
    const r = await ready(library,log)
    return r && entry(r.version)
  }
  if (!own.includes(command)) return
  const dir = gamePath(library,value)
  if (latest>0) {
    if (!upgradable.includes(command)) throw new Error('--latest 只用于 '+upgradable.join('、')+' 和 queue retry')
    args.splice(latest,1)
    const r = await ready(library,log)
    if (r) await adopt(dir,r.version)
  }
  const version = readJSON<{version?:{id:string,commit:string}}>(join(dir,'game.json')).version
  const target = version && entry(install(version))
  // 较早固定版本的 cli 不认识 --fresh-session，退回现行代码执行换会话续作，仍沿用本作的方法与自存底座。
  if (target && command==='resume' && args.includes('--fresh-session') && !readFileSync(target,'utf8').includes('--fresh-session')) return
  return target
}

const args = process.argv.slice(2)
try {
  const target = await route(args)
  if (target===undefined) {
    process.argv = [...process.argv.slice(0,2),...args]
    await import('./cli.ts')
  } else if (target) {
    const {[key]:_, ...env} = process.env
    const child = spawn(process.execPath,[...process.execArgv,target,...args],{stdio:'inherit',env,windowsHide:true})
    const abort = new AbortController()
    let running = true
    // Ctrl+C 和关终端由系统直接发给整组，这里只等它收尾。单独发来的 TERM 转交过去。
    for (const event of ['SIGINT','SIGHUP'] as const) process.on(event,() => { if (!running) abort.abort() })
    process.on('SIGTERM',() => { if (running) child.kill('SIGTERM'); else abort.abort() })
    const ended = await new Promise<{code:number|null, signal:NodeJS.Signals|null}>((ok,fail) => {
      child.once('error',fail)
      child.once('close',(code,signal) => ok({code,signal}))
    })
    running = false
    // 被信号结束的照样以同一信号结束，调用方看到的和直接运行一样。
    if (ended.signal) {
      process.removeAllListeners(ended.signal)
      process.kill(process.pid,ended.signal)
      await new Promise(() => setTimeout(() => {},1000))
    }
    // 较早固定版本的推荐客户端会拒绝含历史测试号的远端名单。正式版已公开但未记推荐回执时，用现行客户端补齐。
    if (args[0]==='publish' && ended.code===0) {
      try {
        const dir = gamePath(library,args[1])
        const {latest} = await import('./release/index.ts')
        const r = latest(dir,'prod')
        if (r?.status==='live' && r.releaseId && !/[\\/]/.test(r.releaseId) && !existsSync(join(dir,'recommendations',r.releaseId+'.json'))) {
          const {readGame} = await import('./workshop/ledger.ts')
          if (!readGame(dir).stagingOnly) {
            const {recommend} = await import('./recommend/index.ts')
            const {vv,externalWrites} = await recommend(library,{gameId:args[1]},{apply:true},abort.signal)
            log(externalWrites ? '正式版已加入推荐名单（'+vv+' VV）' : '本版已有推荐记录，未重复申请')
          }
        }
      } catch (e) { log('作品已公开，自动推荐未完成：'+(e instanceof Error ? e.message : String(e))) }
    }
    process.exitCode = ended.code ?? 1
  }
} catch (e) {
  process.exitCode = 1
  log(e instanceof Error ? e.message : String(e))
}
