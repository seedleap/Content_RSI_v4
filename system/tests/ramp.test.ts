import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ceiling, fresh, observe, paced, perGame, reopened, rested, restore, roomFor, slipped, type Ramp, type Reading } from '../queue/ramp.ts'

const minute = 60*1000
// 默认是余量充足、名额用满、还有作品在等。
const see = (r:Ramp, at:number, s:Partial<Reading> = {}) =>
  observe(r,{load:4,limit:18,running:r.level,waiting:true,room:20,max:ceiling,now:at*minute,...s})

test('a batch opens with ten and gets three more every three minutes, up to the ceiling',() => {
  const r = fresh(ceiling,0), seen:number[] = []
  for (let at=0; at<=40; at+=0.25) { see(r,at); if (r.level!==seen.at(-1)) seen.push(r.level) }
  assert.deepEqual(seen,[10,13,16,19,22,25,28,31,34,37,40])
  assert.equal(r.history[1].at,new Date(6.25*minute).toISOString())
  assert.match(see(r,200)!,/上限 40 款/)
  // 调低上限立刻收紧，在途作品不归它管。调高后接着加。
  see(r,201,{max:8})
  assert.equal(r.level,8)
  assert.equal(r.history.at(-1)?.why,'调整了上限')
  assert.deepEqual([fresh(20,0).level,fresh(2,0).level],[10,2])
  const small = fresh(1,0)
  see(small,1,{running:1})
  assert.equal(small.level,3)
})

test('nothing is added while the queue is not full, nothing waits, or the machine has little left',() => {
  const r = fresh(30,0)
  for (let at=0; at<60; at++) see(r,at,{running:9})
  for (let at=60; at<90; at++) see(r,at,{waiting:false})
  assert.equal(r.level,10)
  assert.match(see(r,91,{load:12})!,/负载 12\.0，低于 12 才加款/)
  see(r,92,{room:0})
  assert.equal(r.level,10)
  see(r,93,{room:1})
  assert.equal(r.level,11,'只剩一款的余量就只加一款')
})

test('strain left over from before a batch only holds new games back and keeps the ten',() => {
  const r = fresh(30,0), strain = '负载 40.0，超过 18'
  for (let at=0; at<15; at++) assert.equal(see(r,at,{strain,running:3}),strain)
  assert.deepEqual([r.level,r.holdUntil],[10,undefined])
  see(r,15,{strain,running:9})
  assert.equal(r.level,7,'做到一半才吃紧的照样减')
})

test('strain has to last a minute, then takes two off what is running and holds for twenty',() => {
  const r:Ramp = {...fresh(30,0),level:16,full:0}
  const strain = '可用内存 20 GB，低于 32 GB'
  const at = (now:number, why?:string, running=16) => { see(r,now,{strain:why,running}); return r.level }
  assert.equal(at(1,strain),16)
  assert.equal(at(1.5,undefined,12),16)
  assert.equal(at(2,strain),16,'中间恢复过，重新计时')
  assert.equal(at(3,strain),14)
  assert.equal(r.history.at(-1)!.why,strain)
  assert.equal(at(8,strain,12),14,'十分钟内不接着减')
  assert.equal(at(14,strain,12),10)
  // 最后一次减在第 14 分钟，第 34 分钟才重新加。
  for (let now=15; now<34; now++) assert.equal(at(now,undefined,10),10)
  assert.equal(at(34,undefined,10),13)
  for (let now=40; now<200; now+=11) at(now,strain,4), at(now+2,strain,4)
  assert.equal(r.level,3,'最低 3 款')
})

