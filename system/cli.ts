import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultActor, runTurns } from './workshop/codex.ts'
import { gamePath, newGameId, recoverLock, repo, withLock } from './workshop/files.ts'
import { create, reviewLink } from './workshop/game.ts'
import { readGame, recoverSwitch, type Game } from './workshop/ledger.ts'
import { safeLine } from './workshop/runtime.ts'
import { autoRelease } from './release/automatic.ts'
import { latest, type Receipt } from './release/index.ts'

process.umask(0o077)
const root = resolve(process.env.CONTENT_RSI_V4_GAMES_DIR || join(repo, 'games'))
const help = `Content_RSI_v4 · npm run -s v4 -- <命令>
  make <公开测评链接或清单文件> [--local-only] [--id game_MMDD_NNNN]
       每行一条链接，依次制作。默认验收后公开发布到测试号和正式号。
       --local-only 仅做本地成品。--id 仅限单款新编号。
  status <编号>   查本机制作记录与两端最近回执
  play <编号>     启动本地试玩，按 Ctrl+C 停止
  publish <编号>  公开发布已验收成品或核对上次未决任务`
const log = (s:string) => console.error(safeLine(s))
const message = (e:unknown) => e instanceof SyntaxError ? '本机记录解析失败，请核对档案' :
  safeLine(e instanceof Error ? e.message : String(e)).replace(/[\r\n]+/g,' ')
const controller = new AbortController()
const { signal } = controller
for (const event of ['SIGINT','SIGTERM'] as const)
  process.once(event, () => { process.exitCode = 130; controller.abort() })

function receipt(r?:Receipt) {
  if (!r) return null
  const {status,step,projectId,taskId,digest,coverDigest,checkedAt,diagnostic} = r
  const url = status==='live' && step==='release-status' && projectId
    ? 'https://share.loopit.me/game/'+encodeURIComponent(projectId) : undefined
  return {status,step,projectId,taskId,digest,coverDigest,checkedAt,url,diagnostic}
}

// Read receipts separately from the local build. A partial release must never
// turn a good build into a failed production, or an old receipt into a new one.
function summary(dir:string, g:Game) {
  const {gameId,status,current,problem,threadId} = g
  const play = current ? 'npm run -s v4 -- play '+gameId : undefined
  const info = {gameId,status,current,threadId,repairs:g.run.repairs,problem,play}
  try {
    const staging = latest(dir,'staging'), prod = latest(dir,'prod')
    const both = [staging,prod]
    if (both.some(r => r && (r.gameId!==gameId || (r.status==='live' && (!r.taskId || !r.projectId)))))
      throw new Error('回执与当前作品不符或缺少项目、任务信息')
    if (prod && (!staging || prod.profile===staging.profile || prod.projectId===staging.projectId ||
      prod.coverDigest!==staging.coverDigest))
      throw new Error('两端账号、项目或封面记录冲突，请核对原始回执')
    const live = current && both.every(r => r?.status==='live' && r.step==='release-status'
      && r.digest===current.digest && r.runId===current.runId && r.methodId===current.methodId)
    const publication = live ? 'live' : staging || prod ? 'incomplete' : current ? 'local-only' : undefined
    return {...info,publication,releases:{staging:receipt(staging),prod:receipt(prod)}}
  } catch (e) {
    if (!signal.aborted) process.exitCode = 1
    return {...info,publication:'incomplete',problem:message(e),releases:undefined}
  }
}

// Pipes receive one JSON object per item. Interactive runs get a short result line.
function print(row:{line?:number,gameId?:string,status?:string,url?:string,reason?:string,check?:string,
  problem?:string,play?:string,publication?:string,releases?:ReturnType<typeof summary>['releases'],repairs?:number}) {
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  const {staging,prod} = row.releases ?? {}
  const result = row.reason || row.url || (row.publication==='live' ? '双号已上线' :
    row.publication==='local-only' ? '本地已验收' : row.publication==='incomplete' ? '发布未完成' : row.status)
  console.log([row.line && '['+row.line+']',row.gameId,result,
    staging && '测试号 '+staging.status,prod && '正式号 '+prod.status,prod?.url ?? staging?.url,
    row.problem,row.check,row.play].filter(Boolean).join('  '))
}

