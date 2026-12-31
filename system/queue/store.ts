// 批量队列的本机记录，放在游戏库的 .queue/ 下。每个条目一个文件：add 只新建，之后只有运行中的
// 队列进程改写。暂停、设置和人工请求各用自己的文件，几条命令同时执行也不会互相覆盖。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readJSON, writeJSON } from '../workshop/files.ts'
import type { Kind } from '../workshop/ledger.ts'
import type { Ramp } from './ramp.ts'
import type { Trouble } from './upstream.ts'

// waiting 待备素材或待制作　preparing 正在备素材　starting 正在派发　making 制作中　retry 待续办　signed 已签收，待画封面或待发布
// covering 封面绘制中　publishing 发布中　live 正式号已公开　staged 仅测试号，已公开　done 仅本地，已完成　held 要人工处理　failed 制作失败　dropped 已移出队列
export type State = 'waiting'|'preparing'|'starting'|'making'|'retry'|'signed'|'covering'|'publishing'|'live'|'staged'|'done'|'held'|'failed'|'dropped'
export type Options = {localOnly?:true, stagingOnly?:true, blind?:true, iap?:true, noTag?:true, kind?:Kind}
export type Item = {
  id:string, input:string, options:Options, addedAt:string,
  // 加入时选定的工坊版本，写作“版本:提交”。同一次加入的整批相同，开工再晚也不变。
  version?:string,
  state:State, gameId?:string, problem?:string,
  // 链接在素材库里备好后的编号，有了才派发制作。本地视频不用备。
  material?:string,
  // retries 已自动续办的次数，nextAt 之前不再派发。
  retries:number, nextAt?:number, startedAt?:number, signedAt?:number,
  // cuts 是只有这一款连着断线、上游报错的次数，不占续办次数。unseen 是这条视频没看成的次数，满 3 次就不再试。
  // fresh 表示原槽位遇长期限额（>5h），下次续办传 --fresh-session 换健康槽位新开会话。
  cuts?:number, unseen?:number, fresh?:true,
  // 封面没画成的次数，画成后清掉。cuts 是其中因断线、上游报错没画成的，不算在 tries 里。
  cover?:{tries:number, cuts?:number},
  // stuck 首发中断、等待核对后续办的起始时间。
  // seen 是这次发布前两端回执的样子，用来看出有没有真的上传。fails 是连续没发出去的次数，failedAt 是其中第一次。
  publish?:{day?:string, since:number, tries:number, stuck?:number, seen?:string[], fails?:number, failedAt?:number},
  usage?:{memoryMB:number, cores:number}, turns?:Record<string,number>, late?:number,
}
// publish 是同时发布的款数，draw 是同时画封面的款数。daily 为 null 时每天不限量。
export type Config = {max:number, publish:number, draw:number, daily:number|null, memory:number, load:number}
// 整队的暂停只有这两种，都等人处理。上游、网络和账号的问题各记在 Memory 里，只停受影响的那一类。
export type Pause = {at:string, kind:'user'|'failures', reason:string}
// 制作或封面因为上游、网络或账号的问题停着。failed 是没成的试跑次数。没有 nextAt 的要等人处理，由 queue run 再试。
export type Wait = {at:number, reason:string, failed:number, nextAt?:number}
// 只停发布，和整队的暂停分开记：人工暂停盖在它上面，解除后它还在。由队列自己试发恢复。
// failed 是已经没成的试发次数，probe 是正在试发的条目，sent 是停发后已经传上去、等平台审核的条目。
// login 表示平台账号登录失效，不自动试发，等人登录后由 queue run 再试。
export type Outage = {at:number, reason:string, failed:number, nextAt:number, probe?:string, sent?:string[], login?:true}
// 某个网站连着几条视频都看不了，只暂缓这个网站的条目。failed 是暂缓后又没看成的次数，probe 是正在试的条目。
export type Closed = {at:number, reason:string, failed:number, nextAt:number, probe?:string}
// probe 请运行中的队列对停着的制作、封面、发布和暂缓的网站，马上各试一款。
export type Request = {op:'drop'|'retry', item:string, version?:string, stagingOnly?:true}|{op:'probe'}|{op:'fill',max:number}
// hold 是这一轮没有再开新作的原因。lastFreshAt 是上次新开首轮的时间，不到 10 款且电脑空闲每 2 分钟最多新开 1 款，其余每 4 分钟最多新开 1 款。
export type Memory = {ramp:Ramp, fails:{make:number}, hold?:string, lastFreshAt?:number,
  // waits 是制作停着的原因，各记各的。trial 是正在试跑的条目，tried 是停着期间各款上次试跑的时间，用来轮换。
  waits?:Partial<Record<Trouble,Wait>>, trial?:{item?:string, tried:Record<string,number>},
  // 原会话按槽位分别等。auto 表示暂时没有可选的新槽位。到点后各试一款；network 异常超过 30 分钟自动换新会话。
  slots?:Record<string,{nextAt:number,probe?:string,since?:number,kind?:'limit'|'network'|'busy'}>,
  // 封面停着的原因。画封面用的是另一个账号，和制作分开停、分开恢复。coverAt 是更新前的记法。
  cover?:Wait&{kind:Trouble, tried:Record<string,number>}, coverAt?:number,
  // send 是降速后同时发布的款数，没有表示正常。cuts 是上次发成之后没发出去的条目，sentAt 是上次发成的时间。
  outage?:Outage, send?:number, cuts?:string[], sentAt?:number,
  // sites 是暂缓的网站，misses 是各网站连着没看成的条目。breaks 是最近的断线和上游报错，from 是出在哪里：model、cover 或某个网站。
  sites?:Record<string,Closed>, misses?:Record<string,string[]>, breaks?:{item:string, from:string, at:number, kind?:Trouble, slot?:string}[],
  // 跟进 Creator 新版：nextAt 下次查，failed 连着没装成的次数，ready 已备好、等在发的作品发完就切换的版本。
  creator?:{nextAt:number, failed:number, ready?:string, problem?:string},
  // notice 是上次弹通知的时间，和之后攒着还没弹的几条。
  notice?:{at:number, pending:string[]},
  // 登录后能取到更清楚素材的网站。day 是上次提醒的日子，一天只提醒一次。
  login?:Record<string,{level:string, day:string}>,
  // 写下这份记录的队列进程认得仅测试号。更新仓库后，还没重启的旧进程不会写它。
  stagingOnly?:true,
  // 同上，认得加入时指定的视频类型。
  kind?:true,
  // 正在运行的调度器启动时的工坊版本。和主目录现行的不同，说明要重启才能用上新的调度。
  version?:string}

