// 队列的运行循环。只通过现有命令 material get、make、resume、cover、publish、status 办事，每款仍由自己的后台进程持有写锁，
// 队列进程退出不影响在途制作。重新启动后按条目文件和作品记录接着走，不会重做已建档的作品。
import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootedAt, changedSince, nextGameId } from '../workshop/files.ts'
import { readGame } from '../workshop/ledger.ts'
import { background, writer } from '../workshop/progress.ts'
import { needsDecision } from '../workshop/resume.ts'
import { notify } from './notify.ts'
import { safeLine, type Report } from '../workshop/runtime.ts'
import { browserDown } from '../review/client.ts'
import { stopRetry } from '../material/index.ts'
import { idOf, openMaterials, type Materials } from '../material/store.ts'
import { disrupted, refusedOfficial, signedOut } from '../release/diagnostics.ts'
import { latest } from '../release/index.ts'
import { readPin } from '../release/pin.ts'
import { local, versionKey } from '../version.ts'
import { gauge, usage, type Gauge } from './gauge.ts'
import { calm, fill, lowest, observe, opening, paced, perGame, reopened, rested, restore, roomFor, slipped } from './ramp.ts'
import type { Closed, Config, Item, Memory, Outage, Store } from './store.ts'
import { cutOff, everyone, fullSlots, limited, namedSlot, noSlot, resetAt, sessionSlot, slotBusy, slotQuotas, troubleOf, troubles, waiterCut, wrapped, type SlotQuota, type Trouble } from './upstream.ts'

const minute = 60*1000
const retries = 2, strikes = 3
// 电脑空闲且在制不到 10 款时每 2 分钟最多新开 1 款，其余每 4 分钟最多新开 1 款；续办和人工立即补位不受限。
const defaultFastFreshGap = () => Number(process.env.CONTENT_RSI_V4_FAST_FRESH_GAP_MS ?? 2*minute)
const freshGap = 4*minute
// 原槽位距离限额重置超过 5 小时（典型 7d 周限额）时不等原槽，换健康槽位新开会话续办。
const handoffWait = 5*60*minute
// 单槽连续连接或启动异常超过 30 分钟仍未恢复时，换健康槽位新开会话续办，避免单槽拖死作品或全队。
const slotOutageHandoff = 30*minute
// 单槽并发上限已满或等待通道中断时的短冷却。
const busyRest = 2*minute
// 同时备几条素材。每条占一个浏览器窗口，不占制作名额。
const fetching = 4
// 封面没画成多半是绘制服务一时不通，隔几次再试。
const coverWaits = [5,15,45]
// 制作停下后隔多久放一款试跑：断网一直是 5 分钟，用量到顶按报出的重置时间，没报的 15 分钟，封面 30 分钟。
// 上游临时出错逐次拉长。
const limitRest = 15*minute, coverRest = 30*minute, networkGap = 5*minute
const overloadGaps = [2,5,10,20,30]
// 试跑的会话至少撑过三分钟，才看它有没有写出东西。二十分钟还没有进展就再放一款，不打断原来的。
const probeFor = 3*minute, probeLimit = 20*minute
// 多久以内的断线和上游报错放在一起看，判断是一款的事还是大家的事。
const breakFor = 10*minute
// 隔多久看一次 Creator 有没有新版。
const creatorGap = 15*minute
// 几条通知隔得近时并成一条。
const noticeGap = 5*minute
const reviewLimit = 24*60*minute
// 首发上传中断后，原交付最多占用项目 2 小时。再久就不是正常释放，交给人。
const releaseLimit = 3*60*minute
// 停发或暂缓一个网站后，隔多久试一款：前四次 15 分钟，接着两次 30 分钟，之后一直是 60 分钟。failed 是已经没成的次数。
export const probeGap = (failed:number) => (failed<4 ? 15 : failed<6 ? 30 : 60)*minute
// 平台联系不上，连原任务都没查到。
const unread = /(?:^|：)loopit (?:release-status|link|pull) (?:网络连接异常|达到工坊执行时限|执行失败)/
// 上传之前就断了网、账号登录失效或工具要升级，平台上没有变化。
const barred = /pnpm install (?:网络连接异常|达到工坊执行时限)|loopit \S+ (?:网络连接异常|达到工坊执行时限|需要升级本机 Loopit CLI)/

type Reply = {code:number|null, out?:any, problem?:string, stopped?:true}
export type Deps = {
  call:(args:string[], name:string, env?:Record<string,string>) => Promise<Reply>,
  gauge:() => Gauge, usage:typeof usage, now:() => number, log:Report,
  materials?:Materials, slot?:typeof sessionSlot, fullSlots?:typeof fullSlots, slotQuotas?:typeof slotQuotas,
  // 要让人知道的变化：停发、试发间隔拉长、恢复，和要人处理的发布。
  notify?:Report,
  // 自动跟进 Creator 新版。只有真实的队列才开，测试用的库不碰本机工具。
  creator?:boolean,
  // 电脑空闲且在制不到 10 款时的新开间隔，默认 2 分钟。
  fastFreshGap?:number,
}
// 这一条视频自己看不了，与环境和模型用量无关。网站的限流报错也会写着 429。
const unwatchable = (problem:string) => problem.startsWith('测评无法观看：') && !browserDown(problem)
// 以前的版本下载时给出的原因，前半句里有视频标题。
const itself = /；下载也没成功：.*(?:Unsupported URL|可能是直播或图文|Video unavailable|Private video|This video (?:is|has been) (?:private|unavailable|removed)|HTTP Error 404)/s
// 链接属于哪个网站，短链算进原网站。本地视频没有。
const homes:Record<string,string> = {'b23.tv':'bilibili.com','youtu.be':'youtube.com','iesdouyin.com':'douyin.com'}
export function siteOf(input:string) {
  const host = /^https?:/i.test(input) ? URL.parse(input)?.hostname : undefined
  if (!host) return
  const parts = host.split('.'), root = parts.slice(/\.(?:com?|net|org|gov|edu|ac)\.[a-z]{2}$/.test(host) ? -3 : -2).join('.')
  return homes[root] ?? root
}
const inGB = (mb:number) => mb*2**20/1e9
export const strainOf = (g:Omit<Gauge,'lately'>, c:Config) =>
  g.freeGB<c.memory ? '可用内存 '+Math.round(g.freeGB)+' GB，低于 '+c.memory+' GB'
    : g.load>c.load ? '负载 '+g.load.toFixed(1)+'，超过 '+c.load : undefined
// 画封面和发布各能同时进行几款。封面在云端画，截图另有名额，只看内存。发布还有 Creator 在本机的检查和构建，
// 负载高时减半。至少留两款，否则制作一直很忙时会永远轮不到发布。
export function lanes(g:Omit<Gauge,'lately'>, c:Config) {
  const few = Math.min(2,c.publish)
  if (g.freeGB<c.memory) return {draw:Math.min(2,c.draw),send:few}
  return {draw:c.draw,send:g.load>c.load ? Math.max(few,Math.ceil(c.publish/2)) : c.publish}
}
export function day(now:number) {
  const d = new Date(now)
  return [d.getFullYear(),d.getMonth()+1,d.getDate()].map(n => String(n).padStart(2,'0')).join('-')
}

const turnNames = ['create','integrate','reply','repair']
function ledger(dir:string):{action:string,at:string,problem?:string}[] {
  const file = join(dir,'runs.jsonl')
  return !existsSync(file) ? [] : readFileSync(file,'utf8').split('\n').flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
}
// 从 since 起有没有真的做出东西：交付了一个回合，或会话撑过三分钟并在工作目录里写了文件。
// 只是会话开着、只在本机验收，都说明不了模型能用。
export function advanced(dir:string, work:string, since:number, now:number) {
  const rows = ledger(dir).filter(row => Date.parse(row.at)>=since)
  if (rows.some(row => turnNames.includes(row.action))) return true
  const session = rows.findLast(row => row.action==='session')
  return !!session && now-Date.parse(session.at)>=probeFor && changedSince(work,Date.parse(session.at))
}

// 各回合用时取自制作记录。中断过的作品量不准，不给 pace。
export function timings(dir:string) {
  const all = ledger(dir), turns:Record<string,number> = {}
  let since = 0
  for (const row of all) {
    if (row.action==='session') since = Date.parse(row.at)
    else if (since && turnNames.includes(row.action)) turns[row.action] = Math.round((Date.parse(row.at)-since)/6000)/10
  }
  const late = all.filter(row => row.action==='check-retry' || (row.action==='blocked' && /超时|timed?[ -]?out/i.test(row.problem ?? ''))).length
  const whole = turns.create!==undefined && turns.integrate!==undefined && !all.some(row => row.action==='resumed')
  return {turns,late,pace:whole ? turns.create+turns.integrate : undefined}
}