async function publish(dir:string, g:Game) {
  try {
    await autoRelease(dir,g,signal,log)
    const result = summary(dir,g)
    if (result.publication!=='live') throw new Error(result.problem || '双号回执未对应当前成品，请核对原始回执')
    return result
  } catch (e) {
    if (!signal.aborted) process.exitCode = 1
    return {...summary(dir,g),publication:'incomplete',problem:message(e)}
  }
}

function inputs(value:string) {
  if (/^[a-z][\w+.-]*:\/\//i.test(value)) return [value]
  const lines = readFileSync(value,'utf8').split(/\r?\n/).map(s=>s.trim()).filter(s=>s && !s.startsWith('#'))
  if (!lines.length) throw new Error('清单里没有测评链接')
  return lines
}

async function make(value:string, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    'local-only':{type:'boolean'}, id:{type:'string'},
  }})
  if (positionals.length) throw new Error(help)
  const links = inputs(value)
  const id = values.id
  if (id!==undefined && (links.length!==1 || !newGameId.test(id)))
    throw new Error('--id 只用于单款，格式为 game_MMDD_0001 至 game_MMDD_9999')
  mkdirSync(root,{recursive:true})
  // A second terminal must not race this list's URL check and create another copy.
  recoverLock(root)
  return withLock(root,()=>makeList(links,!!values['local-only'],id))
}

async function makeList(links:string[], localOnly:boolean, id?:string) {
  // No queue or batch database. Replaying a list must not start another public
  // release. An explicit fresh ID can be used to remake an earlier topic.
  const seen = new Map<string,string>()
  if (!id) for (const entry of readdirSync(root,{withFileTypes:true})) {
    if (!entry.isDirectory() || !newGameId.test(entry.name)) continue
    try {
      const g = readGame(join(root,entry.name))
      seen.set(g.url,g.gameId)
    } catch { log(entry.name+' 旧档案不可读，已跳过该档案的去重检查') }
  }
  for (const [i,raw] of links.entries()) {
    if (signal.aborted) break
    let game:Game|undefined
    const line = i+1
    try {
      const url = reviewLink(raw)
      const prior = seen.get(url)
      if (prior) {
        print({line,gameId:prior,status:'skipped',reason:'重复链接',check:'npm run -s v4 -- status '+prior})
        continue
      }
      const g = create(root,url,defaultActor,{id})
      game = g
      const {gameId} = g
      seen.set(url,gameId)
      const dir = gamePath(root,gameId)
      log('['+line+'/'+links.length+'] '+gameId)
      const result = await withLock(dir,async () => {
        const ready = await runTurns(dir,g,signal,log)
        return localOnly ? summary(dir,ready) : publish(dir,ready)
      })
      print({line,...result})
    } catch (e) {
      if (!signal.aborted) process.exitCode = 1
      print({line,gameId:game?.gameId,status:game?.status==='blocked'?'blocked':'failed',repairs:game?.run.repairs,problem:message(e)})
    }
  }
}

async function main([command,value,...args]:string[]) {
  if (!command || ['help','--help','-h'].includes(command)) return console.log(help)
  if (!value || value.startsWith('-')) throw new Error(help)
  if (command==='make') return make(value,args)
  if (args.length || !['status','play','publish'].includes(command)) throw new Error(help)
  const dir = gamePath(root,value)
  if (command==='status') return print(summary(dir,readGame(dir)))
  if (command==='play') {
    const {preview} = await import('./workshop/preview.ts')
    const server = await preview(dir,'current',signal)
    signal.addEventListener('abort',()=>void server.close(),{once:true})
    return print({gameId:value,url:server.url})
  }
  recoverLock(dir)
  await withLock(dir,async () => {
    recoverSwitch(dir)
    print(await publish(dir,readGame(dir)))
  })
}

main(process.argv.slice(2)).catch(e=>{
  if (!signal.aborted) process.exitCode = 1
  log(message(e))
})
