import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { repo } from '../workshop/files.ts'
import { readGame, readMethod } from '../workshop/ledger.ts'
import { fakeReview } from './fake-review.ts'

const id='game_1224_0001'
const thread='11111111-2222-3333-4444-555555555555'
function sandbox(t:TestContext){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'v4-opus-')))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const games=join(home,'games'), game=join(games,id),room=join(home,'check-room.mjs')
  const hub=join(home,'.codex/skills/claude-control-hub/scripts/hub.mjs')
  mkdirSync(dirname(hub),{recursive:true})
  writeFileSync(room,"console.log('TWO-PLAYER CHECK PASSED')")
  const env={HOME:home,PATH:home,TMPDIR:home,CONTENT_RSI_V4_GAMES_DIR:games,CONTENT_RSI_V4_ROOM_CHECK:room,
    CONTENT_RSI_V4_REVIEW_PROFILE:join(home,'profile'),CONTENT_RSI_V4_REVIEW_CHROME:join(home,'no-chrome')}
  const start=(...args:string[])=>{
    const child=spawnSync(process.execPath,['--experimental-strip-types',join(repo,'system/cli.ts'),...args],
      {cwd:home,env,encoding:'utf8',timeout:30000})
    assert.ifError(child.error)
    assert.equal(child.status,1,child.stderr)
    return child
  }
  writeFileSync(hub,`
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
const args=process.argv.slice(2), prompt=fs.readFileSync(0,'utf8'), cwd=process.cwd()
if(args[0]==='stop')process.exit()
const first=fs.existsSync('reference.mov')
const source=first?fs.readFileSync('reference.mov','utf8'):null
const log=process.env.HOME+'/calls'
fs.appendFileSync(log,JSON.stringify({args,prompt,cwd,source})+'\\n')
const sessionId='${thread}'
console.error(JSON.stringify({event:'started',sessionId,termId:'test:'+sessionId}))
if(first){
  fs.writeFileSync('index.html','<p>draft</p>')
  if(args[0]==='run')process.exit(2)
}else if(fs.existsSync('loopit')){
  const check=prompt.match(/node (\\.tmp\\/[^ ]+room.mjs)/)[1]
  execFileSync(process.execPath,[check])
  console.error(JSON.stringify({error:'fixture finished'}))
  process.exit(1)
}else if(prompt.includes('https://example.org/clip.mov')){
  const watch=prompt.match(/node (\\.tmp\\/[^ ]+review.mjs)/)[1]
  const result=execFileSync(process.execPath,[watch,'frame','2','1'],{encoding:'utf8'})
  if(!fs.existsSync(result.trim().split('\\n').at(-1)))throw new Error('missing frame')
  fs.writeFileSync('index.html','<p>web</p>')
}
console.log(JSON.stringify({ok:true,status:'completed',sessionId,result:'done'},null,2))
`)
  const calls=()=>readFileSync(join(home,'calls'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
  return {home,game,env,start,calls}
}
test('a private movie survives resume without its original, viewer or reference in the prototype',t=>{
  const {home,game,start,calls}=sandbox(t)
  const source=join(home,'演示 video.MOV')
  writeFileSync(source,'example bytes')
  const first=JSON.parse(start('make',source,'--id',id).stdout)
  assert.match(first.resume,/resume /)
  assert.equal(first.localOnly,false)
  const g=readGame(game)
  assert.equal(g.threadId,thread)
  assert.deepEqual(readMethod(game,g.run.methodId).actor,{model:'claude-opus-5-6',effort:'xhigh'})
  assert.ok(!readFileSync(join(game,'game.json'),'utf8').includes(source))
  rmSync(source)
  const resumed=JSON.parse(start('resume',id).stdout)
  assert.match(resumed.problem,/fixture finished/)
  const [a,b,c]=calls()
  assert.deepEqual([a.args[0],b.args[0],c.args[0]],['run','reply','reply'])
  for(const turn of [a,b,c]){
    assert.equal(turn.args[turn.args.indexOf('--cwd')+1],turn.cwd)
    assert.equal(turn.args[turn.args.indexOf('--model')+1],'claude-opus-5-6')
    assert.equal(turn.args[turn.args.indexOf('--effort')+1],'xhigh')
    assert.ok(!turn.prompt.includes(source) && !turn.prompt.includes('review.mjs'))
    assert.doesNotMatch(turn.prompt,/音频仅可使用 Sound 插件|无法使用时保持静音/)
    if(turn!==a)assert.equal(turn.args[turn.args.indexOf('--session')+1],thread)
  }
  assert.equal(a.cwd,b.cwd)
  assert.equal(c.cwd,join(game,'work'))
  assert.equal(a.source,'example bytes')
  assert.equal(b.source,a.source)
  assert.match(a.prompt,/reference\.mov/)
  assert.ok(a.prompt.includes('做一个能让我玩半个小时的游戏'))
  assert.doesNotMatch(a.prompt,/\{\{review_url\}\}|底座|loopit|https?:/i)
  assert.equal(c.source,null)
  assert.equal(existsSync(join(game,'prototype','reference.mov')),false)
  assert.equal(existsSync(join(game,'runs',g.run.runId,'review.jsonl')),false)
})
test('Opus link input keeps the probe and viewing record, even for a media URL',t=>{
  const {home,game,env,start}=sandbox(t)
  const review=fakeReview(env.CONTENT_RSI_V4_REVIEW_PROFILE,join(home,'probe.json'))
  t.after(()=>review.stop())
  const response=JSON.parse(start('make','https://example.org/clip.mov','--id',id,'--local-only').stdout)
  assert.match(response.problem,/fixture finished/)
  assert.ok(readGame(game).prototype)
  assert.equal(review.probes(),1)
  assert.equal(existsSync(join(game,'prototype','.tmp')),false)
  const unseen=JSON.parse(start('make','https://example.org/review','--local-only').stdout)
  assert.match(unseen.problem,/首轮没有拿到测评视频画面/)
})
test('missing video and a directory cannot create a production record',t=>{
  const {home,game,start}=sandbox(t)
  const file=join(home,'missing.mov')
  assert.match(start('make',file,'--id',id).stderr,/本地视频/)
  mkdirSync(file)
  assert.match(start('make',file,'--id',id).stderr,/本地视频/)
  assert.ok(!existsSync(game))
})
