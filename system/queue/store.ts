// 批量队列的本机记录，放在游戏库的 .queue/ 下。每个条目一个文件：add 只新建，之后只有运行中的
// 队列进程改写。暂停、设置和人工请求各用自己的文件，几条命令同时执行也不会互相覆盖。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readJSON, writeJSON } from '../workshop/files.ts'
import type { Ramp } from './ramp.ts'

// waiting 待制作　starting 正在派发　making 制作中　retry 待续办　signed 已签收，待画封面或待发布
// covering 封面绘制中　publishing 发布中　live 已双号公开　staged 仅测试号，已公开　done 仅本地，已完成　held 要人工处理　failed 制作失败　dropped 已移出队列
export type State = 'waiting'|'starting'|'making'|'retry'|'signed'|'covering'|'publishing'|'live'|'staged'|'done'|'held'|'failed'|'dropped'
export type Options = {localOnly?:true, stagingOnly?:true, blind?:true, iap?:true, noTag?:true}
export type Item = {
  id:string, input:string, options:Options, addedAt:string,
  // 加入时选定的工坊版本，写作“版本:提交”。同一次加入的整批相同，开工再晚也不变。
  version?:string,
  state:State, gameId?:string, problem?:string,
  // retries 已自动续办的次数，nextAt 之前不再派发。
  retries:number, nextAt?:number, startedAt?:number, signedAt?:number,
  // 封面没画成的次数，画成后清掉。
  cover?:{tries:number},
  // stuck 首发中断、等待核对后续办的起始时间。
  publish?:{day?:string, since:number, tries:number, stuck?:number},
  usage?:{memoryMB:number, cores:number}, turns?:Record<string,number>, late?:number,
}
// publish 是同时发布的款数，画封面另按同样的款数进行。daily 为 null 时每天不限量。
export type Config = {max:number, publish:number, daily:number|null, memory:number, load:number}
// limit 由队列自己恢复：到 nextAt 放一款试跑，probe 是正在试跑的条目。另两种等人处理。
export type Pause = {at:string, kind:'user'|'failures'|'limit', reason:string, nextAt?:string, probe?:{item:string, at:string}}
export type Request = {op:'drop'|'retry', item:string, version?:string, stagingOnly?:true}
// hold 是这一轮没有再开新作的原因。coverAt 之前不再画封面，封面的模型用量到顶时才有。
export type Memory = {ramp:Ramp, fails:{make:number, publish:number}, hold?:string, coverAt?:number,
  // 写下这份记录的队列进程认得仅测试号。更新仓库后，还没重启的旧进程不会写它。
  stagingOnly?:true,
  // 正在运行的调度器启动时的工坊版本。和主目录现行的不同，说明要重启才能用上新的调度。
  version?:string}

export const unfinished = (item:Item) => ['waiting','starting','making','retry','signed','covering','publishing'].includes(item.state)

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
