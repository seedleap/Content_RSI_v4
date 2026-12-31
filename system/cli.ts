import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { gamePath, home, newGameId, recoverLock, withLock } from './workshop/files.ts'
import { create, localVideo, reviewLink, type Reference } from './workshop/game.ts'
import { endLocalMake, evidenceOf, heldReason, logState, readGame, recoverSwitch, type Game } from './workshop/ledger.ts'
import { isKind, judge, kindName } from './workshop/kind.ts'
import { finished, productionActor, resumeCheck, runTurns } from './workshop/produce.ts'
import { background, forgetBackground, noteBackground, progress, stopping, writer, type Background } from './workshop/progress.ts'
import { canResume, resumePoint, resumeTurns } from './workshop/resume.ts'
import { installedRoomCheck } from './workshop/roomCheck.ts'
import { restoreSnapshot, snapshots } from './workshop/snapshot.ts'
import { safeLine } from './workshop/runtime.ts'
import { requestedOfficial } from './release/accounts.ts'
import { autoRelease } from './release/automatic.ts'
import { latest, type Receipt } from './release/index.ts'
import { update, versions } from './release/creator.ts'
import { coverFile, prepareCover, readPin, replaceCover } from './release/pin.ts'
import { nextStep } from './release/recovery.ts'
import { allowProd, keepToStaging } from './release/scope.ts'
import { launchPaths, refreshCatalog } from './trial.ts'
import { noRevision, revise } from './revision.ts'
import { shopPrices } from './workshop/shop.ts'
import { recommend, recommendPublished } from './recommend/index.ts'
import { autoTag, configureTag, queryTag, submitTag, tagOf, tagSettings } from './recommend/tag.ts'
import { defaultPublish, queue } from './queue/index.ts'
import { ceiling } from './queue/ramp.ts'
import { inputOf, material, obtain } from './material/index.ts'
import { openMaterials } from './material/store.ts'
import { settled, tidy } from './workshop/tidy.ts'
import { browserDown, downloadReview, playReview, probeReview } from './review/client.ts'
import { login, loginPage } from './review/login.ts'
import { board } from './board/index.ts'
import { steward } from './steward/index.ts'

