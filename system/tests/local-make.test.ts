import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeJSON } from '../workshop/files.ts'
import { endLocalMake, readGame, type Game } from '../workshop/ledger.ts'

test('双端公开后只解除首次本地制作的标记，主动暂停、旧档和交接作品保留原标记',t=>{
  const root=mkdtempSync(join(tmpdir(),'v4-local-transition-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'demo')
  mkdirSync(dir)
  const current={runId:'run',methodId:'method',digest:'digest'}
  const game:Game={schemaVersion:1,gameId:'demo',title:'demo',url:'https://example.org',
    createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ready',current,
    localOnly:true,pendingLocalMake:'run',
    run:{...current,phase:'done',repairs:0,inputTokens:null,outputTokens:null}}
  const save=(g:Game)=>writeJSON(join(dir,'game.json'),g)
  const held=()=>{
    assert.equal(endLocalMake(dir,readGame(dir)),false)
    assert.equal(readGame(dir).localOnly,true)
  }
  for(const change of [{pendingLocalMake:undefined},{pendingLocalMake:'other'},{problem:'paused'}]){
    save({...game,...change})
    held()
  }
  save(game)
  mkdirSync(join(dir,'origin'))
  held()
  rmSync(join(dir,'origin'),{recursive:true})
  assert.equal(endLocalMake(dir,readGame(dir)),true)
  const released=readGame(dir)
  assert.equal(released.localOnly,false)
  assert.equal(released.pendingLocalMake,undefined)
  assert.match(readFileSync(join(dir,'runs.jsonl'),'utf8'),/local-make-published/)
  // 之后再次暂停不被撤销。
  save({...released,localOnly:true})
  held()
})
