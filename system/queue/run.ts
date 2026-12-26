// 队列的运行循环。只通过现有命令 make、resume、cover、publish、status 办事，每款仍由自己的后台进程持有写锁，
// 队列进程退出不影响在途制作。重新启动后按条目文件和作品记录接着走，不会重做已建档的作品。
import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootedAt, nextGameId } from '../workshop/files.ts'
import { readGame } from '../workshop/ledger.ts'
import { background, writer } from '../workshop/progress.ts'
import { needsDecision } from '../workshop/resume.ts'
import { notify } from './notify.ts'
import { safeLine, type Report } from '../workshop/runtime.ts'
import { browserDown } from '../review/client.ts'
import { disrupted } from '../release/diagnostics.ts'
import { latest } from '../release/index.ts'
import { readPin } from '../release/pin.ts'
import { local, versionKey } from '../version.ts'
import { gauge, usage, type Gauge } from './gauge.ts'
import { drained, observe, paced, perGame, rested, restore, roomFor, slipped } from './ramp.ts'
import type { Config, Item, Memory, Outage, Pause, Store } from './store.ts'

const minute = 60*1000
const retries = 2, strikes = 3
// 封面没画成多半是绘制服务一时不通，隔几次再试。
const coverWaits = [5,15,45]
// 模型用量到顶后每半小时放一款试跑，十分钟没有再到顶就恢复。
const probeEvery = 30*minute, probeFor = 10*minute
const reviewLimit = 24*60*minute
// 首发上传中断后，原交付最多占用项目 2 小时。再久就不是正常释放，交给人。
const releaseLimit = 3*60*minute
// 停发后隔多久试发一款：前四次 15 分钟，接着两次 30 分钟，之后一直是 60 分钟。failed 是已经没成的次数。
export const probeGap = (failed:number) => (failed<4 ? 15 : failed<6 ? 30 : 60)*minute
// 平台联系不上，连原任务都没查到。
const unread = /(?:^|：)loopit (?:release-status|link|pull) (?:网络连接异常|达到工坊执行时限|执行失败)/
// 上传之前安装依赖就断了网。
const uninstalled = /pnpm install (?:网络连接异常|达到工坊执行时限)/

type Reply = {code:number|null, out?:any, problem?:string, stopped?:true}
export type Deps = {
  call:(args:string[], name:string, env?:Record<string,string>) => Promise<Reply>,
  gauge:() => Gauge, usage:typeof usage, now:() => number, log:Report,
  // 要让人知道的变化：停发、试发间隔拉长、恢复，和要人处理的发布。
  notify?:Report,
}
// 模型用量到顶时再试也没有意义，只会空耗。
export const limited = (problem='') =>
  /usage limit|rate.?limit|limit (?:reached|exceeded|will reset)|(?:hit|reached) your .{0,24}limit|quota|credit balance|insufficient credits|\b(?:http|status|error)[ :]*429\b|限额|额度/i.test(problem)
// 这一条视频自己看不了，与环境和模型用量无关。网站的限流报错也会写着 429。
const unwatchable = (problem:string) => problem.startsWith('测评无法观看：') && !browserDown(problem)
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

// 各回合用时取自制作记录。中断过的作品量不准，不给 pace。
export function timings(dir:string) {
  const file = join(dir,'runs.jsonl')
  const all:{action:string,at:string,problem?:string}[] = !existsSync(file) ? [] : readFileSync(file,'utf8').split('\n').flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
  const turns:Record<string,number> = {}
  let since = 0
  for (const row of all) {
    if (row.action==='session') since = Date.parse(row.at)
    else if (since && ['create','integrate','reply','repair'].includes(row.action)) turns[row.action] = Math.round((Date.parse(row.at)-since)/6000)/10
  }
  const late = all.filter(row => row.action==='check-retry' || (row.action==='blocked' && /超时|timed?[ -]?out/i.test(row.problem ?? ''))).length
  const whole = turns.create!==undefined && turns.integrate!==undefined && !all.some(row => row.action==='resumed')
  return {turns,late,pace:whole ? turns.create+turns.integrate : undefined}
}