process.umask(0o077)
const root = resolve(process.env.CONTENT_RSI_V4_GAMES_DIR || join(home, 'games'))
const help = `Content_RSI_v4 · npm run -s v4 -- <命令>
  正式号确认公开后自动申请 500 VV 推荐，含批量发布和改版。仅测试号不申请。
  make <公开测评链接、素材编号或本地视频路径> [--local-only | --staging-only] [--blind | --no-blind] [--prod-uid UID] [--play-hours 小时数] [--id game_MMDD_NNNN] [--card 首发实验草稿] [--iap | --no-iap] [--kind game | non-game] [--merged] [--no-tag] [--detach]
       做游戏分两步：先把链接备成素材，再拿备好的视频制作，制作期间不再打开视频网站。已备好的直接用，
       没备好的先取一次，没取到就停下，不新建作品。抖音只有画面，没有原视频和声音。链接可以直接粘贴手机分享文案。
       建档前另开会话看抽帧和标题，判断是游戏类还是非游戏类视频，两类各用一份首轮提示词。拿不准的按非游戏类做并标记。
       --kind 直接指定，不再判断。选择在建档时固定。--merged 只有一份提示词，不分类，两者不能同用。
       有首发实验时传 --card，接入轮（--merged 时为首轮）才注入对应实验配置。
       默认开启内购，同一轮要求做商店，商品随正式发布真实上架。--no-iap 不接内购，--iap 与默认相同。
       默认分两轮：先做原型，封存后接入底座。--merged 一步到位，首轮直接在底座上做完，不再单独接入。
       两种方式的验收、返修和发布相同。选择在建档时固定，resume 沿用。
       每次新建一款游戏，验收后默认只公开发布到一个正式号，不发测试号。
       默认不盲玩。--blind 在接入后另开新会话盲玩一次，报告交原会话自行决定是否优化。
       --no-blind 显式跳过，与默认相同。选择在建档时固定，后台制作和 resume 都沿用。
       首个核心操作未经回放证实时只做本地成品，不自动公开。
       --prod-uid 指定启用中的正式号，按 UID 精确匹配，不随机换号。不能与 --staging-only 同用。
       --play-hours 指定本作首轮提示词的游玩目标，单位为整小时，默认 1。两项均随建档固定。
       --no-tag 本作公开后不自动登记到标签队列，只在 tag --on 之后有区别。
       --local-only 仅做本地成品。--id 指定未使用的新编号。
       --staging-only 验收后只公开到测试号。选择写进作品档案，之后续作、发布和队列都沿用，
       只有 publish --prod 能转正式号。不能与 --local-only 或 --card 同用。
       --detach 建档后转入后台制作，立即返回编号、进程号和序号，之后用 wait 等待。
  revise <编号> --card 文件 | --plain | --restore | --restore-from 改版编号    准备实验、普通改版或恢复指定改版前的版本
  revise <编号> --reschedule 起点   移动未送审实验窗口并重新验收
  revise <编号> --status | --check [--publish] | --cancel | --publish
       --check 只验收。普通改版和回退用 --check --publish，验收通过后自动发布到原项目。
       实验改版单独 --check，核对本次标记后用 --publish。续发用 --publish。
  resume <编号> [--staging-only] [--fresh-session] [--latest] [--detach]
       制作中断后按原会话、原工作区和已完成阶段续作，沿用原发布模式。--detach 转入后台续作
       --fresh-session 原槽位遇长期限额时换新会话续作：未进底座清草稿重开首轮，已进底座保留工作区由新会话接手
       返修后仍未通过的作品先按当前验收复验，不通过再由原会话返修一次。每条命令最多返修一次。
       --staging-only 把还没发过正式号的作品改为仅测试号，再续作
       --latest 本作改用 GitHub main 最新的一版工坊，check 和 publish 也可用。不带时沿用建档时那一版
  wait <编号> [--after 序号] [--timeout 分钟]
       只读等待：有新的关键节点或本作的操作结束时返回，期间不输出。--after 传上次返回的序号，
       省略时从头列出。--timeout 到点仍无新节点就返回，可照原样再等
  check <编号>    按原编号复验接入完成但未签收的作品，不通过时最多由原会话返修一次。不重做，不发布
  restore <编号> [快照]
       把未签收作品的工作副本换回返修前自动留的快照，默认最近一次返修前，也可填返修次数。
       换下的副本另存为快照。只换文件，之后用 resume 续作
  status <编号>   查本机制作记录与两端最近回执
  play <编号>     启动本地试玩，按 Ctrl+C 停止
  publish <编号> [--staging-only | --prod] [--no-tag]
       公开发布已验收成品或核对上次未决任务，默认只发正式号。已发过测试号的作品两端同步，先测试号后正式号。首发前按实机画面让 AI 绘制封面并固定。
       档案标为仅测试号的只发、只核对测试号。--staging-only 把还没发过正式号的作品改为仅测试号后发布，
       --prod 解除仅测试号，发过测试号的先确认它已公开，再发正式号
  cover <编号> <图片路径|--redraw|--ensure>
       人工更换已固定的封面：指定 2:3 竖版图片，或按实机画面重新绘制。
       只换本机封面，已发布的作品再运行 publish 换上。
       --ensure 只在还没有封面时画一张并固定，不联系平台，批量队列在发布前用它
  probe <公开 HTTPS 视频链接>
       只测这一条能否观看：从头连续播放到结尾，抽查画面有效才通过，耗时约等于视频全长。
       不建档，不制作，不存素材
  download <公开 HTTPS 视频链接>
       沿用工坊浏览器的登录状态，只把这一条存成本地视频，返回文件路径。需要本机装有 yt-dlp。不建档，不制作
  material add <链接或视频>... [--file 清单] | run [素材]... [--max 条数] [--now] | status [素材]... | retry <素材>...
       做游戏的第一步，也可以单独用：把视频提前备成按时间排好的画面。能下载的存下原视频再抽取，抖音等下载不了的从头顺播边播边存，看全了才算可用。
       都取能取到的最高清晰度，最高 1080P，不行就降一档。抖音 1080P 常要先 login https://www.douyin.com/，没登录也照常取。
       run 做到每条都有结果，默认同时 4 条，没取到的隔 5、15 分钟各再试一次，--now 不等。run 和 status 可以只指定几条。
       不建档，不制作。备好的链接再 make 或加入队列时直接使用
  queue add <链接、素材编号或视频>... [--file 清单] [--local-only | --staging-only] [--blind] [--iap | --no-iap] [--kind game | non-game] [--no-tag]
       放入批量队列。分享文案和几条连在一起的链接都行，清单按行读取，# 开头的行忽略。用不了的列在 rejected，
       其余照常加入。还没做完的相同视频不重复加入。选项对整批生效。链接由队列先备成素材再制作，不占制作名额
  queue run [--detach] [--max 款数 [--now]] [--publish 款数] [--draw 款数] [--daily 款数|none] [--memory GB] [--load 负载]
       运行队列，也用来解除暂停和在重启后接着跑。每批先开 15 款，跑满三分钟仍有余量就加 3 款，吃紧就减，最多 ${ceiling} 款。
       --max 款数 --now 让当前批次立即按上限补位。已测到的制作按实际内存算，保留内存底线和负载保护。
       --publish 同时发布的款数，默认 ${defaultPublish}，最多 20。--draw 同时画封面的款数，默认 6，最多 20。--daily 每天最多发布的款数，
       默认不限，设过后用 none 取消。可用内存低于 --memory（默认 32）或负载超过 --load（默认核数）时
       不派新作，内存不够时封面和发布还各退回 2 款，负载高时发布减半。模型用量到顶时每 15 分钟、
       断网时每 5 分钟试跑一款，自动恢复。同一网站连续 3 条视频看不了时只暂缓这个网站，处理后再运行本命令会马上再试。
       发布断线或超时后改为一次发一款，连续 3 款发不出去只停发布，隔 15、30、60 分钟试发一款直到恢复，
       停发时再运行本命令会马上试发一款。设置会保存，运行中也能改
  queue pause | status | drop <条目>... | retry <条目>... [--staging-only] [--latest]
       暂停派发和发布，查看进度与待处理条目，移出条目，重试失败的条目。在途制作都不受影响。
       retry --staging-only 重试并改为仅测试号，--latest 重试并改用最新的一版工坊
  creator [update]
       查看或升级本机的 Creator。不带 update 只列出工坊、Codex 插件和官方最新的版本。update 把新版装在旧版旁边，
       预检通过才切换，两处一起升。队列运行时每 15 分钟自动做一次，这时手动 update 只备好新版，由队列等在发的作品发完再切换
  tidy [编号] [--apply]
       列出已签收作品和已结束改版里可重新安装的依赖，以及改版证据里要抽稀的连拍帧，--apply 才删除
  recommend (<编号> | --pid <PID>) [--status | --apply [--vv 500]]
       给已上线的正式版申请推荐。默认只做本机预检，--status 查询线上名单，
       --apply 实际写入推荐名单（默认 500 VV）。
  tag [--on | --off] [--api 接口路径]
       标签队列的总开关，默认关闭。打开后，之后公开的工坊作品自动把正式号 PID 登记到后台的 video 来源。
       不带参数时显示当前设置。首次打开需要用 --api 设置后台的来源名单接口路径
  tag <编号> [--status]
       单独补交一款已公开的作品，会写线上名单，不受总开关影响。--status 只查询
  version [--check]
       查看各版工坊的固定样例结果，以及还没公开的作品各用哪一版。新作和整批入队时自动取 GitHub main 的最新一版并固定下来，直到公开。
       --check 现在就取最新一版并用固定样例验收，约一分钟，没通过时退出码为 1
  login [网址]    打开工坊浏览器的窗口，人工登录 B 站等测评网站。之后制作在后台沿用这份登录
  board [--port 4780] [--host 0.0.0.0] [--detach | --status | --stop]
       启动局域网制作进度与查收看板（含封面缩略图，并支持粘贴飞书表格链接导入新视频入队）
  steward [init | status | stop | --check | --detach] [--dir 目录]
       运行 V4 飞书 RSI 总管（lark-cli 长连接直连本机 agy，支持流式卡片、轮中实时引导与群聊只读）`
