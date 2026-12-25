import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finished, fresh, levels, observe, type Ramp } from '../queue/ramp.ts'

const minute = 60*1000
// 在当前级别跑完一批，每款都在进入本级之后派发。
function batch(r:Ramp, now:number, sample:{pace?:number,late?:number} = {}, max=30) {
  const {level} = r
  observe(r,{running:level,max,now})
  for (let n=0; n<level; n++) finished(r,{item:String(n),late:0,pace:100,...sample},{startedAt:now,max,now})
}

test('the number of games made at once climbs one step per steady batch and stops at the ceiling',() => {
  assert.deepEqual(levels(30),[3,6,10,15,20,30])
  assert.deepEqual(levels(12),[3,6,10,12])
  assert.deepEqual(levels(2),[2])
  const r = fresh(30,1)
  assert.equal(r.level,3)
  const seen = [r.level]
  for (let now=2; now<9; now++) { batch(r,now); seen.push(r.level) }
  assert.deepEqual(seen,[3,6,10,15,20,30,30,30])
  assert.equal(r.baseline,100)
  // 调低上限立刻收紧，在途作品不归它管。
  observe(r,{running:30,max:8,now:20})
  assert.equal(r.level,8)
  assert.equal(r.history.at(-1)?.why,'调整了上限')
})

test('a step up needs a full batch started at this level while it was really full',() => {
  const r = fresh(30,1000)
  for (let n=0; n<6; n++) finished(r,{item:'x',late:0,pace:100},{startedAt:1001,max:30,now:1002})
  assert.equal(r.level,3,'没有跑满过，不能说明这一级稳')
  observe(r,{running:3,max:30,now:1003})
  finished(r,{item:'old',late:0,pace:100},{startedAt:999,max:30,now:1004})
  assert.equal(r.level,3,'上一级派发的不算')
  finished(r,{item:'y',late:0,pace:100},{startedAt:1003,max:30,now:1005})
  assert.equal(r.level,6)
  // 大多没有做完的一批不能用来升级。
  batch(r,1006,{pace:undefined})
  assert.equal(r.level,6)
  assert.equal(r.batch.length,0)
})

test('timeouts or a pace over 1.2 times the first level step back down',() => {
  const r = fresh(30,1)
  batch(r,2)
  batch(r,3,{pace:119})
  assert.equal(r.level,10)
  batch(r,4,{pace:121})
  assert.equal(r.level,6)
  assert.match(r.history.at(-1)!.why,/121 分钟.*100 分钟/)
  batch(r,5,{late:1})
  assert.equal(r.level,3)
  assert.match(r.history.at(-1)!.why,/6 次超时/)
  batch(r,6,{late:1})
  assert.equal(r.level,3,'最低一级不再往下退')
})

test('strain has to last a minute, and each further step down waits ten',() => {
  const r = fresh(30,0)
  for (let now=1; now<4; now++) batch(r,now)
  assert.equal(r.level,15)
  const strain = '可用内存 20 GB，低于 32 GB'
  const at = (now:number, why?:string) => { observe(r,{strain:why,running:5,max:30,now}); return r.level }
  assert.equal(at(10*minute,strain),15)
  assert.equal(at(10.5*minute),15)
  assert.equal(at(11*minute,strain),15,'中间恢复过，重新计时')
  assert.equal(at(12*minute,strain),10)
  assert.equal(at(15*minute,strain),10)
  assert.equal(at(22*minute,strain),6)
  assert.equal(r.history.at(-1)!.why,strain)
})