export function createRunner(library:string, store:Store, deps:Deps) {
  const items = new Map<string,Item>(), jobs = new Map<string,Promise<void>>()
  const before = store.memory()
  const memory:Memory = {stagingOnly:true,fails:{make:before?.fails?.make ?? 0},coverAt:before?.coverAt,
    outage:before?.outage,send:before?.send,cuts:before?.cuts,sentAt:before?.sentAt,ramp:restore(before?.ramp,store.config().max,deps.now())}
  // 在途各款此刻的内存占用。没测到的按还没占用算，预留最多。
  let measured = 0, using = new Map<string,number>()
  const dirOf = (item:Item) => join(library,item.gameId!)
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
  function pause(kind:'failures'|'limit', reason:string) {
    const held = store.paused()
    if (kind==='limit') {
      shift(() => drained(memory.ramp,store.config().max,deps.now()))
      // 人工暂停和连续失败要等人处理，不能换成会自己恢复的暂停。
      if (held && held.kind!=='limit') return
      const nextAt = stamp(deps.now()+probeEvery)
      store.pause({at:held?.at ?? stamp(),kind,reason,nextAt})
      return deps.log(stamp()+' 队列已暂停，'+nextAt+' 放一款试跑：'+reason)
    }
    store.pause({at:stamp(),kind,reason})
    deps.log(stamp()+' 队列已暂停：'+reason)
  }
  // 同时款数有变化就记进日志。
  function shift<T>(change:() => T) {
    const {ramp} = memory, from = ramp.level, result = change()
    if (ramp.level!==from) deps.log(stamp()+' 同时制作上限 '+from+' → '+ramp.level+'：'+ramp.history.at(-1)?.why)
    return result
  }
  const busy = () => [...items.values()].filter(i => i.state==='starting' || i.state==='making')
  // 制作记录里的超时次数只增不减，比上次多就是刚出现的。
  function overran(item:Item, late:number) {
    if (late<=(item.late ?? 0)) return
    save(item,{late})
    shift(() => slipped(memory.ramp,name(item)+' 出现超时',{running:busy().length,max:store.config().max,now:deps.now()}))
  }
  // 连续失败多半是环境或账号的问题，继续派只会把剩下的条目也耗掉。
  function strike(problem:string) {
    if (++memory.fails.make<strikes) return
    memory.fails.make = 0
    pause('failures','连续 '+strikes+' 款制作失败，最近一次：'+problem)
  }

  const tell = (text:string) => { deps.log(stamp()+' '+text); deps.notify?.(text) }
  // 发布的停和放先于条目落盘。中途崩溃时最多多核对一次，不会忘了正在停发。
  const keep = () => store.remember(memory)
  // 连着几款都发不出去，多半是平台、网络或账号的问题。只停发布，制作和封面照常。
  function suspend(problem:string) {
    const now = deps.now()
    memory.outage = {at:now,reason:problem,failed:0,nextAt:now+probeGap(0)}
    memory.cuts = []
    // 这些失败算在平台头上，不再记到各款作品名下。
    for (const item of items.values()) if (item.publish?.fails) save(item,{publish:{...item.publish,fails:undefined,failedAt:undefined}})
    keep()
    tell('发布已暂停，制作和封面照常。15 分钟后试发一款，一直试到恢复：'+problem)
  }
  function missed(o:Outage, problem:string) {
    const before = probeGap(o.failed)
    Object.assign(o,{failed:o.failed+1,reason:problem})
    const gap = probeGap(o.failed)
    o.nextAt = deps.now()+gap
    keep()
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

  function again(item:Item, reason:string|undefined, free=false) {
    const problem = safeLine(reason || '制作没有完成'), state = ours(item) ? 'retry' : 'waiting'
    // make 已经试过观看和下载，直接列给人，不再反复访问网站。
    if (unwatchable(problem) && !ours(item)) return fail(item,problem)
    if (limited(problem) && !unwatchable(problem)) {
      pause('limit','模型用量到顶：'+problem)
      return save(item,{state,problem,nextAt:undefined})
    }
    if (free || item.retries<retries) {
      const used = item.retries+(free ? 0 : 1)
      note(item,'未完成，稍后自动续办：'+problem)
      return save(item,{state,problem,retries:used,nextAt:deps.now()+(free ? 0 : used*5*minute)})
    }
    fail(item,problem)
  }
  function fail(item:Item, problem:string) {
    note(item,'失败：'+problem)
    save(item,{state:'failed',problem})
    // 几条视频连着看不了，不影响其余的。
    if (!unwatchable(problem)) strike(problem)
  }

  async function start(item:Item) {
    const resuming = ours(item)
    // 先把编号写进条目再派发。中途崩溃后沿用同一编号，最多只会建出一款。
    if (!resuming && (!item.gameId || existsSync(dirOf(item))))
      item.gameId = nextGameId(library,new Date(deps.now()),[...items.values()].flatMap(i => i.gameId ?? []))
    save(item,{state:'starting',startedAt:deps.now(),nextAt:undefined,problem:undefined})
    note(item,resuming ? '续办' : '开始制作')
    // 内购的选择在加入队列时已定，两种都写明，不随 make 的默认值改变。
    const {localOnly,blind,iap,noTag} = item.options
    const reply = await deps.call(resuming ? ['resume',item.gameId!,...scope(item,true),'--detach'] :
      ['make',item.input,'--id',item.gameId!,'--queue',item.id,'--detach',
        ...(localOnly ? ['--local-only'] : []),...scope(item,false),...(blind ? ['--blind'] : []),iap ? '--iap' : '--no-iap',...(noTag ? ['--no-tag'] : [])],item.id+'-start',
      !resuming && item.version ? {[versionKey]:item.version} : undefined)
    if (reply.stopped) return
    if (ours(item)) return save(item,{state:'making'})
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
    if (!s.current) return s.resume && !needsDecision(dir,readGame(dir)) ? again(item,left?.problem ?? s.problem,!!left && !left.endedAt && Date.parse(left.startedAt)<bootedAt())
      : fail(item,safeLine(s.problem ?? left?.problem ?? '制作没有完成'))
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
    if (covered(item)) {
      note(item,'封面已固定，等待发布')
      return save(item,{state:'signed',cover:undefined,problem:undefined,nextAt:undefined})
    }
    const problem = safeLine(reason || '封面没有画完'), tries = item.cover?.tries ?? 0
    if (limited(problem)) {
      memory.coverAt = deps.now()+probeEvery
      note(item,'封面的模型用量到顶，半小时后再画：'+problem)
      return save(item,{state:'signed',problem})
    }
    if (tries>=coverWaits.length) {
      note(item,'封面要人工处理：'+problem)
      return save(item,{state:'held',problem:'发布前画封面 '+(tries+1)+' 次没有完成：'+problem})
    }
    note(item,'封面没有画成，'+coverWaits[tries]+' 分钟后再试：'+problem)
    save(item,{state:'signed',cover:{tries:tries+1},problem,nextAt:deps.now()+coverWaits[tries]*minute})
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
      note(item,'双号已公开'+(s.tag?.next ? '，标签队列待补交：'+(s.tag.problem ?? '登记中断') : ''))
      return save(item,{state:'live',problem:undefined})
    }
    if (s.publication==='staging-live') {
      arrived(item,uploaded,true,bumpy)
      note(item,'测试号已公开，按档案不发正式号')
      return save(item,{state:'staged',problem:undefined})
    }
    const problem = safeLine(reason || s.problem || '发布未完成')
    const ends = [s.releases?.staging,s.releases?.prod].flatMap(r => r ? [r as {status:string,next?:string}] : [])
    const states = ends.map(r => r.status)
    item.publish ??= {since:deps.now(),tries:0}
    // 只有断线、超时、平台或账号的问题才算没发出去。作品自己的问题只留在这一款。
    const cut = sent.find(r => r.status!=='live' && r.status!=='in_review')
    const down = disrupted(cut?.diagnostic) || (!!s.releases && !states.length && uninstalled.test(problem))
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
      const dir = dirOf(item), {current,stagingOnly} = readGame(dir), prod = latest(dir,'prod')
      const open = (r:typeof prod) => !!current && r?.status==='live' && r.digest===current.digest
      if (!open(latest(dir,'staging'))) return
      return open(prod) ? 'live' : stagingOnly && !prod ? 'staged' : undefined
    } catch { return }
  }
  function load() {
    for (const item of store.list()) if (!items.has(item.id)) items.set(item.id,item)
  }
  function requests() {
    load()
    for (const r of store.take()) {
      if (r.op==='probe') {
        if (memory.outage) { memory.outage.nextAt = deps.now(); keep() }
        continue
      }
      const {op,item:id,stagingOnly,version} = r
      const item = items.get(id)
      if (!item) continue
      if (op==='drop' && !['publishing','live','done'].includes(item.state)) { note(item,'移出队列'); save(item,{state:'dropped'}) }
      if (op==='retry' && ['failed','held','dropped'].includes(item.state)) {
        note(item,'人工要求重试')
        item.state = 'waiting'
        if (stagingOnly) item.options = {...item.options,stagingOnly}
        if (version) item.version = version
        // 返修后仍未通过的直接续办，先复验再返修一次。其余已建档的先按作品记录判断。
        const state = !ours(item) ? 'waiting' : needsDecision(dirOf(item),readGame(dirOf(item))) ? 'retry' : 'making'
        save(item,{state,retries:0,nextAt:undefined,problem:undefined,cover:undefined,
          publish:item.publish && {...item.publish,since:deps.now(),tries:0,stuck:undefined,fails:undefined,failedAt:undefined}})
      }
    }
  }

  // 到时间放一款试跑，没有再到顶就解除暂停，从最低款数慢慢加。因别的原因没跑成的说明不了额度，换一款再试。
  function probe(p:Pause, next:Item|undefined, open:boolean) {
    const now = deps.now(), item = p.probe && items.get(p.probe.item)
    const resume = (why:string) => { store.unpause(); deps.log(stamp()+' 队列恢复：'+why) }
    if (item) {
      const running = item.state==='starting' || item.state==='making'
      if (running && (jobs.has(item.id) || now-Date.parse(p.probe!.at)<probeFor)) return
      if (running || ['signed','covering','publishing','live','staged','done','held'].includes(item.state)) return resume(name(item)+' 试跑没有再到顶')
    }
    if (now<(p.nextAt ? Date.parse(p.nextAt) : Date.parse(p.at)+probeEvery)) return
    // 没有要制作的了，剩下的是发布，直接放开，再到顶会重新暂停。
    if (![...items.values()].some(i => i.state==='waiting' || i.state==='retry')) return resume('没有等待制作的作品')
    if (!next || !open) return
    store.pause({...p,probe:{item:next.id,at:stamp()}})
    note(next,'试跑，看模型用量是否恢复')
    job(next,() => start(next))
  }

  function tick() {
    const now = deps.now(), config = store.config()
    requests()
    const all = [...items.values()]
    for (const item of all) {
      if (jobs.has(item.id)) continue
      if (item.state==='starting') save(item,{state:ours(item) ? 'making' : 'waiting'})
      if (item.state==='making' && writer(dirOf(item))===undefined) job(item,() => settle(item))
      else if (item.state==='covering' && writer(dirOf(item))===undefined) job(item,() => settleCover(item))
      else if (item.state==='publishing' && writer(dirOf(item))===undefined) job(item,() => settlePublish(item))
      else if (['held','failed','staged'].includes(item.state) && item.gameId) {
        const state = published(item)
        if (!state || state===item.state) continue
        note(item,'已由人工发布，'+(state==='live' ? '双号' : '测试号')+'已公开')
        save(item,{state,problem:undefined})
      }
    }
    const making = busy()
    if (now-measured>=30*1000 && making.length) {
      measured = now
      const seen = deps.usage(making.filter(ours).map(i => {
        const g = readGame(dirOf(i))
        return {id:i.id,work:g.draft ?? join(dirOf(i),'work'),pid:writer(dirOf(i)) || undefined}
      }))
      using = new Map([...seen].map(([id,u]) => [id,inGB(u.memoryMB)]))
      for (const item of making) {
        const u = seen.get(item.id), old = item.usage
        if (u && (!old || u.memoryMB>old.memoryMB || u.cores>old.cores))
          save(item,{usage:{memoryMB:Math.max(u.memoryMB,old?.memoryMB ?? 0),cores:Math.max(u.cores,old?.cores ?? 0)}})
        if (ours(item)) overran(item,timings(dirOf(item)).late)
      }
    }
    const due = (state:Item['state']) => all.filter(i => i.state===state && !jobs.has(i.id) && (i.nextAt ?? 0)<=now)
    // 续办优先。
    const next = due('retry')[0] ?? due('waiting')[0]
    const g = deps.gauge(), strain = strainOf(g,config), {ramp} = memory
    const each = perGame(making.flatMap(i => using.get(i.id) ?? []))
    const room = roomFor(g.freeGB,config.memory,each,making.map(i => using.get(i.id) ?? 0))
    const waiting = !!next && !store.paused()
    const full = shift(() => observe(ramp,{strain,load:Math.max(g.load,g.lately),limit:config.load,running:making.length,waiting,room,max:config.max,now}))
    if (!all.some(i => ['waiting','retry','starting','making'].includes(i.state))) shift(() => rested(ramp,config.max,now))
    memory.hold = !waiting ? undefined : full ?? (room ? undefined
      : '可用内存 '+Math.round(g.freeGB)+' GB，留出底线和在途作品的预留后，不够再开一款（按 '+each.toFixed(1)+' GB）')

    const held = store.paused()
    if (held?.kind==='limit') probe(held,next,!strain && room>0)
    if (!store.paused()) {
      // 每轮最多派一款。
      if (next && !strain && room && making.length<ramp.level && !jobs.has(next.id)) job(next,() => start(next))
      const today = day(now)
      const lane = lanes(g,config)
      let drawing = all.filter(i => i.state==='covering').length
      let sending = all.filter(i => i.state==='publishing').length
      let used = all.filter(i => i.publish?.day===today).length
      const signed = due('signed').sort((a,b) => (a.signedAt ?? 0)-(b.signedAt ?? 0)), ready:Item[] = []
      for (const item of signed) {
        if (covered(item)) { ready.push(item); continue }
        if (drawing>=lane.draw || now<(memory.coverAt ?? 0)) continue
        drawing++
        job(item,() => draw(item))
      }
      const o = memory.outage
      // 崩溃前没来得及记下结果的试发，条目已经放下，重新选一款。
      if (o?.probe && items.get(o.probe)?.state!=='publishing' && !jobs.has(o.probe)) o.probe = undefined
      // 停发时到点只放一款。先看已经传上去等审核的，再选已有项目的，最久没核对的在前，最后才是要新建项目的。
      const rank = (item:Item) => o?.sent?.includes(item.id) ? 0 : receipts(item).length ? 1 : 2
      const asked = (item:Item) => Math.max(0,...receipts(item).map(r => Date.parse(r.checkedAt) || 0))
      if (o) ready.sort((a,b) => rank(a)-rank(b) || asked(a)-asked(b))
      const places = o ? (now>=o.nextAt ? 1 : 0) : Math.min(lane.send,memory.send ?? lane.send)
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
  const runner = createRunner(library,store,{call:caller(store,signal),gauge,usage,now:Date.now,log,notify})
  runner.memory.version = local()?.id
  while (!signal.aborted) {
    // 一次读写失败不该让整夜的队列停下。
    try { runner.tick() } catch (e) { log('本轮调度出错，稍后再试：'+safeLine(String((e as Error)?.message ?? e))) }
    await sleep(every,undefined,{signal}).catch(() => {})
  }
}
