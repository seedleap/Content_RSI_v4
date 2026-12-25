// 同时制作的款数由机器决定：从 3 款起步，跑稳一批再升一级，持续超线就退一级。纯规则，不读本机状态。
export const steps = [3,6,10,15,20,30]
export const ceiling = steps.at(-1)!
export const levels = (max:number) => [...steps.filter(n => n<max),max]

const minute = 60*1000
// 超线持续一分钟才算数，退级后给十分钟让在途作品收尾，再决定要不要继续退。
const strainFor = minute, settleFor = 10*minute
const slower = 1.2

// pace 是单款首轮加接入的分钟数，late 是其中的超时次数。
export type Sample = {item:string, pace?:number, late:number}
export type Ramp = {
  level:number, since:number, full:boolean, batch:Sample[], baseline?:number,
  over?:number, loweredAt?:number, history:{at:string, from:number, to:number, why:string}[]
}
export const fresh = (max:number, now:number):Ramp => ({level:levels(max)[0],since:now,full:false,batch:[],history:[]})

function move(r:Ramp, to:number, why:string, now:number) {
  if (to!==r.level) r.history = [...r.history,{at:new Date(now).toISOString(),from:r.level,to,why}].slice(-40)
  r.level = to
  r.since = now
  r.full = false
  r.batch = []
}
const below = (r:Ramp, max:number) => levels(max).findLast(n => n<r.level) ?? levels(max)[0]
const median = (values:number[]) => {
  const sorted = values.toSorted((a,b) => a-b), mid = sorted.length>>1
  return sorted.length%2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2
}

// 每次测量后调用。strain 是超线的原因，没有超线时省略。
export function observe(r:Ramp, {strain, running, max, now}:{strain?:string, running:number, max:number, now:number}) {
  if (!levels(max).includes(r.level)) move(r,levels(max).findLast(n => n<=r.level) ?? levels(max)[0],'调整了上限',now)
  if (running>=r.level) r.full = true
  if (!strain) { delete r.over; return }
  r.over ??= now
  if (now-r.over<strainFor || (r.loweredAt!==undefined && now-r.loweredAt<settleFor)) return
  r.loweredAt = now
  move(r,below(r,max),strain,now)
}
// 一款做完后调用。只看本级派发的作品，凑满一批且真正跑满过，才决定升降。
export function finished(r:Ramp, sample:Sample, {startedAt, max, now}:{startedAt:number, max:number, now:number}) {
  if (startedAt<r.since) return
  r.batch = [...r.batch,sample].slice(-r.level)
  if (r.batch.length<r.level || !r.full) return
  const paces = r.batch.flatMap(s => s.pace===undefined ? [] : [s.pace])
  const late = r.batch.reduce((sum,s) => sum+s.late,0)
  const first = r.level===levels(max)[0]
  // 多数作品没有做完，说明不了这一级稳不稳。
  if (paces.length*2<r.batch.length) return move(r,r.level,'',now)
  const pace = median(paces)
  if (late) return move(r,below(r,max),'本批出现 '+late+' 次超时',now)
  if (first) r.baseline = pace
  else if (r.baseline!==undefined && pace>r.baseline*slower)
    return move(r,below(r,max),'单款耗时 '+Math.round(pace)+' 分钟，比起步时的 '+Math.round(r.baseline)+' 分钟慢两成以上',now)
  move(r,levels(max).find(n => n>r.level) ?? r.level,'跑稳一批',now)
}