const log = (s:string) => console.error(safeLine(s))
const message = (e:unknown) => e instanceof SyntaxError ? '本机记录解析失败，请核对档案' :
  safeLine(e instanceof Error ? e.message : String(e)).replace(/[\r\n]+/g,' ')
const controller = new AbortController()
const { signal } = controller
for (const event of ['SIGINT','SIGTERM','SIGHUP'] as const)
  process.once(event, () => { process.exitCode = 130; controller.abort() })

function receipt(r?:Receipt) {
  if (!r) return null
  const {status,step,projectId,taskId,digest,coverDigest,checkedAt,diagnostic,dock} = r
  const url = status==='live' && step==='release-status' && projectId
    ? 'https://share.loopit.me/game/'+encodeURIComponent(projectId) : undefined
  // 下次 publish 核对后能自己接着办的事。upload 重传同一成品，review 只重新送审原任务。
  return {status,step,projectId,taskId,digest,coverDigest,checkedAt,url,diagnostic,dock,next:nextStep(r)}
}

// 区分工坊实测、制作会话自报和尚未验证的范围。旧作品没有证据记录时不列出。
// 精简前签收的证据带 touch 字段，按当时的验收范围列出。
function acceptance(dir:string, g:Game) {
  const e = evidenceOf(g)
  if (!e) return undefined
  const {digest:_, ...evidence} = e
  const legacy = e.touch!==undefined
  const tool = legacy ? ['构建与房间测试','底座文件未改','官方房间检查','双端进房与昵称','五语首屏无桌面引导','断线练习与回座']
    : ['底座固定文件与原版一致','构建与房间测试','官方房间检查','双端独立进入同一房间']
  const self = [legacy ? 'README 记录的新手引导、音效、三档竖屏与帧率实测' : 'README 记录的玩法、联机、语言、竖屏、触控、引导、音效与性能实测']
  const unverified = legacy ? ['云存档读写与重进','真机与线上弱网'] : ['云存档读写与重进','本作断网恢复','真机与线上弱网']
  if (e.touch==='combo') tool.push('双指组合操作')
  else if (legacy) self.push('单指玩法声明')
  if (e.core==='verified') tool.push('首个核心操作')
  else unverified.unshift('首个核心操作')
  // 旧底座的作品本机能过，线上的房间网关仍会拒绝分享页的游客票据。
  const enters = existsSync(join(dir,'current/src/guestRoom.ts'))
  if (e.share==='verified' && enters) tool.push('未登录分享页的启动、同房、互见和操作')
  else unverified.push(e.share==='verified' ? '未登录玩家在线上进房（旧底座会停在连接中）' : '未登录分享页')
  if (e.dock==='verified') tool.push('云存档类型检查')
  if (g.iap) unverified.push('真实扣币和到账')
  return {evidence,tool,self,unverified}
}

// 制作中的盲玩。列出报告、原会话的答复和它是否改动了作品。
function blindOf(dir:string, g:Game) {
  const b = g.blind
  if (!b) return undefined
  const file = (name:string) => {
    const path = join(dir,'runs',b.runId,name)
    return existsSync(path) ? path : undefined
  }
  return {status:b.status,thread:b.thread,problem:b.problem,report:file('blind.md'),reply:file('reply.md'),changed:b.changed}
}

// Read receipts separately from the local build. A partial release must never
// turn a good build into a failed production, or an old receipt into a new one.
function summary(dir:string, g:Game) {
  const {gameId,status,current,problem,threadId} = g
  const play = current ? 'npm run -s v4 -- play '+gameId : undefined
  const kept = snapshots(dir)
  const info = {gameId,status,current,threadId,repairs:g.run.repairs,localOnly:g.localOnly!==false,stagingOnly:g.stagingOnly || undefined,prodUid:g.prodUid,playHours:g.playHours,iap:g.iap,shop:g.iap && current ? shopPrices(join(dir,'current')) : undefined,merged:g.merged,videoKind:g.videoKind,
    version:g.version?.commit.slice(0,7),problem,play,resume:hint(dir,g),snapshots:kept.length ? kept : undefined,acceptance:acceptance(dir,g),blind:blindOf(dir,g),tag:tagOf(dir,g),...launchPaths(dir,g)}
  try {
    const staging = latest(dir,'staging'), prod = latest(dir,'prod')
    const both = [staging,prod]
    if (both.some(r => r && (r.gameId!==gameId || (r.status==='live' && (!r.taskId || !r.projectId)))))
      throw new Error('回执与当前作品不符或缺少项目、任务信息')
    if (prod && staging && (prod.profile===staging.profile || prod.projectId===staging.projectId))
      throw new Error('两端账号或项目记录冲突，请核对原始回执')
    // Every account it went to must carry the pinned cover. Older games keep their first screenshot.
    const pin = readPin(dir,gameId)
    const coverDigest = pin?.digest ?? staging?.coverDigest ?? prod?.coverDigest
    const cover = pin && {digest:pin.digest,source:pin.source,file:coverFile(dir,pin.digest)}
    const testOnly = g.stagingOnly===true && !prod
    const active = prod && !staging ? [prod] : testOnly ? [staging] : both
    const live = current && active.every(r => r?.status==='live' && r.step==='release-status'
      && r.digest===current.digest && r.runId===current.runId && r.methodId===current.methodId
      && (r.coverDigest??undefined)===coverDigest)
    const publication = live ? (testOnly ? 'staging-live' : 'live') : staging || prod ? 'incomplete' : current ? 'local-only' : undefined
    return {...info,cover,publication,releases:{staging:receipt(staging),prod:receipt(prod)}}
  } catch (e) {
    if (!signal.aborted) process.exitCode = 1
    return {...info,publication:'incomplete',problem:message(e),releases:undefined}
  }
}