export function createRunner(library:string, store:Store, deps:Deps) {
  const items = new Map<string,Item>(), jobs = new Map<string,Promise<void>>()
  const before = store.memory()
  const memory:Memory = {stagingOnly:true,kind:true,fails:{make:before?.fails?.make ?? 0},lastFreshAt:before?.lastFreshAt,waits:before?.waits,trial:before?.trial,slots:before?.slots,notice:before?.notice,
    cover:before?.cover ?? (before?.coverAt ? {kind:'limit',at:before.coverAt-coverRest,reason:troubles.limit,failed:0,nextAt:before.coverAt,tried:{}} : undefined),
    outage:before?.outage,creator:before?.creator,send:before?.send,cuts:before?.cuts,sentAt:before?.sentAt,
    sites:before?.sites,misses:before?.misses,breaks:before?.breaks,login:before?.login,ramp:restore(before?.ramp,store.config().max,deps.now())}
  // 在途各款此刻的内存占用。没测到的按还没占用算，预留最多。
  let measured = 0, using = new Map<string,number>()
  const dirOf = (item:Item) => join(library,item.gameId!)
  const workOf = (item:Item) => readGame(dirOf(item)).draft ?? join(dirOf(item),'work')
  const name = (item:Item) => '条目 '+item.id+(item.gameId ? ' '+item.gameId : '')
  const note = (item:Item, text:string) => deps.log(new Date(deps.now()).toISOString()+' '+name(item)+' '+text)
  // 已移出队列的条目不再改写，在途的派发或发布返回时也一样。
  function save(item:Item, change:Partial<Item>) {
    if (item.state==='dropped') return
    Object.assign(item,change)
    store.save(item)
  }
  // 条目要求仅测试号而档案还没写的，随命令写进去。写过之后以档案为准，人工转了正式号的不再改回。
  const scope = (item:Item, made:boolean) => item.options.stagingOnly &&
    (!made || (readGame(dirOf(item)).stagingOnly===undefined && !latest(dirOf(item),'prod'))) ? ['--staging-only'] : []
  const ours = (item:Item) => { try { return !!item.gameId && readGame(dirOf(item)).queue===item.id } catch { return false } }
  const job = (item:Item, work:() => Promise<void>) => {
    jobs.set(item.id,work().catch(e => note(item,'处理出错，稍后再试：'+safeLine(String((e as Error)?.message ?? e)))).finally(() => jobs.delete(item.id)))
  }
  const stamp = (at=deps.now()) => new Date(at).toISOString()
  // 同时款数有变化就记进日志。
  function shift<T>(change:() => T) {
    const {ramp} = memory, from = ramp.level, result = change()
    if (ramp.level!==from) deps.log(stamp()+' 同时制作上限 '+from+' → '+ramp.level+'：'+ramp.history.at(-1)?.why)
    return result
  }
  // 链接要先备成素材再制作。本地视频已经是素材，已经建档的作品也不用再备，包括更新前按链接建的。
  const bare = (item:Item) => !item.material && siteOf(item.input)!==undefined && !ours(item)
  const busy = () => [...items.values()].filter(i => i.state==='starting' || i.state==='making')
  // 制作记录里的超时次数只增不减，比上次多就是刚出现的。回合超时要等到上限才知道，那时本机可能早就不忙了，
  // 负载低于加款线的只记录。读不到负载时照减。
  function overran(item:Item, late:number) {
    if (late<=(item.late ?? 0)) return
    save(item,{late})
    const g = deps.gauge(), load = Math.max(g.load,g.lately), line = calm(store.config().load)
    if (load>0 && load<line) return note(item,'出现超时，负载 '+load.toFixed(1)+'，低于 '+line.toFixed(0)+'，不减同时款数')
    shift(() => slipped(memory.ramp,name(item)+' 出现超时',{running:busy().length,max:store.config().max,now:deps.now()}))
  }
  // 连续失败多半是环境或账号的问题，继续派只会把剩下的条目也耗掉。
  function strike(problem:string) {
    if (++memory.fails.make<strikes) return
    memory.fails.make = 0
    const reason = '连续 '+strikes+' 款制作失败，最近一次：'+problem
    // 人工暂停在先的，留着人工的原因。
    if (!store.paused()) store.pause({at:stamp(),kind:'failures',reason})
    tell('队列已暂停：'+reason)
  }

  // 日志逐条都写。弹出的通知五分钟内最多一条，攒下的并在一起，免得一次断网弹出一串。
  function tell(text:string) {
    deps.log(stamp()+' '+text)
    memory.notice = {at:memory.notice?.at ?? 0,pending:[...(memory.notice?.pending ?? []),text]}
    keep()
    announce()
  }
  function announce() {
    const n = memory.notice
    if (!n?.pending.length || deps.now()-n.at<noticeGap) return
    memory.notice = {at:deps.now(),pending:[]}
    keep()
    deps.notify?.(n.pending.length>1 ? n.pending.length+' 条：'+n.pending.map(text => text.slice(0,60)).join('；') : n.pending[0])
  }
  // 发布的停和放先于条目落盘。中途崩溃时最多多核对一次，不会忘了正在停发。
  const keep = () => store.remember(memory)
  // 连着几款都发不出去，多半是平台、网络或账号的问题。只停发布，制作和封面照常。
  function suspend(problem:string) {
    const now = deps.now(), login = signedOut(problem)
    memory.outage = {at:now,reason:problem,failed:0,nextAt:now+probeGap(0),...(login ? {login} : {})}
    memory.cuts = []
    // 这些失败算在平台头上，不再记到各款作品名下。
    for (const item of items.values()) if (item.publish?.fails) save(item,{publish:{...item.publish,fails:undefined,failedAt:undefined}})
    keep()
    tell('发布已暂停，制作和封面照常。'+(login ? '平台账号登录失效，请重新登录后运行 queue run：' : '15 分钟后试发一款，一直试到恢复：')+problem)
  }
  function missed(o:Outage, problem:string) {
    const before = probeGap(o.failed)
    Object.assign(o,{failed:o.failed+1,reason:problem})
    const gap = probeGap(o.failed)
    o.nextAt = deps.now()+gap
    o.login = signedOut(problem) || undefined
    keep()
    if (o.login) return tell('发布仍停着，平台账号登录失效，请重新登录后运行 queue run：'+problem)
    const text = '第 '+o.failed+' 次试发没有成功，'+gap/minute+' 分钟后再试：'+problem
    if (gap!==before) tell(text)
    else deps.log(stamp()+' '+text)
  }
  // 真的传上去并公开了一款才算恢复。先一款一款发，每成一款加一款。
  function recovered(item:Item, o:Outage) {
    const now = deps.now()
    // 停发期间不算进首发中断的 3 小时。
    for (const other of items.values()) if (other.publish?.stuck!==undefined)
      save(other,{publish:{...other.publish,stuck:other.publish.stuck+now-Math.max(other.publish.stuck,o.at)}})
    Object.assign(memory,{outage:undefined,send:1,cuts:[]})
    keep()
    tell('发布已恢复，'+name(item)+' 已公开。先一次发一款，逐步加回')
  }
  // 这一款没有发出去。返回值是要交给人的原因。
  function lost(item:Item, problem:string):string|undefined {
    const now = deps.now(), o = memory.outage, p = item.publish!
    memory.send = 1
    if (o) {
      if (o.probe===item.id) { o.probe = undefined; missed(o,problem) }
      return
    }
    const fails = (p.fails ?? 0)+1, failedAt = p.fails ? p.failedAt! : now
    if (fails===1 && signedOut(problem)) tell(name(item)+' 没有发出去，平台账号登录失效，请重新登录：'+problem)
    item.publish = {...p,fails,failedAt}
    memory.cuts = [...new Set([...(memory.cuts ?? []),item.id])]
    if (fails>=strikes && (memory.sentAt ?? 0)>=failedAt) {
      memory.cuts = memory.cuts.filter(id => id!==item.id)
      return '其他作品都能发，只有这一款连续 '+fails+' 次没有发出去，请先核对。'+problem
    }
    if (memory.cuts.length>=strikes || fails>=strikes) suspend(problem)
    else keep()
  }
  // 传上去了。open 表示已经公开，否则还在等平台审核。
  function arrived(item:Item, uploaded:boolean, open:boolean, bumpy:boolean) {
    const o = memory.outage
    if (uploaded) {
      Object.assign(memory,{cuts:[],sentAt:deps.now()})
      item.publish = {...item.publish!,fails:undefined,failedAt:undefined}
    }
    if (o) {
      if (open && (uploaded || o.sent?.includes(item.id))) return recovered(item,o)
      if (uploaded) o.sent = [...new Set([...(o.sent ?? []),item.id])]
      if (o.probe===item.id) {
        o.probe = undefined
        if (uploaded) o.nextAt = deps.now()+probeGap(o.failed)
      }
    } else if (bumpy) memory.send = 1
    else if (open && memory.send!==undefined) memory.send = memory.send+1<store.config().publish ? memory.send+1 : undefined
    keep()
  }

  // 十分钟内同一种问题出在哪几款上。封面用的是另一个账号，单独算。
  function near(item:Item, kind:Trouble, from:string, slot?:string) {
    const now = deps.now()
    memory.breaks = [...(memory.breaks ?? []).filter(b => b.item!==item.id && now-b.at<breakFor),{item:item.id,from,at:now,kind,...(slot ? {slot} : {})}]
    return memory.breaks.filter(b => (b.kind ?? 'network')===kind && (b.from==='cover')===(from==='cover'))
  }
  const clock = (at:number) => new Date(at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
  // 下次什么时候试。at 是报错的时刻，队列停过一阵才看到的，重置时间可能已经过去，那就马上试。登录失效的等人。
  function dueAt(kind:Trouble, problem:string, failed:number, at:number, rest:number) {
    const now = deps.now()
    if (kind==='auth') return
    if (kind!=='limit') return now+(kind==='network' ? networkGap : overloadGaps[Math.min(failed,overloadGaps.length-1)]*minute)
    const reset = resetAt(problem,at)
    return reset!==undefined && reset>now ? reset+minute : at+rest
  }
  const later = (nextAt:number|undefined, what:string) => nextAt===undefined ? '请重新登录后运行 queue run' : clock(nextAt)+' '+what

  // 停下制作。各种原因各记各的，在途的不打断，封面和发布照常。
  function wait(kind:Trouble, problem:string, at:number, probing:boolean) {
    const old = memory.waits?.[kind], failed = old && probing ? old.failed+1 : old?.failed ?? 0
    const nextAt = dueAt(kind,problem,failed,at,limitRest)
    // 已经停下后，在途的陆续停下不推迟试跑，只有报出的重置时间更晚时才跟着改。
    if (old && !probing && !(kind==='limit' && resetAt(problem,at) && nextAt!>old.nextAt!)) return
    // 试跑能走到用量或账号这一步，说明其他几样都通了。断网则说明不了别的。
    memory.waits = {...(probing && kind!=='network' ? {} : memory.waits),[kind]:{at:old?.at ?? deps.now(),reason:problem,failed,...(nextAt===undefined ? {} : {nextAt})}}
    // 断网时发布也多半不通：先一次只发一款，新作发之前先探路，免得留下结果不明的提交。
    if (kind==='network' && !memory.outage) memory.send = 1
    keep()
    const text = troubles[kind]+'，制作'+(old ? '仍停着' : '已暂停，封面和发布照常')+'，'+later(nextAt,'放一款试跑')+'：'+problem
    if (!old || (probing && kind==='auth')) tell(text)
    else deps.log(stamp()+' '+text)
  }
  // 单独一款遇上，只等它自己。十分钟内又有一款，或明说整个账号用量到顶，才停下制作。只有一个网站连不上的，按网站暂缓。
  // 模型断线/启动异常若全部集中在同一个槽位，只隔离该槽位，不触发全局断网停产；跨 ≥2 个不同槽位或无槽位归属才判全队断网。
  // 没有别的作品在做、无从比较时，同一款连着两次就算（单槽网络异常除外）。返回 true 表示已经停着，这次不记在条目名下。
  function troubled(item:Item, kind:Trouble, problem:string, from='model', at=deps.now(), slot?:string) {
    const probing = memory.trial?.item===item.id, breaks = near(item,kind,from,slot), froms = new Set(breaks.map(b => b.from))
    if (probing) memory.trial!.item = undefined
    // 这次试跑写过的东西不再算进展，下次从头看。
    if (memory.trial?.tried[item.id]!==undefined) memory.trial.tried[item.id] = deps.now()
    const distinctSlots = new Set(breaks.map(b => b.slot).filter(Boolean))
    const singleSlotNet = kind==='network' && from==='model' && !!slot && froms.size===1 && breaks.every(b => b.slot===slot) && distinctSlots.size===1
    const alone = from==='model' && !singleSlotNet && !!item.cuts && !busy().some(i => i.id!==item.id)
    if (probing || alone || (kind==='limit' && everyone(problem)) || (!singleSlotNet && breaks.length>1 && (froms.has('model') || froms.size>1))) {
      wait(kind,problem,at,probing)
      for (const other of items.values()) if (other.cuts) save(other,{cuts:undefined,nextAt:undefined})
      // 先前单独交给人登录的，一并等着。
      if (kind==='auth') for (const b of breaks) {
        const other = items.get(b.item)
        if (other?.state==='held' && !other.signedAt) save(other,{state:ours(other) ? 'retry' : 'waiting'})
      }
    }
    return from==='model' ? !!memory.waits : !!memory.waits?.network
  }
  // 试跑的那款真的有了进展，或有人要求恢复，才放开。
  function reopen(why:string) {
    const now = deps.now(), {waits,outage,ramp} = memory
    Object.assign(memory,{waits:undefined,trial:undefined,breaks:undefined})
    shift(() => reopened(ramp,{running:busy().length,max:store.config().max,now}))
    // 网络通了，发布也马上试一款，不等满间隔。
    if (waits?.network && outage && !outage.login) outage.nextAt = now
    keep()
    tell('制作已恢复，先同时做 '+ramp.level+' 款，再照常加：'+why)
  }

  // 明确拦截的单条列给人。其余同一网站连着三条都看不了，只暂缓这个网站，隔一阵试一条。
  function unseen(item:Item, problem:string) {
    const site = siteOf(item.input), closed = site ? memory.sites?.[site] : undefined, probing = closed?.probe===item.id
    if (closed && probing) closed.probe = undefined
    if (!site || stopRetry.test(problem) || itself.test(problem)) return fail(item,problem)
    const cut = cutOff(problem)
    if (cut && troubled(item,'network',problem,site)) {
      note(item,'断线，网络恢复后再看：'+problem)
      return save(item,{state:'waiting',problem,nextAt:undefined})
    }
    const tried = (item.unseen ?? 0)+1, now = deps.now()
    const afterwards = {state:'waiting' as const,unseen:tried,problem,nextAt:now+tried*5*minute}
    if (closed) {
      if (probing) Object.assign(closed,{failed:closed.failed+1,reason:problem,nextAt:now+probeGap(closed.failed+1)})
      if (tried>=strikes) return fail(item,problem)
      note(item,'还是看不了，稍后再试：'+problem)
      return save(item,afterwards)
    }
    const streak = [...new Set([...(memory.misses?.[site] ?? []),item.id])]
    memory.misses = {...memory.misses,[site]:streak}
    if (cut && tried<strikes) { note(item,'断线，稍后再看：'+problem); save(item,afterwards) }
    else { save(item,{unseen:tried}); fail(item,problem) }
    if (streak.length<strikes) return
    memory.sites = {...memory.sites,[site]:{at:now,reason:problem,failed:0,nextAt:now+probeGap(0)}}
    for (const id of streak) {
      const other = items.get(id)
      if (other?.state==='failed' && !ours(other) && (other.unseen ?? 0)<strikes) save(other,{state:'waiting',nextAt:now+(other.unseen ?? 1)*5*minute})
    }
    keep()
    tell(site+' 连续 '+strikes+' 条视频看不了，先暂缓这个网站，其他照常。稍后自动再试：'+problem)
  }
  // 看成了一条，说明这个网站能用。
  function watched(item:Item) {
    const site = siteOf(item.input)
    if (!site) return
    if (memory.misses) delete memory.misses[site]
    if (!memory.sites?.[site]) return
    delete memory.sites[site]
    keep()
    tell(site+' 又能看了，接着做它的条目')
  }
  const closedFor = (item:Item):Closed|undefined => {
    const site = item.state==='waiting' && bare(item) && memory.sites ? siteOf(item.input) : undefined
    return site ? memory.sites![site] : undefined
  }

  // 只有自动选槽时才受 auto 影响。查不到绑定的收尾会话一起限速，不影响新作。
  function slotOf(item:Item, problem=item.problem) {
    if (item.fresh || noSlot(problem)) return 'auto'
    const game = ours(item) ? readGame(dirOf(item)) : undefined
    if (game?.handoff) return 'auto'
    const thread = game?.threadId
    const slot = thread && deps.slot?.(thread)
    if (slot) return slot
    const named = game && namedSlot(problem)
    if (named) return named
    if (wrapped(problem)) return 'unknown'
    return thread ? 'bound' : 'auto'
  }
  function readQuotas():Map<string,SlotQuota>|undefined {
    if (deps.slotQuotas) return deps.slotQuotas()
    if (!deps.fullSlots) return
    return new Map([...deps.fullSlots()].map(id => [id,{blocked:true}]))
  }
  const longLimit = (info:SlotQuota|undefined, now:number) =>
    !!info?.blocked && info.resetsAt!==undefined && info.resetsAt-now>handoffWait
  function slotResetAt(key:string, problem:string, at:number, now:number, quotas?:Map<string,SlotQuota>) {
    const info = /^\d+$/.test(key) ? (quotas ?? readQuotas())?.get(key) : undefined
    const parsed = resetAt(problem,at)
    return Math.max(parsed && parsed>now ? parsed : 0,info?.blocked && info.resetsAt && info.resetsAt>now ? info.resetsAt : 0) || undefined
  }
  function park(item:Item, problem:string, nextAt:number, key=slotOf(item,problem), meta?:{since?:number, kind?:'limit'|'network'|'busy'}) {
    const slots = memory.slots ??= {}, old = slots[key]
    slots[key] = {
      ...old,
      nextAt:Math.max(old?.nextAt ?? 0,nextAt),
      ...(meta?.kind ? {kind:meta.kind} : {}),
      ...(meta?.since!==undefined ? {since:old?.kind===meta.kind && old.since!==undefined ? Math.min(old.since,meta.since) : meta.since} : {}),
    }
  }
  function holdSlotLimit(item:Item, problem:string, state:'retry'|'waiting', at:number, key:string) {
    const now = deps.now(), reset = slotResetAt(key,problem,at,now)
    if (state==='waiting' && !wrapped(problem)) {
      if (memory.trial) delete memory.trial.tried[item.id]
      note(item,'制作槽位 '+key+' 已限额，稍后重选槽位：'+problem)
      keep()
      return save(item,{state,problem,cuts:undefined,nextAt:now+minute})
    }
    if (reset && reset-now>handoffWait) {
      if (memory.slots?.[key]) memory.slots[key].nextAt = Math.max(memory.slots[key].nextAt,reset+minute)
      if (memory.trial) delete memory.trial.tried[item.id]
      note(item,'原槽位 '+key+' 长期限额，换新会话续办：'+problem)
      keep()
      return save(item,{state,problem,fresh:true,cuts:undefined,nextAt:undefined})
    }
    const until = reset ? reset+minute : now+limitRest
    park(item,problem,until,key,{kind:'limit'})
    if (memory.trial) delete memory.trial.tried[item.id]
    note(item,(wrapped(problem) ? '原槽位已收尾，' : '原槽位 '+key+' 已限额，')+(reset ? clock(until)+' 后再查' : '15 分钟后再查')+'：'+problem)
    keep()
    return save(item,{state,problem,cuts:undefined,nextAt:undefined})
  }
  function holdSlotOutage(item:Item, problem:string, state:'retry'|'waiting', key:string) {
    const now = deps.now(), old = memory.slots?.[key]
    if (state==='waiting') {
      if (memory.trial) delete memory.trial.tried[item.id]
      note(item,'制作槽位 '+key+' 连接或启动异常，稍后重选槽位：'+problem)
      keep()
      return save(item,{state,problem,cuts:undefined,nextAt:now+minute})
    }
    const since = old?.kind==='network' ? old.since ?? now : now
    if (now-since>=slotOutageHandoff) {
      if (memory.trial) delete memory.trial.tried[item.id]
      note(item,'原槽位 '+key+' 连续异常超过 30 分钟，换新会话续办：'+problem)
      keep()
      return save(item,{state,problem,fresh:true,cuts:undefined,nextAt:undefined})
    }
    park(item,problem,now+networkGap,key,{since,kind:'network'})
    if (memory.trial) delete memory.trial.tried[item.id]
    note(item,'原槽位 '+key+' 连接或启动异常，5 分钟后再试（超 30 分钟自动换新会话）：'+problem)
    keep()
    return save(item,{state,problem,cuts:undefined,nextAt:undefined})
  }

  function again(item:Item, reason:string|undefined, free=false, at=deps.now()) {
    const problem = safeLine(reason || '制作没有完成'), state = ours(item) ? 'retry' : 'waiting'
    // 素材已经备好，以前版本的 make 仍说看不了的，按平常的中断计次。
    if (unwatchable(problem) && bare(item)) return unseen(item,problem)
    const busyKey = slotBusy(problem)
    if (busyKey) {
      const now = deps.now()
      if (memory.trial) delete memory.trial.tried[item.id]
      if (state==='waiting') {
        note(item,'制作槽位 '+busyKey+' 会话已满，稍后重选槽位：'+problem)
        keep()
        return save(item,{state,problem,cuts:undefined,nextAt:now+minute})
      }
      park(item,problem,now+busyRest,busyKey,{kind:'busy'})
      note(item,'原槽位 '+busyKey+' 会话已满，2 分钟后再试：'+problem)
      keep()
      return save(item,{state,problem,cuts:undefined,nextAt:undefined})
    }
    if (waiterCut(problem)) {
      if (memory.trial) delete memory.trial.tried[item.id]
      note(item,'等待连接中断，2 分钟后自动续办：'+problem)
      keep()
      return save(item,{state,problem,cuts:undefined,nextAt:deps.now()+busyRest})
    }
    if (wrapped(problem) || noSlot(problem)) {
      const now = deps.now()
      if (wrapped(problem)) return holdSlotLimit(item,problem,state,at,slotOf({...item,fresh:undefined},problem))
      park(item,problem,now+limitRest,'auto')
      // 同时在试全局故障的，不能拿这次被收尾的回合当作恢复依据。
      if (memory.trial) delete memory.trial.tried[item.id]
      note(item,'暂无可选制作槽位，15 分钟后再查：'+problem)
      keep()
      return save(item,{state,problem,cuts:undefined,nextAt:undefined})
    }
    // 上游、网络和账号的问题不占续办次数，也不算作品失败。
    const kind = unwatchable(problem) ? undefined : troubleOf(problem)
    if (kind==='limit') {
      const key = slotOf({...item,fresh:undefined},problem)
      const hit = /^\d+$/.test(key) ? key : namedSlot(problem)
      if (hit) return holdSlotLimit(item,problem,state,at,hit)
      if (state==='waiting' && [...(readQuotas()?.values() ?? [])].some(q => !q.blocked)) {
        if (memory.trial) delete memory.trial.tried[item.id]
        note(item,'该制作槽位已限额，稍后重选槽位：'+problem)
        keep()
        return save(item,{state,problem,cuts:undefined,nextAt:deps.now()+minute})
      }
    }
    if (kind) {
      const key = kind==='network' ? slotOf({...item,fresh:undefined},problem) : undefined
      const slotKey = key && /^\d+$/.test(key) ? key : undefined
      if (troubled(item,kind,problem,'model',at,slotKey)) {
        note(item,troubles[kind]+'，恢复后按原编号续办：'+problem)
        return save(item,{state,problem,cuts:undefined,nextAt:undefined})
      }
      if (kind==='network' && slotKey) return holdSlotOutage(item,problem,state,slotKey)
      if (kind==='auth') return handOver(item,'登录后用 queue retry 续办：'+problem)
      // 别的作品都正常、只有它反复断线或报错的，续办几次后交给人。用量总会恢复，一直等。
      const cuts = (item.cuts ?? 0)+1, gap = kind==='limit' ? limitRest : 5*minute
      if (kind==='limit' || cuts<=strikes) {
        note(item,troubles[kind]+'，'+gap/minute+' 分钟后自动续办：'+problem)
        return save(item,{state,problem,cuts,nextAt:deps.now()+gap})
      }
      if (item.retries>=retries) return handOver(item,'其他作品都正常，只有这一款反复遇上：'+problem)
    }
    if (free || item.retries<retries) {
      const used = item.retries+(free ? 0 : 1)
      note(item,'未完成，稍后自动续办：'+problem)
      return save(item,{state,problem,retries:used,nextAt:deps.now()+(free ? 0 : used*5*minute)})
    }
    fail(item,problem)
  }
  // 不是作品的问题，但要人看一眼。不计入连续失败。
  function handOver(item:Item, why:string) {
    save(item,{state:'held',problem:why})
    tell(name(item)+' 制作要人工处理：'+why)
  }
  function fail(item:Item, problem:string) {
    note(item,'失败：'+problem)
    save(item,{state:'failed',problem})
    // 几条视频连着看不了，不影响其余的。
    if (!unwatchable(problem)) strike(problem)
  }

  // 没登录也照常取，只是告诉人登录后能更清楚。
  function clearer(site:string, size?:string, level?:string) {
    if (!level) return
    const today = day(deps.now()), told = memory.login?.[site]?.day===today
    memory.login = {...memory.login,[site]:{level,day:today}}
    keep()
    if (!told) tell(site+' 登录后能取到 '+level+' 的素材，现在先用 '+(size ?? '能取到的最高清晰度')+'，不影响制作。要更清楚，运行 npm run -s v4 -- login https://www.'+site+'/')
  }

  // 第一步，备素材。不用模型，也不占制作名额。什么时候再试、要不要暂缓整个网站，都由队列定。
  async function prepare(item:Item) {
    save(item,{state:'preparing',nextAt:undefined,problem:undefined})
    note(item,'开始备素材')
    const closed = memory.sites?.[siteOf(item.input)!]
    if (closed) { closed.probe = item.id; keep() }
    const reply = await deps.call(['material','get',item.input],item.id+'-material')
    if (reply.stopped) return
    const {id,state,size,login} = (reply.out ?? {}) as {id?:string,state?:string,size?:string,login?:string}
    if (state!=='ready' || !id) return again(item,state ? '测评无法观看：'+(reply.problem ?? '素材没有取到') : reply.problem)
    watched(item)
    useMaterial(item,id,size,login)
    // 试跑的是素材：网站连上了。制作只因断网停着的，马上放一款去试，有进展才放开。
    if (memory.trial?.item!==item.id || !memory.waits?.network) return
    memory.trial.item = undefined
    if (Object.keys(memory.waits).length>1) delete memory.waits.network
    else memory.waits.network.nextAt = deps.now()
    keep()
  }

  function useMaterial(item:Item, id:string, size?:string, login?:string) {
    note(item,'素材已备好'+(size ? '，'+size : ''))
    clearer(siteOf(item.input)!,size,login)
    save(item,{state:'waiting',material:id,nextAt:undefined,problem:undefined,unseen:undefined})
  }

  // 第二步，拿备好的素材制作。
  async function start(item:Item) {
    const slot = memory.slots?.[slotOf(item)]
    if (slot) slot.probe = item.id
    const resuming = ours(item)
    const freshStart = !resuming ? deps.now() : undefined
    const prevFreshAt = memory.lastFreshAt
    if (freshStart!==undefined) memory.lastFreshAt = freshStart
    // 先把编号写进条目再派发。中途崩溃后沿用同一编号，最多只会建出一款。
    if (!resuming && (!item.gameId || existsSync(dirOf(item))))
      item.gameId = nextGameId(library,new Date(deps.now()),[...items.values()].flatMap(i => i.gameId ?? []))
    save(item,{state:'starting',startedAt:deps.now(),nextAt:undefined,problem:undefined})
    note(item,resuming ? '续办' : '开始制作')
    // 传给 make 的还是原链接，它从素材库里找到备好的那份。固定用以前版本的条目不认识素材编号，也能照旧做。
    // 内购的选择在加入队列时已定，两种都写明，不随 make 的默认值改变。
    const {localOnly,blind,iap,noTag,kind} = item.options
    const fresh = item.fresh
    const reply = await deps.call(resuming ? ['resume',item.gameId!,...(fresh ? ['--fresh-session'] : []),...scope(item,true),'--detach'] :
      ['make',item.input,'--id',item.gameId!,'--queue',item.id,'--detach',
        ...(localOnly ? ['--local-only'] : []),...scope(item,false),...(blind ? ['--blind'] : []),iap ? '--iap' : '--no-iap',...(noTag ? ['--no-tag'] : []),...(kind ? ['--kind',kind] : [])],item.id+'-start',
      !resuming && item.version ? {[versionKey]:item.version} : undefined)
    if (reply.stopped) return
    if (ours(item)) return save(item,{state:'making',fresh:undefined})
    if (freshStart!==undefined && memory.lastFreshAt===freshStart) memory.lastFreshAt = prevFreshAt
    if (existsSync(dirOf(item))) {
      // 编号刚被手动制作占用，换一个重来。
      item.gameId = undefined
      return save(item,{state:'waiting'})
    }
    again(item,reply.problem)
  }

  const status = async (item:Item) => (await deps.call(['status',item.gameId!],item.id+'-status')).out
  // 制作进程已经结束，按作品记录决定下一步。
  async function settle(item:Item) {
    const dir = dirOf(item), left = background(dir)
    // 刚建档，后台进程还没接手。
    if (!left && deps.now()-Date.parse(readGame(dir).createdAt)<minute) return
    const s = await status(item)
    if (!s || writer(dir)!==undefined) return
    const {turns,late,pace} = timings(dir)
    overran(item,late)
    save(item,{turns,late})
    // 重启打断的不算作品的失败，不占续办次数。返修后仍未通过的不自动再返修，等人决定。
    // 人工重试后先查是否已签收，若仍未签收直接入待续办，不再把重试前的旧报错算到当前槽位头上。
    if (!s.current) {
      if (!item.startedAt && s.resume && !needsDecision(dir,readGame(dir))) return save(item,{state:'retry',problem:undefined,nextAt:undefined})
      return s.resume && !needsDecision(dir,readGame(dir)) ? again(item,left?.problem ?? s.problem,!!left && !left.endedAt && Date.parse(left.startedAt)<bootedAt(),left?.endedAt ? Date.parse(left.endedAt) : undefined)
        : fail(item,safeLine(s.problem ?? left?.problem ?? '制作没有完成'))
    }
    memory.fails.make = 0
    if (!item.signedAt && pace!==undefined) paced(memory.ramp,pace)
    const signedAt = item.signedAt ?? deps.now()
    if (s.localOnly) { note(item,'已签收，仅本地'); return save(item,{state:'done',signedAt,problem:undefined}) }
    if (s.acceptance?.evidence?.core!=='verified') {
      note(item,'已签收，首个核心操作未证实，留在本地')
      return save(item,{state:'held',signedAt,problem:'首个核心操作未证实，请试玩确认后手动 publish'})
    }
    note(item,'已签收，等待发布')
    save(item,{state:'signed',signedAt,problem:undefined,nextAt:undefined})
  }

  // 首发前先把封面画好固定，发布名额只用来联系平台。已写过平台的不再画，记录异常的交给 publish 报出原因。
  function covered(item:Item) {
    try { const dir = dirOf(item); return !!(readPin(dir,item.gameId!) || latest(dir,'staging') || latest(dir,'prod')) } catch { return true }
  }
  async function draw(item:Item) {
    save(item,{state:'covering',problem:undefined,nextAt:undefined})
    note(item,'开始画封面')
    const reply = await deps.call(['cover',item.gameId!,'--ensure'],item.id+'-cover')
    if (!reply.stopped) await settleCover(item,reply.problem)
  }
  // 封面没画成只影响这一款，不计入连续失败，也不暂停制作和其他作品的发布。
  async function settleCover(item:Item, reason?:string) {
    const c = memory.cover, probing = c?.tried[item.id]!==undefined
    if (covered(item)) {
      if (probing) { memory.cover = undefined; keep(); tell('封面已恢复，'+name(item)+' 画成了') }
      note(item,'封面已固定，等待发布')
      return save(item,{state:'signed',cover:undefined,problem:undefined,nextAt:undefined})
    }
    const problem = safeLine(reason || '封面没有画完'), tries = item.cover?.tries ?? 0
    // 断网期间没画成的，报错写法各样，都算断网。
    const kind = troubleOf(problem,true) ?? (memory.waits?.network ? 'network' : undefined)
    if (kind) {
      const cuts = (item.cover?.cuts ?? 0)+1, both = near(item,kind,'cover').length>1
      const alone = cuts>1 && ![...items.values()].some(i => i.state==='covering' && i.id!==item.id)
      if (c || both || alone || kind==='limit' || kind==='auth' || memory.waits?.network) {
        rest(kind,problem,probing)
        return save(item,{state:'signed',problem,cover:tries ? {tries} : undefined})
      }
      if (cuts<=strikes) {
        note(item,'封面没有画成，'+troubles[kind]+'，5 分钟后再试：'+problem)
        return save(item,{state:'signed',cover:{tries,cuts},problem,nextAt:deps.now()+5*minute})
      }
    }
    if (tries>=coverWaits.length) {
      note(item,'封面要人工处理：'+problem)
      return save(item,{state:'held',problem:'发布前画封面 '+(tries+1)+' 次没有完成：'+problem})
    }
    note(item,'封面没有画成，'+coverWaits[tries]+' 分钟后再试：'+problem)
    save(item,{state:'signed',cover:{tries:tries+1},problem,nextAt:deps.now()+coverWaits[tries]*minute})
  }

  // 停画封面。画封面的账号或网络有问题，换一款也画不成。制作和已有封面的发布照常。
  function rest(kind:Trouble, problem:string, probing:boolean) {
    const old = memory.cover, failed = old && probing ? old.failed+1 : 0, nextAt = dueAt(kind,problem,failed,deps.now(),coverRest)
    if (old && !probing) return
    memory.cover = {kind,at:old?.at ?? deps.now(),reason:problem,failed,tried:old?.tried ?? {},...(nextAt===undefined ? {} : {nextAt})}
    keep()
    const text = '封面'+(old ? '仍停着' : '已停画，制作和发布照常')+'，'+troubles[kind]+'，'+later(nextAt,'再画一张试试')+'：'+problem
    if (!old || kind==='auth') tell(text)
    else deps.log(stamp()+' '+text)
  }

  // 直接读回执，不受作品所用工坊版本的影响。
  const receipts = (item:Item) => (['staging','prod'] as const).flatMap(target => {
    try { return latest(dirOf(item),target) ?? [] } catch { return [] }
  })
  async function publish(item:Item) {
    const before = item.publish ?? {since:deps.now(),tries:0}, known = receipts(item)
    save(item,{state:'publishing',problem:undefined,nextAt:undefined,
      publish:{...before,day:before.day ?? day(deps.now()),seen:known.map(r => r.releaseId)}})
    note(item,(memory.outage?.probe===item.id ? '试发，' : '')+(before.day ? '核对发布' : '开始发布'))
    // 新建项目时丢了回复要人核对。平台不稳时先只读查一次，查不通就不建。
    if (!known.length && (memory.outage || memory.send!==undefined)) {
      const ping = await deps.call(['queue','ping'],item.id+'-ping')
      if (ping.stopped) return
      if (ping.code) {
        const problem = safeLine(ping.problem || '联系不上平台'), hand = lost(item,problem)
        const back = {...item.publish!,day:before.day}
        return hand ? hold(item,hand,back) : save(item,{state:'signed',problem,publish:back,nextAt:deps.now()+10*minute})
      }
      // 探路时人工暂停了，就不再往下发。
      if (store.paused()) {
        if (memory.outage?.probe===item.id) { memory.outage.probe = undefined; keep() }
        return save(item,{state:'signed',publish:{...item.publish!,day:before.day}})
      }
    }
    // 审核慢时不占着发布名额干等，两分钟没结果就先放下，稍后只查询原任务。
    const reply = await deps.call(['publish',item.gameId!,...scope(item,true)],item.id+'-publish',
      {CONTENT_RSI_V4_REVIEW_WAIT_MS:process.env.CONTENT_RSI_V4_REVIEW_WAIT_MS ?? String(2*minute),
        // 原交付没释放时同样先放下，十分钟后再核对，核实安全才由 publish 重传一次。
        CONTENT_RSI_V4_RETRY_WAIT_MS:process.env.CONTENT_RSI_V4_RETRY_WAIT_MS ?? '0'})
    if (!reply.stopped) await settlePublish(item,reply.problem)
  }
  function hold(item:Item, why:string, publish=item.publish) {
    save(item,{state:'held',problem:why,publish})
    tell(name(item)+' 发布要人工处理：'+why)
  }
  async function settlePublish(item:Item, reason?:string) {
    const busy = () => {
      if (writer(dirOf(item))===undefined) return false
      // 人工另起的发布还在跑，它占着作品。等它结束再核对，不算失败。
      if (memory.outage?.probe===item.id) { memory.outage.probe = undefined; keep() }
      note(item,'另一个发布进程还在运行，等它结束')
      save(item,{state:'signed',problem:'另一个发布进程还在运行',nextAt:deps.now()+minute})
      return true
    }
    if (busy()) return
    const s = await status(item)
    if (!s || busy()) return
    const known = item.publish?.seen, sent = known ? receipts(item).filter(r => !known.includes(r.releaseId)) : []
    const uploaded = sent.length>0, bumpy = sent.some(r => !!r.retried?.length)
    if (s.publication==='live') {
      arrived(item,uploaded,true,bumpy)
      note(item,'正式号已公开'+(s.tag?.next ? '，标签队列待补交：'+(s.tag.problem ?? '登记中断') : ''))
      return save(item,{state:'live',problem:undefined})
    }
    if (s.publication==='staging-live') {
      arrived(item,uploaded,true,bumpy)
      note(item,'测试号已公开，按档案不发正式号')
      return save(item,{state:'staged',problem:undefined})
    }
    const problem = safeLine(reason || s.problem || '发布未完成')
    // 平台已经不认旧版，马上去装新版。
    if (memory.creator && problem.includes('需要升级本机 Loopit CLI')) memory.creator.nextAt = deps.now()
    const ends = [s.releases?.staging,s.releases?.prod].flatMap(r => r ? [r as {status:string,next?:string}] : [])
    const states = ends.map(r => r.status)
    item.publish ??= {since:deps.now(),tries:0}
    // 只有断线、超时、平台或账号的问题才算没发出去。作品自己的问题只留在这一款。
    const cut = sent.find(r => r.status!=='live' && r.status!=='in_review')
    // 查旧任务时可能没有新回执。已删除的正式号只停本作，其他作品照常分号。
    if (problem.includes(refusedOfficial) || cut?.diagnostic?.detail?.startsWith(refusedOfficial)) {
      if (memory.outage?.probe===item.id) { memory.outage.probe = undefined; keep() }
      return hold(item,reason ? problem : cut?.diagnostic?.detail ?? problem)
    }
    const down = disrupted(cut?.diagnostic) || (!!s.releases && !sent.length && (barred.test(problem) || signedOut(problem)))
    const hand = down ? lost(item,problem) : undefined
    const o = memory.outage, up = sent.some(r => r.status==='live')
    if (!down && (up || sent.some(r => r.status==='in_review'))) arrived(item,true,!!o && up,bumpy)
    else if (!down && o?.probe===item.id) {
      // 平台还占用着、作品自己有问题或还在审核，都说明不了平台好没好，不算一次试发，马上换一款。
      o.probe = undefined
      if (unread.test(problem)) missed(o,problem)
      else keep()
    }
    const p = {...item.publish}
    // 没有写过平台的不占当天名额。
    if (s.releases && !states.length) p.day = undefined
    if (hand) return hold(item,hand,p)
    const open = ends.filter(r => r.status!=='live' && r.status!=='in_review')
    if (open.length && open.every(r => r.next)) {
      // 重新上传过就是另一笔交付，从头计时。停发期间不计时，恢复时扣掉。
      const stuck = uploaded ? deps.now() : p.stuck ?? deps.now()
      if (!memory.outage && deps.now()-stuck>releaseLimit) return hold(item,'首发中断超过 3 小时仍不能确认安全，请先核对回执。'+problem)
      note(item,'首发未完成，稍后先核对再续办：'+problem)
      return save(item,{state:'signed',publish:{...p,stuck},problem,nextAt:deps.now()+10*minute})
    }
    if (open.length) return hold(item,'提交结果未确认，队列不会重发，请先核对回执。'+problem)
    p.stuck = undefined
    if (down) return save(item,{state:'signed',publish:p,problem,nextAt:deps.now()+10*minute})
    if (states.includes('in_review')) {
      if (deps.now()-p.since>reviewLimit) return hold(item,'平台审核超过 24 小时',p)
      return save(item,{state:'signed',publish:p,problem:'平台审核中',nextAt:deps.now()+10*minute})
    }
    if (p.tries>=retries) return hold(item,problem,p)
    note(item,'发布未完成，稍后再试：'+problem)
    save(item,{state:'signed',publish:{...p,tries:p.tries+1},problem,nextAt:deps.now()+10*minute})
  }

  // 人工发布过的作品也认，不再列为待处理。仅测试号的作品之后由人工转了正式号，也在这里认出来。
  function published(item:Item):'live'|'staged'|undefined {
    try {
      const dir = dirOf(item), {current,stagingOnly} = readGame(dir), staging = latest(dir,'staging'), prod = latest(dir,'prod')
      const open = (r:typeof prod) => !!current && r?.status==='live' && r.digest===current.digest
      if (staging && !open(staging)) return
      return open(prod) ? 'live' : stagingOnly && staging && !prod ? 'staged' : undefined
    } catch { return }
  }
  function load() {
    for (const item of store.list()) if (!items.has(item.id)) items.set(item.id,item)
  }
  function requests() {
    load()
    // 旧队列把单槽收尾或单槽/单组织限额记成了全局限额。按原会话拆回单槽等待或换新会话，保留并存的断网、登录等等待。
    const waits = memory.waits
    if (waits?.limit) {
      const now = deps.now()
      const limitItems = [...items.values()].filter(i => (i.state==='retry' || i.state==='waiting') && (wrapped(i.problem) || limited(i.problem)))
      const slotBound = (i:Item) => /^\d+$/.test(slotOf({...i,fresh:undefined},i.problem))
      const quotas = deps.slot ? readQuotas() : undefined
      const slotOnly = wrapped(waits.limit.reason) || (!!deps.slot && (
        (limitItems.length>0 && limitItems.every(slotBound)) ||
        (limitItems.length===0 && [...(quotas?.values() ?? [])].some(q => !q.blocked))
      ))
      if (slotOnly) {
        for (const i of limitItems) {
          const key = slotOf({...i,fresh:undefined},i.problem)
          const reset = slotResetAt(key,i.problem ?? '',waits.limit.at,now,quotas)
          if (ours(i) && /^\d+$/.test(key) && reset && reset-now>handoffWait) save(i,{fresh:true,nextAt:undefined})
          else park(i,i.problem!,reset ? reset+minute : (waits.limit.nextAt ?? now),key)
        }
        delete waits.limit
        if (!Object.keys(waits).length) { memory.waits = undefined; memory.trial = undefined }
        memory.breaks = memory.breaks?.filter(b => b.kind!=='limit' || b.from!=='model')
        keep()
      }
    }
    // 旧队列把单槽启动/连接异常记成了全局断网。若受影响条目全在同一槽位，拆回单槽隔离（超 30 分钟直接换新会话）。
    if (waits?.network && deps.slot) {
      const now = deps.now()
      const netItems = [...items.values()].filter(i => i.state==='retry' && troubleOf(i.problem ?? '')==='network')
      const netSlots = new Set(netItems.map(i => slotOf({...i,fresh:undefined},i.problem)))
      const onlySlot = netItems.length>0 && netSlots.size===1 ? [...netSlots][0] : undefined
      if (onlySlot && /^\d+$/.test(onlySlot)) {
        for (const i of netItems) {
          if (now-waits.network.at>=slotOutageHandoff) save(i,{fresh:true,nextAt:undefined})
          else park(i,i.problem!,waits.network.nextAt ?? now+networkGap,onlySlot,{since:waits.network.at,kind:'network'})
        }
        delete waits.network
        if (!Object.keys(waits).length) { memory.waits = undefined; memory.trial = undefined }
        memory.breaks = memory.breaks?.filter(b => b.kind!=='network' || b.from!=='model')
        keep()
      }
    }
    for (const r of store.take()) {
      if (r.op==='fill') {
        if (r.max===store.config().max) shift(() => fill(memory.ramp,r.max,deps.now()))
        continue
      }
      if (r.op==='probe') {
        if (memory.outage) Object.assign(memory.outage,{nextAt:deps.now(),login:undefined})
        for (const stop of [...Object.values(memory.waits ?? {}),...(memory.cover ? [memory.cover] : [])]) stop.nextAt = deps.now()
        for (const closed of Object.values(memory.sites ?? {})) closed.nextAt = deps.now()
        keep()
        continue
      }
      const {op,item:id,stagingOnly,version} = r
      const item = items.get(id)
      if (!item) continue
      if (op==='drop' && !['publishing','live','done'].includes(item.state)) { note(item,'移出队列'); save(item,{state:'dropped'}) }
      if (op==='retry' && ['failed','held','dropped'].includes(item.state)) {
        note(item,'人工要求重试')
        // 因上游或账号的问题交给人的，记录里还是上次的报错，直接续办，不再照它判断。
        const handed = item.state==='held' && !item.signedAt
        item.state = 'waiting'
        if (stagingOnly) item.options = {...item.options,stagingOnly}
        if (version) item.version = version
        // 返修后仍未通过的直接续办，先复验再返修一次。其余已建档的先按作品记录判断。
        const state = !ours(item) ? 'waiting' : handed || needsDecision(dirOf(item),readGame(dirOf(item))) ? 'retry' : 'making'
        const closed = state==='waiting' && memory.sites?.[siteOf(item.input) ?? '']
        if (closed) closed.nextAt = deps.now()
        save(item,{state,...(state==='waiting' ? {material:undefined} : {}),retries:0,startedAt:undefined,fresh:undefined,nextAt:undefined,problem:undefined,cover:undefined,cuts:undefined,unseen:undefined,
          publish:item.publish && {...item.publish,since:deps.now(),tries:0,stuck:undefined,fails:undefined,failedAt:undefined}})
      }
    }
  }

  // 制作停着时一次放一款试跑，有了进展就放开。因别的原因停下、迟迟没有进展的说明不了什么，换一款再试。
  function probe(next:Item|undefined, source:Item|undefined, open:boolean) {
    const now = deps.now(), waits = memory.waits!, trial = memory.trial ??= {tried:{}}
    const running = (id:string) => ['preparing','starting','making'].includes(items.get(id)?.state ?? '')
    for (const [id,at] of Object.entries(trial.tried)) {
      const item = items.get(id)
      if (item && ours(item) && advanced(dirOf(item),workOf(item),at,now)) return reopen(name(item)+' 试跑有了进展')
    }
    if (trial.item && running(trial.item) && (jobs.has(trial.item) || now-trial.tried[trial.item]<probeLimit)) return
    trial.item = undefined
    const due = Object.values(waits).every(w => w.nextAt!==undefined && now>=w.nextAt)
    // 没有要制作的了，剩下的是封面和发布，不用再记着。下次遇上会重新停下。
    if (due && ![...items.values()].some(i => ['retry','preparing','starting','making'].includes(i.state) || (i.state==='waiting' && !closedFor(i)))) {
      Object.assign(memory,{waits:undefined,trial:undefined})
      return deps.log(stamp()+' 没有等待制作的作品，制作不再停着')
    }
    // 别的原因还没到时间时，先拿素材试网络。
    const pick = due ? next ?? source : waits.network && now>=waits.network.nextAt! ? source : undefined
    if (!pick || !open || Object.keys(trial.tried).filter(running).length>=lowest(store.config().max)) return
    trial.item = pick.id
    trial.tried[pick.id] = now
    keep()
    note(pick,'试跑，看'+Object.keys(waits).map(kind => troubles[kind as Trouble]).join('、')+'是否恢复')
    job(pick,() => bare(pick) ? prepare(pick) : start(pick))
  }
  // 停着时的顺序：上次试得最早的先来，没试过的排最前。
  const rotate = (list:Item[], tried:Record<string,number>) => list.toSorted((a,b) => (tried[a.id] ?? 0)-(tried[b.id] ?? 0))

  // 新版备好前后都不影响制作和封面。备好后先不发新的，等在发的发完再切换，免得一次交付用了两版工具。
  async function follow() {
    const {ready,failed = 0,problem:old} = memory.creator ?? {}
    const reply = await deps.call(['creator','update',...(ready ? ['--now'] : [])],'creator')
    if (reply.stopped) return
    const out = reply.out ?? {}, now = deps.now()
    if (out.updated) {
      if (memory.outage) memory.outage.nextAt = now
      else memory.send = 1
      tell('Creator 已升级到 '+out.latest+'，先发一款确认，再逐步加回。底座要不要跟进，可以让 Claude 检查更新')
    }
    if (reply.code) {
      const problem = safeLine(reply.problem || '没有查到 Creator 的最新版本')
      memory.creator = {failed:failed+1,nextAt:now+probeGap(failed),problem}
      // 同一个原因只提醒一次。没有结果的多半是断网，只记日志。
      if (out.problem && problem!==old) tell(problem)
      else deps.log(stamp()+' 检查 Creator 新版没有成功：'+problem)
    } else memory.creator = {failed:0,nextAt:now+(out.ready ? 0 : creatorGap),...(out.ready ? {ready:out.ready} : {})}
    keep()
  }

  // 每个槽位到点只放一款。有交付或实际写入才恢复同槽其余作品。遇长期限额（>5h）或连续连接/启动异常（>30m）的直接换新会话，不再干等或空转。
  function checkSlots(now:number) {
    const slots = memory.slots
    if (!slots) return
    let quotas:Map<string,SlotQuota>|undefined
    const getQuotas = () => quotas ??= readQuotas()
    for (const item of items.values()) {
      if (item.state!=='retry' || item.fresh) continue
      const key = slotOf(item)
      if (!/^\d+$/.test(key) || !slots[key]) continue
      const stop = slots[key]
      if (stop.kind==='network' && stop.since!==undefined && now-stop.since>=slotOutageHandoff) {
        note(item,'原槽位 '+key+' 连续异常超过 30 分钟，切为换新会话续办')
        save(item,{fresh:true,nextAt:undefined})
      } else if (longLimit(getQuotas()?.get(key),now) || (stop.kind!=='network' && stop.kind!=='busy' && stop.nextAt-minute-now>handoffWait)) {
        note(item,'原槽位 '+key+' 长期限额，切为换新会话续办')
        save(item,{fresh:true,nextAt:undefined})
      }
    }
    const pending = new Set([...items.values()].filter(i => i.state==='waiting' || i.state==='retry').map(i => slotOf(i)))
    for (const [key,stop] of Object.entries(slots)) {
      const trial = stop.probe && items.get(stop.probe)
      if (trial && (trial.state==='starting' || trial.state==='making')) {
        if (!jobs.has(trial.id) && ours(trial) && advanced(dirOf(trial),workOf(trial),trial.startedAt!,now)) delete slots[key]
        continue
      }
      if ((trial && trial.signedAt) || !pending.has(key)) { delete slots[key]; continue }
      stop.probe = undefined
      if (now<stop.nextAt) continue
      if (/^\d+$/.test(key)) {
        const info = getQuotas()?.get(key)
        if (info?.blocked) stop.nextAt = Math.max(now+minute,info.resetsAt && info.resetsAt>now ? info.resetsAt+minute : now+minute)
      }
    }
    if (!Object.keys(slots).length) memory.slots = undefined
  }

  function tick() {
    const now = deps.now()
    requests()
    const config = store.config()
    announce()
    const all = [...items.values()]
    if (deps.creator && !jobs.has('creator') && now>=(memory.creator?.nextAt ?? 0) && !(memory.creator?.ready && all.some(i => i.state==='publishing')))
      jobs.set('creator',follow().catch(e => deps.log(stamp()+' 检查 Creator 新版出错：'+safeLine(String(e)))).finally(() => jobs.delete('creator')))
    for (const item of all) {
      if (jobs.has(item.id)) continue
      if (item.state==='starting') save(item,{state:ours(item) ? 'making' : 'waiting'})
      // 上一个队列进程留下的取素材命令可能还在跑，再要一次会等它的结果。
      if (item.state==='preparing') save(item,{state:'waiting'})
      // 独立取材可能已完成。读本地不等网站解禁，也不能据此判断网站已恢复。
      if (deps.materials && item.state==='waiting' && bare(item)) {
        try {
          const id = idOf(item.input), m = deps.materials.get(id)
          if (m?.id===id && m.state==='ready' && deps.materials.reference(m)) useMaterial(item,id,m.size,m.login)
        } catch (e) { note(item,'读取本地素材失败：'+safeLine(String(e))) }
      }
      if (item.state==='making' && writer(dirOf(item))===undefined) job(item,() => settle(item))
      else if (item.state==='covering' && writer(dirOf(item))===undefined) job(item,() => settleCover(item))
      else if (item.state==='publishing' && writer(dirOf(item))===undefined) job(item,() => settlePublish(item))
      else if (['held','failed','staged'].includes(item.state) && item.gameId) {
        const state = published(item)
        if (!state || state===item.state) continue
        note(item,'已由人工发布，'+(state==='live' ? '正式号' : '测试号')+'已公开')
        save(item,{state,problem:undefined})
      }
    }
    const making = busy()
    if (now-measured>=30*1000 && making.length) {
      measured = now
      const seen = deps.usage(making.filter(ours).map(i => ({id:i.id,work:workOf(i),pid:writer(dirOf(i)) || undefined})))
      using = new Map([...seen].map(([id,u]) => [id,inGB(u.memoryMB)]))
      for (const item of making) {
        const u = seen.get(item.id), old = item.usage
        if (u && (!old || u.memoryMB>old.memoryMB || u.cores>old.cores))
          save(item,{usage:{memoryMB:Math.max(u.memoryMB,old?.memoryMB ?? 0),cores:Math.max(u.cores,old?.cores ?? 0)}})
        if (ours(item)) overran(item,timings(dirOf(item)).late)
      }
    }
    const isDue = (i:Item) => !jobs.has(i.id) && (i.nextAt ?? 0)<=now
    const due = (state:Item['state']) => all.filter(i => i.state===state && isDue(i))
    for (const [site,closed] of Object.entries(memory.sites ?? {})) {
      // 崩溃前没试完的重新选一条。没有条目在等这个网站了，就不用再记着。
      if (closed.probe && !jobs.has(closed.probe)) closed.probe = undefined
      if (!all.some(i => (i.state==='waiting' || i.state==='preparing') && bare(i) && siteOf(i.input)===site)) { delete memory.sites![site]; delete memory.misses?.[site] }
    }
    // 续办优先。暂缓的网站到时间放一条，试得最少的先来，其余等它看成。
    const queued = due('waiting'), links = queued.filter(bare)
    const trial = links.filter(i => { const c = closedFor(i); return c && !c.probe && now>=c.nextAt })
      .sort((a,b) => (a.unseen ?? 0)-(b.unseen ?? 0))[0]
    const sources = [...(trial ? [trial] : []),...links.filter(i => !closedFor(i))]
    // 先排除需要等原槽位的会话，再决定能否拿新作试跑。
    if (!store.paused()) checkSlots(now)
    let blocked = 0
    const available = (i:Item) => {
      const stop = memory.slots?.[slotOf(i)]
      if (!stop || (!stop.probe && now>=stop.nextAt)) return true
      blocked++
      return false
    }
    const resumable = all.filter(i => i.state==='retry' && available(i))
    const retry = resumable.filter(isDue), fresh = queued.filter(i => !bare(i) && available(i)), few = resumable.length<2
    const g = deps.gauge(), strain = strainOf(g,config), {ramp} = memory
    const load = Math.max(g.load,g.lately)
    const fastGap = deps.fastFreshGap ?? defaultFastFreshGap()
    const freshEvery = making.length<opening && !strain && load<calm(config.load) ? fastGap : freshGap
    const pacedAt = !ramp.fill && making.length>0 && freshEvery>0 && memory.lastFreshAt!==undefined && now<memory.lastFreshAt+freshEvery
      ? memory.lastFreshAt+freshEvery : undefined
    const next = memory.waits
      ? rotate([...retry,...(few ? fresh.slice(0,1) : [])],memory.trial?.tried ?? {})[0]
      : retry[0] ?? (pacedAt===undefined ? fresh[0] : undefined)
    const each = perGame(making.flatMap(i => using.get(i.id) ?? []))
    // 已测到的在途作品已反映在当前可用内存里，不再重复按 3 GB 叠加预留；只为启动中和还没测到的作品预留一份。
    if (ramp.level!==config.max) delete ramp.fill
    const reserve = making.filter(i => i.state==='starting' || !using.has(i.id)).map(() => 0)
    const room = roomFor(g.freeGB,config.memory,each,reserve)
    const waiting = !!(retry[0] ?? fresh[0]) && !store.paused() && !memory.waits
    const full = shift(() => observe(ramp,{strain,load:Math.max(g.load,g.lately),limit:config.load,running:making.length,waiting,room,max:config.max,now}))
    if (!memory.waits && !all.some(i => ['waiting','preparing','retry','starting','making'].includes(i.state) && !closedFor(i))) {
      shift(() => rested(ramp,config.max,now))
      delete memory.lastFreshAt
    }
    const fetched = all.filter(i => i.state==='preparing').length
    const pacedHold = pacedAt!==undefined && !retry[0] && making.length<ramp.level
      ? '错峰发车，'+clock(pacedAt)+' 后再开新款' : undefined
    memory.hold = memory.waits ? '制作停着：'+Object.entries(memory.waits).map(([kind,w]) => troubles[kind as Trouble]+'，'+later(w.nextAt,'放一款试跑')).join('；')
      : !waiting && blocked ? blocked+' 款等待制作槽位，其他槽位照常'
      : !waiting ? (fetched && !store.paused() ? '没有备好的素材可做，正在备 '+fetched+' 条' : undefined) : full ?? (!room
      ? '可用内存 '+Math.round(g.freeGB)+' GB，留出底线和在途作品的预留后，不够再开一款（按 '+each.toFixed(1)+' GB）'
      : pacedHold)

    // 人工暂停盖在上面，期间不试跑。原因都还记着，解除后接着等。
    if (memory.waits && !store.paused()) probe(next,rotate(sources,memory.trial?.tried ?? {})[0],!strain && room>0)
    // 用量到顶不影响备素材，趁这时候先备好。断网和人工暂停时不取。
    if (!strain && !store.paused() && !memory.waits?.network) {
      const open = fetching-all.filter(i => i.state==='preparing').length
      for (const item of sources.slice(0,Math.max(0,open))) job(item,() => prepare(item))
    }
    let filling = false
    if (!store.paused()) {
      // 每轮最多派一款。
      if (next && !memory.waits && !strain && room && making.length<ramp.level && !jobs.has(next.id)) {
        job(next,() => start(next))
        filling = !!ramp.fill && making.length+1<ramp.level
      }
      const today = day(now)
      const lane = lanes(g,config)
      let drawing = all.filter(i => i.state==='covering').length
      let sending = all.filter(i => i.state==='publishing').length
      let used = all.filter(i => i.publish?.day===today).length
      const signed = due('signed').sort((a,b) => (a.signedAt ?? 0)-(b.signedAt ?? 0)), ready:Item[] = [], undrawn:Item[] = []
      for (const item of signed) (covered(item) ? ready : undrawn).push(item)
      // 停画时到点只画一张，换着试，画成了才放开。没有要画的了就不用再记着。
      const c = memory.cover, trying = !!c && c.nextAt!==undefined && now>=c.nextAt
      if (c && trying && !drawing && !undrawn.length) memory.cover = undefined
      for (const item of c ? rotate(undrawn,c.tried) : undrawn) {
        if (drawing>=(c ? Number(trying) : lane.draw)) break
        drawing++
        if (c) c.tried[item.id] = now
        job(item,() => draw(item))
      }
      const o = memory.outage
      // 崩溃前没来得及记下结果的试发，条目已经放下，重新选一款。
      if (o?.probe && items.get(o.probe)?.state!=='publishing' && !jobs.has(o.probe)) o.probe = undefined
      // 停发时到点只放一款。先看已经传上去等审核的，再选已有项目的，最久没核对的在前，最后才是要新建项目的。
      const rank = (item:Item) => o?.sent?.includes(item.id) ? 0 : receipts(item).length ? 1 : 2
      const asked = (item:Item) => Math.max(0,...receipts(item).map(r => Date.parse(r.checkedAt) || 0))
      if (o) ready.sort((a,b) => rank(a)-rank(b) || asked(a)-asked(b))
      const places = memory.creator?.ready ? 0 : o ? (now>=o.nextAt && !o.login ? 1 : 0) : Math.min(lane.send,memory.send ?? lane.send)
      for (const item of ready) {
        if (sending>=places) break
        // 人工另起的发布还占着作品，等它结束。
        if (writer(dirOf(item))!==undefined) continue
        if (!item.publish?.day) { if (config.daily!==null && used>=config.daily) continue; used++ }
        sending++
        if (o) o.probe = item.id
        job(item,() => publish(item))
      }
    }
    store.remember(memory)
    return filling
  }
  return {tick,requests,idle:async () => { while (jobs.size) await Promise.all(jobs.values()) },items,memory}
}

// 子命令自成进程组，队列停止时不受牵连。输出写进文件，队列先退出也不会让它写断管道。
export function caller(store:Store, signal:AbortSignal, argv=[...process.execArgv,process.argv[1]]):Deps['call'] {
  return (args,name,env={}) => new Promise(done => {
    if (signal.aborted) return done({code:null,stopped:true})
    const out = store.call(name+'.json'), err = store.call(name+'.log')
    const files = [openSync(out,'w',0o600),openSync(err,'w',0o600)]
    const child = spawn(process.execPath,[...argv,...args],{detached:true,windowsHide:true,stdio:['ignore',...files],env:{...process.env,...env}})
    files.forEach(closeSync)
    const stop = () => { child.unref(); done({code:null,stopped:true}) }
    signal.addEventListener('abort',stop,{once:true})
    const end = (code:number|null, failure?:string) => {
      signal.removeEventListener('abort',stop)
      let parsed
      try { parsed = JSON.parse(store.tail(out).at(-1) ?? '') } catch { /* 拒绝时没有结果，原因在标准错误里 */ }
      done({code,out:parsed,problem:failure ?? parsed?.problem ?? (code ? store.tail(err).at(-1) : undefined)})
    }
    child.once('error',e => end(1,e.message))
    child.once('exit',code => end(code))
  })
}

export async function serve(library:string, store:Store, signal:AbortSignal, log:Report) {
  store.ready()
  const every = Number(process.env.CONTENT_RSI_V4_QUEUE_TICK_MS) || 15*1000
  const localTools = !process.env.CONTENT_RSI_V4_GAMES_DIR && !process.env.CONTENT_RSI_V4_LOOPIT_BIN
  const runner = createRunner(library,store,{call:caller(store,signal),gauge,usage,now:Date.now,log,notify,materials:openMaterials(),
    creator:localTools,...(localTools ? {slot:sessionSlot,slotQuotas} : {})})
  runner.memory.version = local()?.id
  while (!signal.aborted) {
    // 一次读写失败不该让整夜的队列停下。
    let delay = every
    try { if (runner.tick()) delay = Math.min(every,2000) } catch (e) { log('本轮调度出错，稍后再试：'+safeLine(String((e as Error)?.message ?? e))) }
    await sleep(delay,undefined,{signal}).catch(() => {})
  }
}
