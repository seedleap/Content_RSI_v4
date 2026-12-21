import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeJSON } from '../workshop/files.ts'
import { readGame, type Game } from '../workshop/ledger.ts'
import { finishLocalMake } from '../release/localMake.ts'

function fixture() {
  const root=mkdtempSync(join(tmpdir(),'v4-local-transition-'))
  const dir=join(root,'demo')
  mkdirSync(join(dir,'releases'),{recursive:true})
  const current={runId:'run',methodId:'method',digest:'digest'}
  const game:Game={schemaVersion:1,gameId:'demo',title:'demo',url:'https://example.org',
    createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ready',current,
    localOnly:true,pendingLocalMake:'run',
    run:{...current,phase:'done',repairs:0,inputTokens:null,outputTokens:null}}
  const save=(g:Game)=>writeJSON(join(dir,'game.json'),g)
  const receipt=(target:string,change:object={})=>writeJSON(join(dir,'releases',target+'.json'),
    {gameId:'demo',...current,target,profile:target,taskId:target+'1',projectId:target,
      status:'live',step:'release-status',releaseId:target+'2',...change})
  save(game)
  receipt('prod')
  return {dir,game,save,receipt,clean:()=>rmSync(root,{recursive:true,force:true})}
}

test('明确双端同版公开后仅解除首次本地制作，后来再次暂停不被撤销',t=>{
  const {dir,game,save,receipt,clean}=fixture()
  t.after(clean)
  receipt('staging')
  assert.equal(finishLocalMake(dir,game),true)
  const released=readGame(dir)
  assert.equal(released.localOnly,false)
  assert.equal(released.pendingLocalMake,undefined)
  assert.match(readFileSync(join(dir,'runs.jsonl'),'utf8'),/local-make-published/)
  save({...released,localOnly:true})
  assert.equal(finishLocalMake(dir,readGame(dir)),false)
  assert.equal(readGame(dir).localOnly,true)
})

test('单端、回执漂移、审核中、旧档、交接和主动暂停均保留原标记',t=>{
  const {dir,game,save,receipt,clean}=fixture()
  t.after(clean)
  const held=(g=game)=>{
    assert.equal(finishLocalMake(dir,g),false)
    assert.equal(readGame(dir).localOnly,true)
  }
  held()
  for(const change of [{projectId:'prod'},{profile:'prod'},{gameId:'other'},{step:'release'},
     {status:'in_review'},{status:'unknown'},{resumeBlocked:true},{methodId:'old'},
     {taskId:''},{digest:'old'},{runId:'other'},{coverDigest:'new'},{listingDigest:'other'}]){
    receipt('staging',change)
    held()
  }
  receipt('staging')
  for(const change of [{pendingLocalMake:undefined},{pendingLocalMake:'other'},{problem:'paused'}]){
    save({...game,...change})
    held(readGame(dir))
  }
  held() // Another writer changed the record during publish.
  save(game)
  mkdirSync(join(dir,'origin'))
  held()
})