// Only an unfinished production that resume would accept gets the hint.
function hint(dir:string, g:Game) {
  return !g.current && canResume(dir,g) ? 'npm run -s v4 -- resume '+g.gameId : undefined
}
function failure(dir:string, g:Game, e:unknown) {
  if (!signal.aborted) process.exitCode = 1
  const status = g.status==='blocked' || g.status==='interrupted' ? g.status : 'failed'
  return {gameId:g.gameId,status,repairs:g.run.repairs,localOnly:g.localOnly!==false,problem:message(e),resume:hint(dir,g)}
}

let printed:{status?:string,problem?:string}|undefined
function print(row:{gameId:string,status?:string,url?:string,problem?:string,play?:string,resume?:string,
  publication?:string,releases?:ReturnType<typeof summary>['releases'],repairs?:number,cover?:{file:string},acceptance?:ReturnType<typeof acceptance>,
  blind?:ReturnType<typeof blindOf>,tag?:ReturnType<typeof tagOf>,videoKind?:Game['videoKind']}) {
  printed = {status:row.status,problem:row.problem}
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  const {staging,prod} = row.releases ?? {}
  const result = row.url || (row.publication==='live' ? (staging ? '双号已上线' : '正式号已上线') :
    row.publication==='staging-live' ? '仅测试号已上线' :
    row.publication==='local-only' ? '本地已验收' : row.publication==='incomplete' ? '发布未完成' : row.status)
  const core = row.acceptance && (row.acceptance.evidence.core==='verified' ? '首个核心操作已回放' : '首个核心操作未证实')
  const blind = row.blind && (row.blind.status==='skipped' ? '未盲玩' : row.blind.changed ? '盲玩后已优化' : '已盲玩')
  const tag = row.tag && (row.tag.status==='off' ? '不登记标签' : row.tag.status==='synced' ? '标签已登记' : '标签待补交')
  console.log([row.gameId,result,row.videoKind && kindName(row.videoKind),core,blind,tag,
    staging && '测试号 '+staging.status,prod && '正式号 '+prod.status,prod?.url ?? staging?.url,
    row.problem,row.play,row.resume,row.cover && '封面 '+row.cover.file].filter(Boolean).join('  '))
}

async function autoRecommend(dir:string) {
  try {
    const {vv,externalWrites}=await recommendPublished(dir,signal)
    log(externalWrites ? '正式版已加入推荐名单（'+vv+' VV）' : '本版已有推荐记录，未重复申请')
  } catch(e) {
    log('作品已公开，自动推荐未完成：'+message(e))
  }
}

async function publish(dir:string, g:Game,expiredControl=false,explicit=false) {
  try {
    await autoRelease(dir,g,signal,log,undefined,expiredControl)
    const result = summary(dir,g)
    if (result.publication!==(g.stagingOnly ? 'staging-live' : 'live')) throw new Error(result.problem || (g.stagingOnly ? '测试号' : '正式号')+'回执未对应当前成品，请核对原始回执')
    if(explicit && !expiredControl && endLocalMake(dir,g))result.localOnly=false
    if (g.stagingOnly) {
      log('档案标为仅测试号，正式号没有发布。转正式号由用户决定，用 publish '+g.gameId+' --prod')
      return result
    }
    if(root===join(home,'games'))refreshCatalog(root,log)
    await autoTag(dir,g,signal,log)
    await autoRecommend(dir)
    // 正式号已公开，之后的换封面、改版等操作改用现行代码。
    if (g.version) {
      delete g.version
      logState(dir,g,'version-released')
    }
    return {...result,tag:tagOf(dir,g)}
  } catch (e) {
    if (!signal.aborted) process.exitCode = 1
    return {...summary(dir,g),publication:'incomplete',problem:message(e)}
  }
}

// Records without a saved mode predate it and are never published automatically.
function finish(dir:string, g:Game) {
  if (g.localOnly!==false) return summary(dir,g)
  const held = heldReason(g)
  if (!held && g.queue) {
    log('已签收，由批量队列安排发布')
    return summary(dir,g)
  }
  if (!held) return publish(dir,g)
  const result = summary(dir,g)
  if (result.publication==='live' || result.publication==='staging-live') return result
  if (!signal.aborted) process.exitCode = 1
  return {...result,problem:result.problem || held}
}

const clock = (t:number) => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0')
// 只用于以前按链接制作的作品：首轮续作前先在工坊浏览器里试看，页面能连续播放，抽查的画面不是全黑。
// 看不了就不续作，并给出原因。B 站未登录只提醒，游客也能观看。
async function watchable(url:string) {
  log('试看测评')
  const seen = await probeReview(url,{signal}).catch(e => {
    if(signal.aborted)throw new Error('已取消试看')
    throw new Error('测评无法观看：'+(e instanceof Error ? e.message : String(e)))
  })
  signal.throwIfAborted()
  log('测评可观看：'+[seen.title && '《'+seen.title+'》','全长 '+clock(seen.duration),'抽查画面 '+seen.frames+' 张',
    seen.subtitles?.length && '字幕 '+seen.subtitles.join('、')].filter(Boolean).join('，'))
  if (seen.login===false) log('B 站未登录：只能以游客身份观看，画质受限且可能没有字幕。登录请运行 npm run -s v4 -- login')
}

async function save(url:string) {
  const saved = await downloadReview(url,{signal})
  if (!localVideo(saved.file)) throw new Error('下载到的文件不是可用的视频')
  return saved
}
// 做游戏的第一步：链接先备成素材，制作只用备好的文件。素材库里有就直接用，没有就现在取一次。
// 没取到就停在这里，不新建作品，也不让会话自己去网站上看。
async function prepared(url:string):Promise<Reference> {
  const store = openMaterials()
  log('备素材：'+url+'。素材库里没有时，抖音等下载不了的要从头播一遍，耗时约等于视频全长')
  const m = await obtain(store,url,signal).catch(e => {
    if (signal.aborted) throw new Error('已取消备素材')
    throw browserDown(message(e)) ? new Error('测评无法观看：'+message(e)) : e
  })
  signal.throwIfAborted()
  const reference = store.reference(m)
  if (!reference) throw new Error('测评无法观看：'+m.problem)
  log('素材可用：'+[m.title && '《'+m.title+'》',m.duration && '全长 '+clock(m.duration),reference.video ? '原视频' : '画面 '+m.check?.frames+' 张，没有原视频和声音'].filter(Boolean).join('，'))
  return reference
}

