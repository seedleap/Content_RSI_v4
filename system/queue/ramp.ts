// 同时制作的款数随本机余量变化：每批先开 15 款，跑满三分钟仍有余量就加三款，吃紧或出现超时就减。纯规则，不读本机状态。
export const ceiling = 30
const opening = 15, floor = 3, more = 3, fewer = 2
const minute = 60*1000
const fullFor = 3*minute
// 超线持续一分钟才算数。减过之后十分钟内不再减，二十分钟内不加，先看在途作品收尾后的情况。
const strainFor = minute, settleFor = 10*minute, holdFor = 20*minute
const refillFor = 60*minute
// 单款用时本来就有三成左右的波动，变慢只用来停止加款，不减。
// 同一波开工的作品里先做完的本来就是快的，所以拿整个第一波作对照，不能只看最先几款。
const slower = 1.3, early = opening, lately = 6
// 负载低于停派线的三分之二才加款，给在途作品后面的接入和自测留余地。
export const calm = (load:number) => load*2/3

// full 是在当前款数下跑满的时刻，pace 是单款首轮加接入的分钟数：first 为本批最先做完的 15 款，recent 为之后最近的几款。
// opening 是这份记录采用的起步款数，更新后和现行的不同就重新起步。
export type Ramp = {
  level:number, opening:number, since:number, full?:number, first:number[], recent:number[],
  over?:number, loweredAt?:number, holdUntil?:number,
  // drained 是模型用量到顶之前的款数，soon 表示离上次恢复不到一小时。refilledAt 是上次恢复的时间。
  drained?:{from:number, soon:boolean}, refilledAt?:number,
  history:{at:string, from:number, to:number, why:string}[]
}
export const lowest = (max:number) => Math.min(floor,max)
export const fresh = (max:number, now:number):Ramp => ({level:Math.min(opening,max),opening,since:now,first:[],recent:[],history:[]})
// 起步款数不同的旧记录只沿用历史和更高的款数，其余重新计。
export function restore(old:Omit<Partial<Ramp>,'full'>&{full?:number|boolean}|undefined, max:number, now:number):Ramp {
  const start = fresh(max,now)
  if (!old?.level) return start
  if (old.opening===opening) return old as Ramp
  const r = {...start,level:old.level,history:old.history ?? []}
  move(r,Math.max(old.level,start.level),'起步款数改为 '+opening,now)
  return r
}

function move(r:Ramp, to:number, why:string, now:number) {
  if (to===r.level) return
  r.history = [...r.history,{at:new Date(now).toISOString(),from:r.level,to,why}].slice(-40)
  r.level = to
  r.since = now
  delete r.full
}
// 在做的只有最低款数时，吃紧多半是上一批或别的程序留下的，停派就够了，不因此丢掉起步款数。
function lower(r:Ramp, why:string, {running, max, now}:{running:number, max:number, now:number}) {
  if (running<=lowest(max)) return
  if (r.loweredAt!==undefined && now-r.loweredAt<settleFor) return
  r.loweredAt = now
  r.holdUntil = now+holdFor
  move(r,Math.max(lowest(max),Math.min(r.level,running-fewer)),why,now)
}
const median = (values:number[]) => {
  const sorted = values.toSorted((a,b) => a-b), mid = sorted.length>>1
  return sorted.length%2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2
}
const clock = (at:number) => new Date(at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})

export type Reading = {strain?:string, load:number, limit:number, running:number, waiting:boolean, room:number, max:number, now:number}
// 每次测量后调用。strain 是超线的原因，load 取 1 分钟和 5 分钟负载里较高的，room 是内存还能再开几款。返回这一轮没有加款的原因，不需要加时不返回。
export function observe(r:Ramp, s:Reading):string|undefined {
  const {strain,load,limit,running,waiting,room,max,now} = s
  if (r.level>max || r.level<lowest(max)) move(r,r.level>max ? max : lowest(max),'调整了上限',now)
  if (strain) {
    r.over ??= now
    if (now-r.over>=strainFor) lower(r,strain,s)
    return strain
  }
  delete r.over
  if (running>=r.level) r.full ??= now
  if (!waiting || running<r.level) return
  if (r.level>=max) return '已到设置的上限 '+max+' 款'
  const next = Math.max(r.full!+fullFor,r.holdUntil ?? 0)
  if (now<next) return '同时 '+r.level+' 款，'+clock(next)+' 后再看能不能加'
  if (load>=calm(limit)) return '负载 '+load.toFixed(1)+'，低于 '+calm(limit).toFixed(0)+' 才加款'
  if (r.first.length>=early && r.recent.length>=lately && median(r.recent)>median(r.first)*slower)
    return '最近 '+lately+' 款用时 '+Math.round(median(r.recent))+' 分钟，比最先做完的 '+Math.round(median(r.first))+' 分钟慢三成以上，暂不加款'
  if (room>0) move(r,Math.min(max,r.level+Math.min(more,room)),'有余量',now)
}
// 出现验收或回合超时就减，不等一批做完。
export const slipped = (r:Ramp, why:string, s:{running:number, max:number, now:number}) => lower(r,why,s)
// 模型用量到顶时降到最低款数。试跑又到顶的不算新的一次，仍记最初的款数。
export function drained(r:Ramp, max:number, now:number) {
  r.drained ??= {from:r.level,soon:r.refilledAt!==undefined && now-r.refilledAt<refillFor}
  move(r,lowest(max),'模型用量到顶',now)
  delete r.full
}
// 用量恢复后直接回到到顶之前的款数，最多 15 款，之后照常加。一小时内又到顶过，说明余量本来就少，从最低款数加起。
export function refilled(r:Ramp, max:number, now:number) {
  if (!r.drained) return
  const {from,soon} = r.drained
  delete r.drained
  r.refilledAt = now
  if (!soon) move(r,Math.max(r.level,Math.min(from,opening,max)),'模型用量恢复',now)
}
export function paced(r:Ramp, pace:number) {
  if (r.first.length<early) r.first = [...r.first,pace]
  else r.recent = [...r.recent,pace].slice(-lately)
}
// 队列做空后，下一批重新从 15 款起步，也重新记用时。上一批减款留下的等待时间随之作废。
export function rested(r:Ramp, max:number, now:number) {
  move(r,Math.min(opening,max),'新一批重新起步',now)
  r.first = []
  r.recent = []
  delete r.full
  delete r.over
  delete r.loweredAt
  delete r.holdUntil
}

// 每款按在途作品此刻的平均占用预留，至少 3 GB。各款的峰值是构建和自测时的短暂尖峰，不会同时出现，
// 按峰值留会让大半内存闲着。尖峰由停派线以下的内存兜住。
export const perGame = (using:number[]) => Math.max(3,using.reduce((sum,now) => sum+now,0)/(using.length || 1))
// using 是在途各款此刻的占用。还没用到平均值的部分先留出来，剩下的才给新作。
export const roomFor = (free:number, keep:number, each:number, using:number[]) =>
  Math.max(0,Math.floor((free-keep-using.reduce((sum,now) => sum+Math.max(0,each-now),0))/each))
