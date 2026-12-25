// 同时制作的款数随本机余量变化：跑满十分钟仍有余量就加两款，吃紧或出现超时就减。纯规则，不读本机状态。
export const ceiling = 30
const first = 3, step = 2
const minute = 60*1000
// 超线持续一分钟才算数。减过之后十分钟内不再减，二十分钟内不加，先看在途作品收尾后的情况。
const strainFor = minute, settleFor = 10*minute, holdFor = 20*minute
// 单款用时本来就有三成左右的波动，变慢只用来停止加款，不减。
const slower = 1.3, early = 3, lately = 6
// 负载低于停派线的三分之二才加款，给在途作品后面的接入和自测留余地。
export const calm = (load:number) => load*2/3

// full 是在当前款数下跑满的时刻，pace 是单款首轮加接入的分钟数：first 为本批最先做完的几款，recent 为之后最近的几款。
export type Ramp = {
  level:number, since:number, full?:number, first:number[], recent:number[],
  over?:number, loweredAt?:number, holdUntil?:number, history:{at:string, from:number, to:number, why:string}[]
}
export const lowest = (max:number) => Math.min(first,max)
export const fresh = (max:number, now:number):Ramp => ({level:lowest(max),since:now,first:[],recent:[],history:[]})
// 旧版按批升级，记录里的 full 是布尔值。款数和历史沿用，其余重新计。
export function restore(old:Omit<Partial<Ramp>,'full'>&{full?:number|boolean}|undefined, max:number, now:number):Ramp {
  if (!old?.level) return fresh(max,now)
  if (old.first) return old as Ramp
  const since = old.since ?? now
  return {level:old.level,since,...(old.full ? {full:since} : {}),first:[],recent:[],history:old.history ?? []}
}

function move(r:Ramp, to:number, why:string, now:number) {
  if (to===r.level) return
  r.history = [...r.history,{at:new Date(now).toISOString(),from:r.level,to,why}].slice(-40)
  r.level = to
  r.since = now
  delete r.full
}
function lower(r:Ramp, why:string, {running, max, now}:{running:number, max:number, now:number}) {
  if (r.loweredAt!==undefined && now-r.loweredAt<settleFor) return
  r.loweredAt = now
  r.holdUntil = now+holdFor
  move(r,Math.max(lowest(max),Math.min(r.level,running-step)),why,now)
}
const median = (values:number[]) => {
  const sorted = values.toSorted((a,b) => a-b), mid = sorted.length>>1
  return sorted.length%2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2
}
const clock = (at:number) => new Date(at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})

export type Reading = {strain?:string, load:number, limit:number, running:number, waiting:boolean, room:number, max:number, now:number}
// 每次测量后调用。strain 是超线的原因，room 是内存还能再开几款。返回这一轮没有加款的原因，不需要加时不返回。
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
  const next = Math.max(r.full!+settleFor,r.holdUntil ?? 0)
  if (now<next) return '同时 '+r.level+' 款，'+clock(next)+' 后再看能不能加'
  if (load>=calm(limit)) return '负载 '+load.toFixed(1)+'，低于 '+calm(limit).toFixed(0)+' 才加款'
  if (r.first.length>=early && r.recent.length>=lately && median(r.recent)>median(r.first)*slower)
    return '最近 '+lately+' 款用时 '+Math.round(median(r.recent))+' 分钟，比最先做完的 '+Math.round(median(r.first))+' 分钟慢三成以上，暂不加款'
  if (room>0) move(r,Math.min(max,r.level+Math.min(step,room)),'有余量',now)
}
// 出现验收或回合超时就减，不等一批做完。
export const slipped = (r:Ramp, why:string, s:{running:number, max:number, now:number}) => lower(r,why,s)
// 模型用量到顶后从最低款数重新加起。
export function drained(r:Ramp, max:number, now:number) {
  move(r,lowest(max),'模型用量到顶',now)
  delete r.full
}
export function paced(r:Ramp, pace:number) {
  if (r.first.length<early) r.first = [...r.first,pace]
  else r.recent = [...r.recent,pace].slice(-lately)
}
// 队列做空后，下一批重新记用时，也重新跑满十分钟再加。
export function rested(r:Ramp) {
  r.first = []
  r.recent = []
  delete r.full
}

// 内存按每款做完前的峰值预留：先按 3 GB，做完三款后取最近十款里最高的峰值再加两成。
// 测到的占用不含共用的看片浏览器，至少按 1 GB 算。在途作品已超出时以它为准。
export function perGame(finished:number[], inFlight:number[]) {
  const seen = finished.slice(-10)
  return Math.max(seen.length>=3 ? Math.max(1,Math.max(...seen)*1.2) : 3,...inFlight)
}
// using 是在途各款此刻的占用。它们还会涨到的部分先留出来，剩下的才给新作。
export const roomFor = (free:number, keep:number, each:number, using:number[]) =>
  Math.max(0,Math.floor((free-keep-using.reduce((sum,now) => sum+Math.max(0,each-now),0))/each))