test('a timeout takes two off at once, and a slow run of games only stops the rise',() => {
  const r:Ramp = {...fresh(30,0),level:10,full:0}
  slipped(r,'条目 0001 出现超时',{running:10,max:30,now:minute})
  slipped(r,'条目 0002 出现超时',{running:10,max:30,now:2*minute})
  assert.equal(r.level,8,'同一阵超时只减一次')
  // 同一波里先做完的本来就快，第一波 10 款整个拿来作对照，中位数是 100。
  for (const pace of [60,70,80,90,98,102,110,120,130,140]) paced(r,pace)
  assert.deepEqual([r.first.length,r.recent.length],[10,0])
  for (const pace of [131,140,90,135,150]) paced(r,pace)
  see(r,30)
  see(r,33)
  assert.equal(r.level,11,'还不到六款，看不出变慢')
  paced(r,133)
  see(r,34)
  assert.match(see(r,37)!,/最近 6 款用时 134 分钟，比最先做完的 100 分钟慢三成以上/)
  assert.equal(r.level,11)
  for (const pace of [110,110,110,110]) paced(r,pace)
  assert.equal(r.recent.length,6)
  see(r,38)
  assert.equal(r.level,14)
  // 做空后重新从 10 款起步，上一批减款的等待时间不带过去。
  rested(r,30,39*minute)
  assert.deepEqual([r.first,r.recent,r.full,r.loweredAt,r.holdUntil,r.level],[[],[],undefined,undefined,undefined,10])
  const changes = r.history.length
  rested(r,30,40*minute)
  assert.equal(r.history.length,changes,'空着时不反复记')
})

test('making reopens at what is still running, never above the old level, and at least the opening count',() => {
  const back = (level:number, running:number, max=ceiling) => {
    const r:Ramp = {...fresh(30,0),level,full:0}
    reopened(r,{running,max,now:minute})
    return [r.level,r.full]
  }
  assert.deepEqual(back(37,34),[34,undefined],'一直在做的 34 款不受影响，做完一款补一款')
  assert.deepEqual(back(37,1),[10,undefined],'全断了也至少保留起步 10 款，不暴砍到 3 款')
  assert.deepEqual(back(12,34),[12,undefined],'停下前已经减过的，不因恢复抬高')
  assert.deepEqual(back(8,1),[8,undefined],'原本低于起步款数的，不因恢复抬高')
  assert.deepEqual(back(8,1,2),[2,undefined])
})

test('making reopens at opening and grows as usual, and an old record starts again from ten',() => {
  const r:Ramp = {...fresh(30,0),level:12,full:0}
  reopened(r,{running:1,max:ceiling,now:minute})
  see(r,2)
  assert.deepEqual([r.level,r.history.at(-1)?.why],[10,'恢复后重新加起'])
  see(r,4.75)
  assert.equal(r.level,10)
  see(r,5)
  assert.equal(r.level,13)
  // 一直有余量时每三分钟加三款，直到上限。
  for (let at=5; at<60; at++) see(r,at)
  assert.equal(r.level,40)
  assert.equal(restore(r,ceiling,0),r,'按现行起步款数记的照原样接着用')
  // 旧记录低于 10 款的重新起步，更高的保留。
  const history = [{at:'2026-12-25T15:40:18.942Z',from:3,to:8,why:'人工调整'}]
  const old = restore({level:8,since:5,full:true,history},30,minute)
  assert.deepEqual([old.level,old.full,old.history.length,old.history[0]],[10,undefined,2,history[0]])
  assert.equal(restore({level:17,since:5,first:[],recent:[],history},20,minute).level,17)
  assert.deepEqual([restore({level:3,history},8,0).level,restore(undefined,30,0).level],[8,10])
})

test('memory is kept for what running games will still use before a new one is let in',() => {
  assert.equal(perGame([]),3,'还没测到时按 3 GB')
  assert.equal(perGame([0.5,0.8]),3,'刚开工占得少，也按 3 GB 留')
  assert.equal(perGame([1,2,12]),5,'一款的尖峰只抬高平均')
  // 84 GB 可用，10 款各用了 0.5 GB，还要给它们留 25 GB。
  assert.equal(roomFor(84,32,3,Array(10).fill(0.5)),9)
  assert.equal(roomFor(30,32,3,[]),0)
  assert.equal(roomFor(40,32,3,[8]),2)
  // 90 GB 可用、底线 32 GB 时，从空队列派满 15 款仍有余。
  assert.equal(roomFor(90,32,3,[]),19)
})
