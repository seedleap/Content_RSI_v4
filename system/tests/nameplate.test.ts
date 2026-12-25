import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { load } from './commerce-kit.ts'

// 昵称定位只读几项尺寸和样式，用替身即可核对。真实浏览器里的表现由 test:workflow 的双端回归覆盖。
type Head = { sessionId:string, x:number, y:number, foot?:number }
const label = { width:60, height:20 }
async function stage(t:TestContext, { width=400, height=580, notch=0, ids=['a'] } = {}) {
  const { createPresence } = await load('src/presence.ts')
  const tags = ids.map(id => ({ dataset:{lpHead:id}, hidden:true, offsetWidth:label.width, offsetHeight:label.height, style:{transform:''} }))
  const before = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable:true, value:() => ({
    paddingTop:notch + 'px', paddingRight:'0px',
    getPropertyValue:(name:string) => ({'--lp-capsule-width':'200px','--lp-capsule-height':'68px'})[name] ?? '',
  }) })
  t.after(() => before ? Object.defineProperty(globalThis, 'getComputedStyle', before) : Reflect.deleteProperty(globalThis, 'getComputedStyle'))
  const presence = createPresence()
  presence.mount({ children:tags, clientWidth:width, clientHeight:height, style:{} })
  // 坐标按像素给出，返回每个昵称的左、上、右、下，隐藏时为 undefined。
  return (...heads:Array<{x:number, y:number, foot?:number}>) => {
    presence.draw({ players:ids.map(sessionId => ({sessionId})) }, heads.map(({x, y, foot}, i):Head =>
      ({ sessionId:ids[i], x:x / width, y:y / height, ...(foot === undefined ? {} : {foot:foot / height}) })))
    return tags.map(tag => {
      if (tag.hidden) return
      const [x, top] = tag.style.transform.match(/-?[\d.]+(?=px)/g)!.map(Number)
      return { left:x - label.width / 2, right:x + label.width / 2, top, bottom:top + label.height }
    })
  }
}
const near = (actual:number, expected:number) => assert.ok(Math.abs(actual - expected) < .01, actual + ' 应为 ' + expected)

test('a name sits above the head, and under the feet when the top has no room', async t => {
  const draw = await stage(t)
  const [free] = draw({ x:120, y:300, foot:346 })
  near(free!.bottom, 296)
  near((free!.left + free!.right) / 2, 120)
  const [top] = draw({ x:120, y:20, foot:66 })
  near(top!.top, 70)
  // 头顶刚出屏、身体还在屏内时昵称仍在脚下，整个人出屏后隐藏。
  near(draw({ x:120, y:-10, foot:36 })[0]!.top, 40)
  assert.equal(draw({ x:120, y:-60, foot:-14 })[0], undefined)
  assert.equal(draw({ x:120, y:-10 })[0], undefined)
})

test('a name never enters the 200×68 capsule or the notch', async t => {
  for (const notch of [0, 47]) for (const width of [320, 360, 400, 430]) {
    const draw = await stage(t, { width, height:640, notch })
    for (let x = 0; x <= width; x += 5) for (let y = 0; y <= 200; y += 5) for (const foot of [undefined, y + 46]) {
      const [box] = draw({ x, y, foot })
      const at = JSON.stringify({ notch, width, x, y, foot, box })
      assert.ok(box!.top >= notch && box!.left >= 0 && box!.right <= width, at)
      assert.ok(box!.right <= width - 200 || box!.top >= notch + 68, at)
    }
  }
})

test('without a foot, or with no room below, the name stops at the edge it must clear', async t => {
  const draw = await stage(t)
  near(draw({ x:350, y:40 })[0]!.top, 72)
  near(draw({ x:60, y:10 })[0]!.top, 4)
  // 角色占满整屏高度，脚下没有位置。
  near(draw({ x:350, y:40, foot:578 })[0]!.top, 72)
})

test('names pull in at the left and right edges', async t => {
  const draw = await stage(t)
  assert.deepEqual([draw({ x:2, y:300 })[0]!.left, draw({ x:398, y:300 })[0]!.right], [4, 396])
})

test('a bobbing head near the limit does not flip the name back and forth', async t => {
  const draw = await stage(t)
  const side = (y:number) => draw({ x:120, y, foot:y + 46 })[0]!.top > y ? 'below' : 'above'
  assert.equal(side(27), 'below')
  for (const y of [30, 26, 32, 28, 35]) assert.equal(side(y), 'below', String(y))
  assert.equal(side(41), 'above')
  for (const y of [38, 30, 29]) assert.equal(side(y), 'above', String(y))
  assert.equal(side(27), 'below')
})

test('crowded names stagger without going back under the capsule', async t => {
  const draw = await stage(t, { ids:['a','b','c'] })
  for (const [x, y] of [[200, 300], [340, 100], [340, 60], [60, 30]]) {
    const boxes = draw(...[0, 1, 2].map(i => ({ x:x + i * 6, y, foot:y + 46 })))
    for (const [i, box] of boxes.entries()) {
      assert.ok(box!.right <= 200 || box!.top >= 68, JSON.stringify(box))
      for (const other of boxes.slice(i + 1)) assert.ok(box!.bottom <= other!.top || other!.bottom <= box!.top, JSON.stringify([box, other]))
    }
  }
})
