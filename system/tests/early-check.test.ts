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

test('delivery, visible frame, local receipt and confirmed exposure are distinct', async () => {
  const { checkExposure } = await import(helper.href)
  const calls=['delivery','render','exp_exposure'].map(stage=>({stage,opportunity:'one',accepted:true}))
  const seen={calls,opportunity:'one',painted:true,confirmed:true}
  assert.equal(checkExposure(seen),'confirmed')
  assert.throws(()=>checkExposure({...seen,painted:false}), /visibleFrame/)
  assert.throws(()=>checkExposure({...seen,confirmed:false}), /confirmRender.result/)
  assert.throws(()=>checkExposure({...seen,calls:[calls[0],calls[2]]}), /render.missing/)
  assert.throws(()=>checkExposure({...seen,calls:[...calls,calls[2]]}), /extraStage/)
  assert.throws(()=>checkExposure({...seen,calls:[calls[0],calls[1],{...calls[2],opportunity:'two'}]}), /exp_exposure.missing/)
  for(const i of [0,1,2]){
    const bad=calls.map((v,j)=>j===i?{...v,accepted:undefined}:v)
    assert.throws(()=>checkExposure({...seen,calls:bad}),new RegExp(calls[i].stage+'.localAcceptanceUnknown'))
  }
})

test('trusted early input may interrupt a delivered opportunity but cannot manufacture exposure', async () => {
  const { checkExposure } = await import(helper.href)
  const delivery={stage:'delivery',opportunity:'first',accepted:true}
  const stopped={calls:[delivery],opportunity:'first',confirmed:false,interrupted:true}
  assert.equal(checkExposure(stopped),'unknown')
  assert.equal(checkExposure({...stopped,painted:false}),'not_yet_visible')
  assert.equal(checkExposure({...stopped,painted:true}),'visible_unconfirmed')
  assert.equal(checkExposure({...stopped,painted:'scheduled'}),'unknown')
  assert.throws(()=>checkExposure({...stopped,confirmed:true}), /confirmRender.result/)
  assert.throws(()=>checkExposure({...stopped,calls:[delivery,{...delivery,stage:'render'}]}),/extraStage/)
  assert.throws(()=>checkExposure({...stopped,interrupted:false}), /render.missing/)
})
