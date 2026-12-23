import test from 'node:test'
import assert from 'node:assert/strict'

const helper = new URL('../../.agents/skills/loopit-content-iteration/scripts/early-check.mjs', import.meta.url)
const { checkPair, checkReconnect } = await import(helper.href)

function trial(arm: string) {
  const assigned = { arm, member:'first', room:'r', instance:'i', epoch:'one', publication:'current' }
  return {assigned, result:{...assigned}, paintedAt:2, actionAt:3, success:false}
}
test('paired early input checks both arms without requiring a player success', () => {
  const A=trial('A'), B=trial('B')
  checkPair({A,B})
  for (const bad of [undefined, A, {...B,paintedAt:null}, {...B,paintedAt:4},
                     {...B,actionAt:NaN}, {...B,success:null}, {...B,result:null}]) {
    assert.throws(()=>checkPair({A,B:bad}), /B\./)
  }
})
test('room result follows first assigned member, instance, epoch, publication and arm', () => {
  const A=trial('A'), B=trial('B')
  checkPair({A,B}, 'room')
  for (const k of Object.keys(A.result)) {
    for (const v of [undefined, 'other']) {
      assert.throws(()=>checkPair({A:{...A,result:{...A.result,[k]:v}},B}, 'room'), /A\./)
    }
    const empty={...A.assigned,[k]:''}
    assert.throws(()=>checkPair({A:{...A,assigned:empty,result:empty},B}, 'room'), /A\./)
  }
  const other={...B.assigned,publication:'old'}
  assert.throws(()=>checkPair({A,B:{...B,assigned:other,result:other}},'room'), /B\.pair\.publication/)
  assert.throws(()=>checkPair({A,B}, 'rooms'), /unit/)
})
test('forced late success cannot reopen, duplicate or commit during cancellation', async () => {
  const stages=['disconnect','lateSuccess','cancel','recover']
  const calls:string[]=[]
  const play=async(step:string)=>{
    calls.push(step)
    return { live:step==='recover', commits:0, assignments:1, exposures:1 }
  }
  await checkReconnect(play)
  assert.deepEqual(calls,stages)
  for (const [at,field,value] of [['lateSuccess','live',true],['cancel','commits',1],
      ['recover','live',false],['recover','assignments',2],['recover','exposures',2],
      ['disconnect','live',null]] as const) {
    await assert.rejects(checkReconnect(async(step:string)=>{
      const state=await play(step)
      return step===at ? {...state,[field]:value} : state
    }),new RegExp(at+'\\.'+field))
  }
})