// 判断没有做成就停在建档之前。会话自己的报错原样抛出，队列靠它认出用量到顶、断网这类问题。
async function judged(from:string|Reference) {
  const kind = await judge(from,signal,log).catch(e => { throw signal.aborted ? new Error('已取消，没有新建作品') : e })
  log('视频类型：'+kindName(kind)+'。'+kind.reason)
  return kind
}

// 只测一条链接，不建档，不调用制作。通过和失败都输出一行结果，失败时退出码为 1。
async function probe(value:string, args:string[]) {
  if (args.length) throw new Error('probe 只接受一条公开 HTTPS 视频链接')
  const url = reviewLink(value)
  log('从头播放到结尾，耗时约等于视频全长')
  let row:{playable:boolean, title?:string, duration?:number, frames?:number, problem?:string}
  try {
    const {title,duration,frames} = await playReview(url,{signal})
    row = {playable:true,title,duration,frames}
  } catch (e) {
    if (signal.aborted) throw new Error('已取消')
    process.exitCode = 1
    row = {playable:false,problem:message(e)}
  }
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  console.log(row.playable ? ['可观看',row.title && '《'+row.title+'》','全长 '+clock(row.duration!)+'，已从头播到结尾','抽查画面 '+row.frames+' 张'].filter(Boolean).join('  ')
    : '无法观看  '+row.problem)
}

// 只把这条测评存成本地视频，不建档，不调用制作。
async function download(value:string, args:string[]) {
  if (args.length) throw new Error('download 只接受一条公开 HTTPS 视频链接')
  const url = reviewLink(value)
  log('下载测评视频')
  let row:{downloaded:boolean, file?:string, title?:string, duration?:number, problem?:string}
  try {
    row = {downloaded:true,...await save(url)}
  } catch (e) {
    if (signal.aborted) throw new Error('已取消')
    process.exitCode = 1
    row = {downloaded:false,problem:message(e)}
  }
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  console.log(row.downloaded ? ['已下载',row.title && '《'+row.title+'》',row.duration && '全长 '+clock(row.duration),row.file].filter(Boolean).join('  ')
    : '下载失败  '+row.problem)
}

async function make(value:string, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    'local-only':{type:'boolean'},'staging-only':{type:'boolean'}, id:{type:'string'},card:{type:'string'},iap:{type:'boolean'},'no-iap':{type:'boolean'},detach:{type:'boolean'},
    blind:{type:'boolean'},'no-blind':{type:'boolean'},merged:{type:'boolean'},'no-tag':{type:'boolean'},kind:{type:'string'},
    'prod-uid':{type:'string',multiple:true},'play-hours':{type:'string',multiple:true},
    // 只由批量队列传入，记下这款属于哪个条目。
    queue:{type:'string'},
  }})
  if (positionals.length) throw new Error('make 只接受一条公开测评链接、一个素材编号或一个本地视频文件')
  if (values.blind && values['no-blind']) throw new Error('--blind 与 --no-blind 只能选一个')
  if (values.iap && values['no-iap']) throw new Error('--iap 与 --no-iap 只能选一个')
  if (values['local-only'] && values['staging-only']) throw new Error('--local-only 与 --staging-only 只能选一个')
  if (values.card!==undefined && values['staging-only']) throw new Error('首发实验要在正式号上进行，--card 与 --staging-only 不能同用')
  const {id,kind,'prod-uid':uids,'play-hours':hours} = values
  if (uids && uids.length!==1) throw new Error('--prod-uid 只能指定一个正式号')
  if (uids && values['staging-only']) throw new Error('--prod-uid 与 --staging-only 不能同用')
  if (hours && (hours.length!==1 || !/^[1-9]\d*$/.test(hours[0]) || !Number.isSafeInteger(Number(hours[0]))))
    throw new Error('--play-hours 需要一个正整数')
  const prodUid=uids?.[0], playHours=hours && Number(hours[0])
  if (kind!==undefined && !isKind(kind)) throw new Error('--kind 只能是 game 或 non-game')
  if (kind && values.merged) throw new Error('--merged 只有一份提示词，不分游戏类和非游戏类，不能与 --kind 同用')
  if (id!==undefined && !newGameId.test(id))
    throw new Error('--id 格式为 game_MMDD_0001 至 game_MMDD_9999')
  if (values.queue!==undefined && !/^\d{4,}$/.test(values.queue)) throw new Error(help)
  // 验收工具缺失，或素材没有取到时，在调用模型之前停止，不新建作品。
  const input = inputOf(value), url = localVideo(input) ? undefined : reviewLink(input)
  installedRoomCheck()
  if(values.card!==undefined && !values.card.trim())throw new Error('缺少实验草稿路径')
  if (id && existsSync(join(root,id))) throw new Error('该编号已存在，请换新编号')
  if(prodUid!==undefined)requestedOfficial(prodUid)
  const from = url ? await prepared(url) : input
  const videoKind = values.merged ? undefined : kind ? {kind,by:'user' as const} : await judged(from)
  const g = create(root,from,productionActor,{id,videoKind,prodUid,playHours,localOnly:values['local-only']===true,stagingOnly:values['staging-only'],card:values.card,iap:!values['no-iap'],blind:values.blind===true,merged:values.merged,noTag:values['no-tag'],queue:values.queue})
  const dir = gamePath(root,g.gameId)
  log(g.gameId)
  if (values.detach) return detach(dir,'make')
  await begin(dir,g)
}
// 新建档的作品从首轮做到签收，默认模式接着发布。
async function begin(dir:string, g:Game) {
  try {
    print(await withLock(dir,async () => finish(dir,await runTurns(dir,g,signal,log))))
  } catch (e) {
    print(failure(dir,g,e))
  }
}

