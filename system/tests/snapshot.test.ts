import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { create } from '../workshop/game.ts'
import { logState, readGame } from '../workshop/ledger.ts'
import { keepSnapshot, restoreSnapshot, snapshots } from '../workshop/snapshot.ts'

function game(t:TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'v4-snapshot-')))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const g = create(root,'https://example.org/review',{model:'m',effort:'high'},{id:'sample'})
  const dir = join(root,'sample'), work = join(dir,'work')
  g.run.phase = 'integrate'
  logState(dir,g,'integrating')
  const write = (path:string, text:string) => {
    mkdirSync(dirname(join(work,path)),{recursive:true})
    writeFileSync(join(work,path),text)
  }
  return {dir,g,work,write}
}

test('a snapshot keeps the whole work copy, including what a seal would refuse, but not what can be reinstalled',t=>{
  const {dir,work,write} = game(t)
  write('index.html','prototype')
  write('loopit/src/Game.tsx','game')
  write('loopit/.env.local','LEVEL=2')
  write('loopit/debug.log','trace')
  write('loopit/coverage','a file, not a cache folder')
  for (const folder of ['node_modules/pkg','loopit/node_modules/pkg','loopit/dist','loopit/.screenshots/qa']) write(folder+'/file','rebuilt')
  // A link is one of the reasons a check fails, so it must not stop the repair that removes it.
  symlinkSync('src/Game.tsx',join(work,'loopit/link.tsx'))
  symlinkSync('missing',join(work,'loopit/broken'))
  assert.equal(keepSnapshot(dir,1),'repair-1')
  const kept = join(dir,'snapshots','repair-1')
  assert.deepEqual(readdirSync(kept).sort(),['index.html','loopit'])
  assert.deepEqual(readdirSync(join(kept,'loopit')).sort(),['.env.local','broken','coverage','debug.log','link.tsx','src'])
  assert.equal(readlinkSync(join(kept,'loopit/link.tsx')),'src/Game.tsx')
  assert.ok(lstatSync(join(kept,'loopit/broken')).isSymbolicLink())
  // The copy belongs to the repair it was taken for. A continued repair must not replace it.
  write('loopit/src/Game.tsx','half repaired')
  assert.equal(keepSnapshot(dir,1),undefined)
  assert.equal(readFileSync(join(kept,'loopit/src/Game.tsx'),'utf8'),'game')
  assert.ok(!readdirSync(dir).some(name=>name.startsWith('.snapshot-')))
})

test('restoring swaps the whole copy, keeps what it replaced and survives a stop between the two moves',t=>{
  const {dir,g,work,write} = game(t)
  assert.throws(()=>restoreSnapshot(dir,g),/还没有返修快照/)
  write('loopit/a.ts','one')
  keepSnapshot(dir,1)
  write('loopit/a.ts','two')
  keepSnapshot(dir,2)
  write('loopit/a.ts','three')
  write('loopit/added.ts','new')
  write('loopit/node_modules/pkg/file','installed')
  // The default is the state before the latest repair.
  assert.deepEqual(restoreSnapshot(dir,g),{snapshot:'repair-2',replaced:'replaced-1'})
  assert.equal(readFileSync(join(work,'loopit/a.ts'),'utf8'),'two')
  assert.ok(!existsSync(join(work,'loopit/added.ts')))
  assert.equal(readFileSync(join(dir,'snapshots/replaced-1/loopit/node_modules/pkg/file'),'utf8'),'installed')
  assert.equal(readGame(dir).run.restored,'repair-2')
  assert.equal(restoreSnapshot(dir,g,'replaced-1').replaced,'replaced-2')
  assert.equal(readFileSync(join(work,'loopit/added.ts'),'utf8'),'new')
  // Stopped after the old copy moved out: there is no work/, and running it again finishes the swap.
  renameSync(work,join(dir,'snapshots','replaced-3'))
  assert.deepEqual(restoreSnapshot(dir,g,'1'),{snapshot:'repair-1',replaced:undefined})
  assert.equal(readFileSync(join(work,'loopit/a.ts'),'utf8'),'one')
  assert.deepEqual(snapshots(dir),['repair-1','repair-2','replaced-1','replaced-2','replaced-3'])
})

test('only an unsigned game past integration can go back to a snapshot',t=>{
  const {dir,g,write} = game(t)
  write('loopit/a.ts','one')
  keepSnapshot(dir,1)
  const signed = {...g,current:{runId:g.run.runId,methodId:g.run.methodId,digest:'a'.repeat(64)}}
  for (const other of [signed,{...g,run:{...g.run,phase:'create' as const}},{...g,run:{...g.run,phase:'done' as const}}])
    assert.throws(()=>restoreSnapshot(dir,other),/尚未签收/)
  assert.deepEqual(snapshots(dir),['repair-1'])
})
