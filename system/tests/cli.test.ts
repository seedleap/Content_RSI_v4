import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { repo, writeJSON } from '../workshop/files.ts'
import { create, reviewLink } from '../workshop/game.ts'

const id='game_1217_0001'
const url='https://example.org/review'
const actor={model:'stub',effort:'high'}

function sandbox(t:TestContext) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'v4-cli-')))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const games=join(home,'games'), game=join(games,id)
  mkdirSync(games)
  // Only the fixture executable is on PATH. No external model or platform can run.
  function cli(exit:number, ...args:string[]) {
    const result=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),...args],{
      cwd:home,encoding:'utf8',timeout:20000,env:{HOME:home,PATH:home,TMPDIR:home,CONTENT_RSI_V4_GAMES_DIR:games},
    })
    assert.ifError(result.error)
    assert.equal(result.status,exit,result.stderr+' '+result.stdout)
    return result
  }
  return {home,games,game,cli}
}

test('the CLI exposes four operations and rejects unsupported options before creation',t=>{
  const {cli,game}=sandbox(t)
  const usage=cli(0,'--help').stdout
  for (const verb of ['make','status','play','publish']) assert.match(usage,new RegExp('  '+verb+' '))
  cli(1,'make',url,'--id',id,'--notify')
  cli(1,'make',url,'--id','../escape')
  cli(1,'make',url,'--local-only','false')
  cli(1,'publish',id,'--target','prod')
  cli(1,'status','..')
  assert.ok(!existsSync(game))
})

test('manifest validation, BV normalization, duplicate suppression and per-line failures', {skip:process.platform==='win32'},t=>{
  const {home,games,cli}=sandbox(t)
  const calls=join(home,'calls')
  writeFileSync(join(home,'codex'),`#!${process.execPath}
const fs = require('node:fs')
fs.appendFileSync(__dirname+'/calls',JSON.stringify(fs.readFileSync(0,'utf8'))+'\\n')
console.log(JSON.stringify({type:'thread.started',thread_id:require('node:crypto').randomUUID()}))
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'无法观看测评'}}))
console.log(JSON.stringify({type:'turn.completed'}))
`,{mode:0o700})
  const bv='https://www.bilibili.com/video/BV1234567890/'
  assert.equal(reviewLink(bv+'?p=1&share=example'),reviewLink(bv))
  assert.notEqual(reviewLink(bv+'?p=2'),reviewLink(bv))
  assert.throws(()=>reviewLink(bv+'?token=private'),/凭据/)
  writeFileSync(join(home,'links.txt'),[
    ' # 本地清单','',bv+'?share=one&p=2',url+'?token=do-not-print',bv+'?p=2',url,
  ].join('\r\n'))
  cli(1,'make','links.txt','--id',id)
  assert.ok(!existsSync(calls))
  const r=cli(1,'make','links.txt','--local-only')
  const rows=r.stdout.trim().split('\n').map(s=>JSON.parse(s))
  assert.deepEqual(rows.map(x=>x.status),['blocked','failed','skipped','blocked'])
  assert.equal(rows[0].gameId,rows[2].gameId)
  assert.notEqual(rows[0].gameId,rows[3].gameId)
  assert.doesNotMatch(r.stdout+r.stderr,/do-not-print/)
  const prompts=readFileSync(calls,'utf8').trim().split('\n')
  assert.equal(prompts.length,2)
  assert.ok(prompts[0].includes(bv+'?p=2'))
  assert.ok(prompts[1].includes(url))
  assert.equal(JSON.parse(cli(0,'make',url,'--local-only').stdout).status,'skipped')
  assert.equal(readFileSync(calls,'utf8').trim().split('\n').length,2)
  assert.ok(!existsSync(join(games,rows[0].gameId,'releases')))
})

test('status is read-only and distinguishes local acceptance, partial and confirmed publication',t=>{
  const {games,game,cli}=sandbox(t)
  const g=create(games,url,actor,{id})
  const current={runId:g.run.runId,methodId:g.run.methodId,digest:'a'.repeat(64)}
  const file=join(game,'game.json')
  writeJSON(file,{...g,status:'ready',current,run:{...g.run,phase:'done'}})
  const before=readFileSync(file)
  const query=()=>JSON.parse(cli(0,'status',id).stdout)
  assert.equal(query().publication,'local-only')
  const receipts=join(game,'releases')
  mkdirSync(receipts)
  const record=(target:string,digest=current.digest)=>writeJSON(join(receipts,target+'.json'),{
    ...current,gameId:id,target,digest,projectId:target+'-project',taskId:target+'-task',profile:target,
    coverDigest:'f'.repeat(64),releaseId:'release-'+target,status:'live',step:'release-status',checkedAt:new Date().toISOString(),
  })
  record('staging')
  assert.equal(query().publication,'incomplete')
  record('prod','b'.repeat(64))
  assert.equal(query().publication,'incomplete')
  record('prod')
  const confirmed=query()
  assert.equal(confirmed.publication,'live')
  assert.match(confirmed.releases.prod.url,/\/prod-project$/)
  const prod=join(receipts,'prod.json')
  writeJSON(prod,{...JSON.parse(readFileSync(prod,'utf8')),profile:'staging'})
  assert.equal(JSON.parse(cli(1,'status',id).stdout).publication,'incomplete')
  writeFileSync(prod,'{"unfinished":')
  assert.equal(JSON.parse(cli(1,'status',id).stdout).publication,'incomplete')
  assert.deepEqual(readFileSync(file),before)
  assert.ok(!existsSync(join(game,'.writer')))
})

test('publishing never takes the lock of a live writer or accepts an unfinished draft',t=>{
  const {games,game,cli}=sandbox(t)
  create(games,url,actor,{id})
  const lock=join(game,'.writer')
  writeJSON(lock,{pid:process.pid,token:'busy'})
  cli(1,'publish',id)
  assert.equal(JSON.parse(readFileSync(lock,'utf8')).token,'busy')
  rmSync(lock)
  const output=cli(1,'publish',id)
  assert.equal(JSON.parse(output.stdout).publication,'incomplete')
  assert.ok(!existsSync(join(game,'releases')))
  assert.ok(!existsSync(lock))
})

test('another active make command cannot start a duplicate production in the same library',t=>{
  const {games,game,cli}=sandbox(t)
  const lock=join(games,'.writer')
  writeJSON(lock,{pid:process.pid,token:'first-list'})
  const blocked=cli(1,'make',url,'--id',id,'--local-only')
  assert.match(blocked.stderr,/运行/)
  assert.equal(JSON.parse(readFileSync(lock,'utf8')).token,'first-list')
  assert.ok(!existsSync(game))
})