// make 和 resume 的 --detach：把余下的制作交给脱离本终端的后台进程，自己立即返回。
// 后台进程自成会话，调用方退出、终端关闭或所在进程组被结束都不影响它，输出追加到本作的 detached.log。
// 停止用 kill -TERM <进程号>，本作记为 interrupted，之后照常 resume。
async function detach(dir:string, kind:'make'|'resume', extra:string[]=[]) {
  const gameId = basename(dir), file = join(dir,'detached.log')
  const from = existsSync(file) ? statSync(file).size : 0
  // 序号取在启动之前，后台进程写下的任何节点都排在它之后。
  const {seq} = progress(dir)
  forgetBackground(dir)
  const out = openSync(file,'a',0o600)
  let code:number|undefined
  let child
  try {
    child = spawn(process.execPath,[...process.execArgv,process.argv[1],'__work',kind,gameId,...extra],
      {detached:true,stdio:['ignore',out,out],windowsHide:true})
  } finally { closeSync(out) }
  child.once('exit',(status,killed) => { code = killed ? 1 : status ?? 1 })
  child.once('error',() => { code = 1 })
  // 等它拿到本作的写锁再返回，之后 wait 和 status 才能据此判断制作是否还在进行。
  for (const end = Date.now()+30000; code===undefined && writer(dir)!==child.pid && Date.now()<end;) await sleep(50)
  child.unref()
  const running = code===undefined
  let problem:string|undefined
  if (code) {
    process.exitCode = 1
    problem = background(dir)?.problem ?? safeLine(readFileSync(file,'utf8').slice(from).trim().split('\n').at(-1) || '后台进程没有启动')
  }
  // 类型在建档时已定，当场告诉调用方，判错了可以尽早停下重做。
  const {videoKind,prodUid,playHours}=readGame(dir)
  const row = {gameId,detached:true,running,...(kind==='make' ? {videoKind,prodUid,playHours} : {}),pid:child.pid,seq,log:file,wait:'npm run -s v4 -- wait '+gameId+' --after '+seq,problem}
  if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
  console.log([gameId,running ? '已转入后台，进程 '+child.pid : code ? '后台进程已退出' : '后台操作已结束',problem,'日志 '+file,row.wait].filter(Boolean).join('  '))
}

// 只读等待。不占写锁，不读制作日志，期间不输出。有新的关键节点、本作的操作结束或到了 --timeout 才返回。
// 返回的 seq 传给下一次的 --after，两次调用之间发生的节点不会漏。操作结束时附上与 status 相同的结果。
async function wait(dir:string, args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{after:{type:'string'},timeout:{type:'string'}}})
  if (positionals.length) throw new Error(help)
  const after = values.after===undefined ? 0 : /^\d+$/.test(values.after) ? Number(values.after) : NaN
  const minutes = values.timeout===undefined ? Infinity : Number(values.timeout)
  if (!(minutes>0)) throw new Error('--timeout 需要大于 0 的分钟数')
  const deadline = Date.now()+minutes*60000
  for (;;) {
    // 先看写锁再读记录：进程刚结束时，它最后写下的节点也在这次返回里。
    let running = writer(dir)!==undefined
    let seen = progress(dir,after)
    if (seen.milestones.length || !running || Date.now()>=deadline) {
      // 停止类节点写下后，进程要么马上结束，要么紧接着进入返修。稍等一下，把结局放进同一次返回。
      for (const end = Date.now()+5000; running && stopping.includes(seen.milestones.at(-1)?.action ?? '') && Date.now()<end;) {
        await sleep(100)
        const seq = seen.seq
        running = writer(dir)!==undefined
        seen = progress(dir,after)
        if (seen.seq!==seq) break
      }
      const row = {gameId:basename(dir),...seen,running,...(running ? {} : {result:summary(dir,readGame(dir)),background:background(dir)})}
      if (!process.stdout.isTTY) return console.log(JSON.stringify(row))
      for (const m of row.milestones) console.log('#'+m.seq+'  '+m.text+(m.problem ? '：'+m.problem : '')+'（第 '+m.minutes+' 分钟）')
      if (row.result) {
        if (row.background?.problem && row.background.problem!==row.result.problem) console.log('后台'+(row.background.kind==='make' ? '制作' : '续作')+'：'+row.background.problem)
        return print(row.result)
      }
      return console.log(row.gameId+'  仍在进行  npm run -s v4 -- wait '+row.gameId+' --after '+row.seq)
    }
    await sleep(1000,undefined,{signal}).catch(() => {})
    if (signal.aborted) return
  }
}

// 续作前改为仅测试号。先写进档案再续作，转入后台的续作和之后的命令都照它执行。
async function limitResume(dir:string) {
  recoverLock(dir)
  await withLock(dir,async () => {
    noRevision(dir)
    recoverSwitch(dir)
    const g = readGame(dir)
    if (g.localOnly!==false) throw new Error('本作只做本地成品，签收后用 publish '+g.gameId+' --staging-only')
    keepToStaging(dir,g)
  })
}

// Continue from the last durable stage under the original writer lock. A finished
// build goes straight to the recorded mode, so receipts decide what is left to publish.
async function resume(dir:string, freshSession=false) {
  recoverLock(dir)
  await withLock(dir,async () => {
    noRevision(dir)
    recoverSwitch(dir)
    const g = readGame(dir)
    log('续作 '+g.gameId)
    try {
      if (!g.current) {
        // 不能续作的作品直接说明原因，不必先试看测评。
        resumePoint(dir,g)
        installedRoomCheck()
        // 首轮必须看到测评。之后的回看可选，测评看不了时不拦。
        // 以前按链接制作、首轮没做完的，照旧先试看。
        if (g.url && g.run.phase==='create' && !g.prototype && !finished(dir,g,'create')) await watchable(g.url)
      }
      print(await finish(dir,g.current ? g : await resumeTurns(dir,g,signal,log,undefined,undefined,undefined,freshSession)))
    } catch (e) {
      print(failure(dir,g,e))
    }
  })
}