export const unfinished = (item:Item) => ['waiting','preparing','starting','making','retry','signed','covering','publishing'].includes(item.state)

export function openStore(library:string, defaults:Config) {
  const dir = join(library,'.queue'), items = join(dir,'items'), requests = join(dir,'requests')
  const path = {config:join(dir,'config.json'), paused:join(dir,'paused.json'), memory:join(dir,'state.json')}
  const ready = () => { for (const d of [items,requests,join(dir,'calls')]) mkdirSync(d,{recursive:true,mode:0o700}) }
  const names = (d:string) => existsSync(d) ? readdirSync(d).filter(name => name.endsWith('.json')).sort() : []
  const read = <T>(file:string) => existsSync(file) ? readJSON<T>(file) : undefined
  return {
    dir, log:join(dir,'queue.log'), ready,
    list:() => names(items).map(name => readJSON<Item>(join(items,name))),
    save:(item:Item) => writeJSON(join(items,item.id+'.json'),item),
    // 编号由文件独占创建保证唯一，两条 add 同时执行也不会重号。
    add(input:string, options:Options, at:string, version?:string):Item {
      ready()
      for (let n = names(items).length+1;; n++) {
        const item:Item = {id:String(n).padStart(4,'0'),input,options,addedAt:at,...(version ? {version} : {}),state:'waiting',retries:0}
        try { writeFileSync(join(items,item.id+'.json'),JSON.stringify(item,null,2)+'\n',{flag:'wx',mode:0o600}); return item }
        catch (e) { if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e }
      }
    },
    config:():Config => ({...defaults,...read<Partial<Config>>(path.config)}),
    configure(change:Partial<Config>) {
      ready()
      if (Object.keys(change).length) writeJSON(path.config,{...read<Partial<Config>>(path.config),...change})
    },
    paused:() => read<Pause>(path.paused),
    pause(p:Pause) { ready(); writeJSON(path.paused,p) },
    unpause:() => rmSync(path.paused,{force:true}),
    request(r:Request) { ready(); writeJSON(join(requests,randomUUID()+'.json'),r) },
    take() {
      return names(requests).map(name => {
        const file = join(requests,name), r = readJSON<Request>(file)
        rmSync(file)
        return r
      })
    },
    memory:() => read<Memory>(path.memory),
    remember:(m:Memory) => writeJSON(path.memory,m),
    call:(name:string) => join(dir,'calls',name),
    tail:(file:string) => existsSync(file) ? readFileSync(file,'utf8').trim().split('\n') : [],
  }
}
export type Store = ReturnType<typeof openStore>
