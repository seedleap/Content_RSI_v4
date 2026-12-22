import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { repo } from '../workshop/files.ts'

test('固定首访只接受预登记、完整同代原分配，不用缺失或中途结果判胜',()=>{
  const program=String.raw`
from system.feedback import FIXED_PLAY, fixed_evidence, validate_experiment, Problem
card=dict(id='demo',unit='user',source='feed',arms=['A','B'],weights=[1,1],maxUnits=200,
    change='opt-in',primary='play > 300s',analysisPlan=dict(method=FIXED_PLAY,alpha=.05),
    startsAt='2030-01-01T00:00:00Z',endsAt='2030-01-08T00:00:00Z',publication='pub')
validate_experiment(card,True)
for change in (dict(unit='room'),dict(metric=dict(event='go',element='timer',seconds=300)),dict(shared=True)):
    try:validate_experiment(dict(card,**change),True)
    except Problem:continue
    raise AssertionError(change)
q=dict(status='ok',blocks=[],attribution='verified_visit_marker',snapshot='s',publication='pub',fixedPlay=FIXED_PLAY,
    start='2030010108',untilExclusive='2030010808',missingHours=0,staleHours=0,uncoveredHours=0,tailGaps=0,
    crossArmUnits=0,policyCount=1,missingEvidence=[],sampleProgress=dict(unit='user',includedUnits=200,includedPeople=200,maxUnits=200),
    binary=dict(unit='user',waiting=0,atLimit=True,ended=True,A=dict(n=100,success=40,unknown=0),B=dict(n=100,success=60,unknown=0)),
    assignmentEvidence=dict(firstAssignedVisitPlaySeconds=dict(A=dict(assigned=100,gt300=40,unpaired=0),B=dict(assigned=100,gt300=60,unpaired=0))))
ack=dict(task='ok',checked='2029-12-31T23:59:00Z')
r=fixed_evidence(card,ack,q)
assert abs(r['pValue']-.004677734981)<1e-10 and abs(r['delta']-.2)<1e-10
assert .06<r['interval95'][0]<.07 and .32<r['interval95'][1]<.34 and r['decision'] is None
for broken in [dict(snapshot=None),dict(fixedPlay=None),dict(publication='other'),dict(tailGaps=1),
               dict(status='pending'),dict(blocks=['evidence']),dict(binary=dict(q['binary'],waiting=1))]:
    assert 'pValue' not in fixed_evidence(card,ack,dict(q,**broken))
try:fixed_evidence(card,dict(ack,checked='2030-01-02T00:00:00Z'),q)
except Problem:pass
else:raise AssertionError('late')
q['binary']['A']['unknown']=1
q['assignmentEvidence']['firstAssignedVisitPlaySeconds']['A']['unpaired']=1
r=fixed_evidence(card,ack,q)
assert 'pValue' not in r and abs(r['deltaBounds'][0]-.19)<1e-10
`
  const p=spawnSync(process.platform==='win32'?'python':'python3',['-B','-c',program],{cwd:repo,encoding:'utf8'})
  assert.equal(p.status,0,p.stderr)
})