// 复验原工作副本。作品错误时由原会话返修，每条命令最多一次。成品不自动发布。
async function recheck(dir:string) {
  recoverLock(dir)
  await withLock(dir,async () => {
    noRevision(dir)
    recoverSwitch(dir)
    const g = readGame(dir)
    if (g.current) return print(summary(dir,g))
    installedRoomCheck()
    const before = g.updatedAt
    try {
      print(summary(dir,await resumeCheck(dir,g,signal,log)))
    } catch (e) {
      if (!signal.aborted) process.exitCode = 1
      // 复验已开始时以档案记录的原因为准，否则报告拒绝复验的原因。
      const now = readGame(dir)
      const problem = now.updatedAt!==before && now.problem || message(e)
      print({gameId:now.gameId,status:now.status,repairs:now.run.repairs,problem,resume:hint(dir,now)})
    }
  })
}

// 只在用户要求时运行：换回返修前的工作副本，不派发会话，不改返修次数。
async function restore(dir:string, args:string[]) {
  if (args.length>1 || args[0]?.startsWith('-')) throw new Error(help)
  recoverLock(dir)
  await withLock(dir,async () => {
    recoverSwitch(dir)
    const g = readGame(dir)
    const {snapshot,replaced} = restoreSnapshot(dir,g,args[0])
    log('工作副本已换回快照 '+snapshot+(replaced ? '，换下的副本存为 '+replaced : ''))
    print(summary(dir,g))
  })
}

// Replacing a pinned cover is always an explicit request and never publishes by itself.
async function cover(dir:string, args:string[]) {
  if (args.length!==1 || !args[0] || (args[0].startsWith('-') && !['--redraw','--ensure'].includes(args[0]))) throw new Error(help)
  const choice = args[0]==='--redraw' ? {redraw:true as const} : args[0]==='--ensure' ? undefined
    : {file:resolve(process.env.INIT_CWD || process.cwd(),args[0])}
  recoverLock(dir)
  await withLock(dir,async () => {
    noRevision(dir)
    recoverSwitch(dir)
    const g = readGame(dir)
    try {
      await (choice ? replaceCover(dir,g,choice,signal,log) : prepareCover(dir,g,signal,log))
      print(summary(dir,g))
    } catch (e) {
      if (!signal.aborted) process.exitCode = 1
      print({...summary(dir,g),problem:message(e)})
    }
  })
}

async function recommendation(args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    pid:{type:'string',multiple:true}, status:{type:'boolean'}, apply:{type:'boolean'}, vv:{type:'string'},
  }})
  const {pid,...opts}=values
  if (positionals.length+(pid?.length??0)!==1) throw new Error('recommend 只接受一个游戏编号或 --pid <PID>')
  const r = await recommend(root,pid ? {pid:pid[0]} : {gameId:positionals[0]},opts,signal)
  if (!process.stdout.isTTY) return console.log(JSON.stringify(r))
  const mode = {preflight:'推荐预检通过',status:'推荐查询',apply:'推荐已处理'}[r.mode]
  console.log([r.gameId ?? r.projectId,mode,'本机记录 '+(r.status ?? '无'),r.vv && r.vv+' VV',
    'currentVv' in r && '名单当前 '+(r.currentVv ?? '无此项目')].filter(Boolean).join('  '))
}

// 不带编号时查看或更改总开关。带编号时补交或查询一款。
async function tagging(args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    on:{type:'boolean'}, off:{type:'boolean'}, api:{type:'string'}, status:{type:'boolean'},
  }})
  const change = values.on || values.off || values.api!==undefined
  if (positionals.length>1 || (values.on && values.off) || (positionals.length ? change : values.status)) throw new Error(help)
  const show = (row:object, text:(string|false|undefined)[]) =>
    console.log(process.stdout.isTTY ? text.filter(Boolean).join('  ') : JSON.stringify(row))
  if (!positionals.length) {
    const s = change ? configureTag(root,{...(values.on || values.off ? {enabled:values.on===true} : {}),
      ...(values.api!==undefined ? {api:values.api} : {})}) : tagSettings(root)
    return show(s,['标签队列自动登记'+(s.enabled ? '已打开' : '已关闭'),s.api ? '接口 '+s.api : '未设置接口路径'])
  }
  const dir = gamePath(root,positionals[0])
  if (values.status) {
    const r = await queryTag(dir,signal)
    return show(r,[r.gameId,r.projectId,r.synced ? '已在标签队列' : r.listed ? '已在标签队列，推荐同步待确认' : '不在标签队列'])
  }
  recoverLock(dir)
  const r = await withLock(dir,() => submitTag(dir,signal))
  if (r.status!=='synced' && !signal.aborted) process.exitCode = 1
  show(r,[r.gameId,r.projectId,r.status==='synced' ? '已登记到标签队列' : '标签队列未登记完成',r.problem])
}

// 默认只列出。删除时逐款持有写锁，正在操作的作品跳过。
async function tidyUp(args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{apply:{type:'boolean'}}})
  if (positionals.length>1) throw new Error(help)
  const ids = positionals.length ? positionals : readdirSync(root).filter(id => existsSync(join(root,id,'game.json')))
  const games = [], skipped = []
  for (const id of ids) {
    if (signal.aborted) break
    const dir = gamePath(root,id)
    try {
      const seen = values.apply ? (recoverLock(dir),await withLock(dir,async () => tidy(settled(dir),true))) : tidy(settled(dir),false)
      if (seen.found.length || seen.frames.length || seen.kept.length || seen.busy.length)
        games.push({gameId:id,mb:[...seen.found,...seen.frames].reduce((sum,d) => sum+d.mb,0),...seen})
    } catch (e) { skipped.push({gameId:id,problem:message(e)}) }
  }
  console.log(JSON.stringify({applied:values.apply===true,mb:games.reduce((sum,x) => sum+x.mb,0),games,skipped},null,process.stdout.isTTY ? 2 : undefined))
}

// 只在用户要求时运行：窗口供人工登录，登录保存在工坊浏览器的资料目录。
async function signIn(args:string[]) {
  if (args.length>1 || args[0]?.startsWith('-')) throw new Error(help)
  const r = await login(args[0] ?? loginPage,signal,log)
  if (!process.stdout.isTTY) return console.log(JSON.stringify(r))
  console.log(['工坊浏览器',r.bilibili ? 'B 站已登录' : 'B 站未登录',r.profile].join('  '))
}

// 队列在运行时只备好新版，由它等在发的作品发完再切换。--now 立即切换，队列自己用。
async function creator(args:string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{now:{type:'boolean'}}})
  if (positionals.length>1 || (positionals.length ? positionals[0]!=='update' : values.now)) throw new Error(help)
  const r = positionals.length ? await update(!values.now && !!writer(join(root,'.queue'))) : await versions()
  if (r.problem) process.exitCode = 1
  console.log(JSON.stringify(r,null,process.stdout.isTTY ? 2 : undefined))
}

async function main([command,value,...args]:string[]) {
  if (!command || ['help','--help','-h'].includes(command)) return console.log(help)
  if (command==='recommend') return recommendation(value ? [value,...args] : [])
  if (command==='tag') return tagging(value ? [value,...args] : [])
  if (command==='login') return signIn(value ? [value,...args] : [])
  if (command==='tidy') return tidyUp(value ? [value,...args] : [])
  if (command==='creator') return creator(value ? [value,...args] : [])
  if (command==='board') {
    const result = await board(root,value ? [value,...args] : [],signal,log)
    if (result) console.log(JSON.stringify(result,null,process.stdout.isTTY ? 2 : undefined))
    return
  }
  if (command==='steward') {
    const result = await steward(value ? [value,...args] : [],signal,log)
    if (result) console.log(JSON.stringify(result,null,process.stdout.isTTY ? 2 : undefined))
    return
  }
  if (command==='queue') {
    const result = await queue(root,value ? [value,...args] : [],signal,log)
    if (result) console.log(JSON.stringify(result,null,process.stdout.isTTY ? 2 : undefined))
    return
  }
  if (command==='material') return console.log(JSON.stringify(await material(value ? [value,...args] : [],signal,log),null,process.stdout.isTTY ? 2 : undefined))
  if (!value || value.startsWith('-')) throw new Error(help)
  if (command==='make') return make(value,args)
  if (command==='probe') return probe(value,args)
  if (command==='download') return download(value,args)
  if (command==='revise'){
    const dir=gamePath(root,value)
    if(args.length===1 && args[0]==='--status')return console.log(JSON.stringify(await revise(dir,args,signal,log)))
    const publishing=args.includes('--publish')
    recoverLock(dir)
    const result=await withLock(dir,async()=>{
      recoverSwitch(dir)
      const row=await revise(dir,args,signal,log)
      if(publishing && row.phase==='done' && !readGame(dir).stagingOnly)await autoRecommend(dir)
      return row
    })
    if(publishing && result.phase==='done' && root===join(home,'games'))refreshCatalog(root,log)
    return console.log(JSON.stringify(result))
  }
  if (command==='cover') return cover(gamePath(root,value),args)
  if (command==='restore') return restore(gamePath(root,value),args)
  if (command==='wait') return wait(gamePath(root,value),args)
  // --detach 启动的后台进程：make 建档后的制作，或与前台相同的续作。
  if (command==='__work' && (value==='make' || value==='resume') && (args.length===1 || (value==='resume' && args.length===2 && args[1]==='--fresh-session'))) {
    const dir = gamePath(root,args[0]), fresh = args[1]==='--fresh-session'
    const note:Background = {kind:value,pid:process.pid,startedAt:new Date().toISOString()}
    log(note.startedAt+' 后台'+(value==='make' ? '制作 ' : '续作 ')+args[0]+'，进程 '+process.pid)
    noteBackground(dir,note)
    // 结果连同没有进制作记录的原因留给 wait。
    let refusal:string|undefined
    try { await (value==='make' ? begin(dir,readGame(dir)) : resume(dir,fresh)) }
    catch (e) { refusal = message(e); throw e }
    finally {
      noteBackground(dir,{...note,endedAt:new Date().toISOString(),exitCode:refusal ? 1 : Number(process.exitCode ?? 0),
        status:printed?.status,problem:refusal ?? printed?.problem})
    }
    return
  }
  if (command==='resume') {
    if (new Set(args).size!==args.length || args.some(a => a!=='--detach' && a!=='--staging-only' && a!=='--fresh-session')) throw new Error(help)
    const dir = gamePath(root,value), fresh = args.includes('--fresh-session')
    if (args.includes('--staging-only')) await limitResume(dir)
    if (!args.includes('--detach')) return resume(dir,fresh)
    // 原操作仍在运行或档案有误时当场报出，不留给后台。
    recoverLock(dir)
    readGame(dir)
    return detach(dir,'resume',fresh ? ['--fresh-session'] : [])
  }
  const allowed=command==='publish' ? ['--expired-control','--no-tag','--staging-only','--prod'] : []
  if (args.some(a => !allowed.includes(a)) || !['status','play','publish','check'].includes(command)) throw new Error(help)
  if (args.includes('--staging-only') && args.includes('--prod')) throw new Error('--staging-only 与 --prod 只能选一个')
  const dir = gamePath(root,value)
  if (command==='status') return print(summary(dir,readGame(dir)))
  if (command==='check') return recheck(dir)
  if (command==='play') {
    const {preview} = await import('./workshop/preview.ts')
    const server = await preview(dir,signal)
    signal.addEventListener('abort',()=>void server.close(),{once:true})
    return print({gameId:value,url:server.url})
  }
  recoverLock(dir)
  await withLock(dir,async () => {
    noRevision(dir)
    recoverSwitch(dir)
    const g = readGame(dir)
    if (args.includes('--no-tag') && !g.noTag) {
      g.noTag = true
      logState(dir,g,'no-tag')
    }
    if (args.includes('--staging-only')) keepToStaging(dir,g)
    if (args.includes('--prod')) allowProd(dir,g)
    print(await publish(dir,g,args.includes('--expired-control'),true))
  })
}

main(process.argv.slice(2)).catch(e=>{
  if (!signal.aborted) process.exitCode = 1
  log(message(e))
})
