import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {setImmediate as flush} from 'node:timers/promises'
import {Desk} from '../desk.mjs'
import {claudeClient,claudeModels} from '../claude.mjs'

const row={model:claudeModels[0].id,effort:'high',text:'第一行\n  第二行'}
function fixture(t,opts={}) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000})
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const root=join(dir,'games'),data=join(dir,'private')
  const calls=[],starts=[],prompts=[],fences=[]
  let desk,term,streams=0
  const ok=data=>Response.json({ok:true,...data})
  async function request(url,init) {
    const path=new URL(url).pathname.slice(4)
    const body=init.body && JSON.parse(init.body)
    calls.push(path)
    if (path==='/slots/pick') {
      if (opts.http) return Response.json({error:'busy'},{status:opts.http})
      return ok({slot:{id:'mock'}})
    }
    if (path==='/slots') return ok({slots:[{id:'mock',activeTerms:[]}]})
    if (path==='/slots/mock/start') {
      starts.push(body)
      const {cwd,model,effort}=body
      term={cwd,model,effort,termId:'T'+starts.length,sessionId:'original',slotId:'mock',status:'waiting'}
      return ok({term,...term})
    }
    if (path==='/slots/mock/history') {
      const messages=prompts.length?[{role:'user',text:row.text},{role:'assistant',text:'完成'}]:
        opts.collision?[{role:'user',text:'已存在'}]:[]
      return ok({sessions:[],messages})
    }
    if (path.endsWith('/ready')) {
      const ready=starts.length>(opts.timeouts??1)
      if (!ready) t.mock.timers.tick(45001)
      return ok({term,ready})
    }
    if (path.endsWith('/prompt')) {
      prompts.push(body.text)
      fences.push(JSON.parse(desk.db.prepare('SELECT body FROM projects').get().body).pending.recovery?.attemptedSend)
      if (opts.lost) throw Error('lost response')
      writeFileSync(join(term.cwd,'index.html'),'mock')
      return ok({})
    }
    if (path.endsWith('/stream')) {
      streams++
      if (opts.denied) return new Response('',{status:403})
      if (streams<=opts.drops) return new Response('')
      return new Response('data: {"status":"running"}\n\ndata: {"status":"waiting"}\n\n')
    }
    if (path.endsWith('/stop')) return opts.stopFailed?new Response('',{status:403}):ok({})
    if (path==='/terms/'+term.termId)
      return ok({term:{...term,...opts.override},recentText:opts.screen??''})
    throw Error('unexpected mock route')
  }
  const open=()=>new Desk({root,data,models:claudeModels,run:claudeClient(request,dir).run})
  desk=open()
  t.after(async()=>{await desk.close();rmSync(dir,{recursive:true,force:true})})
  const batch={token:randomUUID(),rows:[row],tags:opts.tags??['自动恢复']}
  const [id]=desk.batch(batch,'mock')
  assert.deepEqual(desk.batch(batch,'mock'),[id])
  const tick=async(ms=0)=>{t.mock.timers.tick(ms);await flush();await flush()}
  return {calls,starts,prompts,fences,tick,get desk(){return desk},get p(){return desk.project(id)},
    async reload(){await desk.close();desk=open();desk.recover();desk.recover();await flush()}}
}

test('首次输入超时，持久退避、同一输入和会话，重复唤醒只发送一次',async t=>{
  const f=fixture(t)
  await f.tick()
  assert.equal(f.p.status,'queued',f.p.problem)
  assert.equal(f.p.pending.recovery.nextAt-Date.now(),10000)
  await f.reload()
  await f.tick(9999)
  assert.equal(f.starts.length,1)
  await f.tick(1)
  assert.equal(f.p.status,'ready',f.p.problem)
  assert.equal(f.p.version,1)
  assert.equal(f.p.messages.length,2)
  assert.equal(f.calls.filter(x=>x==='/slots/pick').length,1)
  assert.equal(f.starts.length,2)
  assert.deepEqual(f.starts[1],{...f.starts[0],sessionId:'original'})
  assert.deepEqual(f.prompts,[row.text])
  assert.deepEqual(f.fences,[true])
  await f.reload()
  await f.tick(180000)
  assert.equal(f.prompts.length,1)
})

test('10/30/90 秒用完后保留真实故障，重载不再运行',async t=>{
  const f=fixture(t,{timeouts:99})
  await f.tick()
  for(const ms of [10000,30000,90000]){
    assert.equal(f.p.pending.recovery.nextAt-Date.now(),ms)
    await f.tick(ms)
  }
  assert.equal(f.p.status,'error')
  assert.match(f.p.problem,/输入框超时/)
  assert.equal(f.desk.public(f.p).recovery.attempts,3)
  await f.reload()
  await f.tick(180000)
  assert.equal(f.starts.length,4)
  assert.equal(f.prompts.length,0)
})

test('停止后撤销退避，重启仍停止',async t=>{
  const f=fixture(t)
  await f.tick()
  f.desk.stop(f.p)
  await f.reload()
  await f.tick(180000)
  assert.equal(f.p.status,'halted')
  assert.equal(f.starts.length,1)
  assert.equal(f.prompts.length,0)
})

for (const [name,opts] of Object.entries({
  '相似标签':{tags:['杰宇组']},'有未知输出':{screen:'unknown'},'验证':{screen:'verify your account'},
  '连续限流':{screen:'rate limited rate limited'},'拒绝':{screen:'request refused'},
  '权限':{http:403},'认证':{http:401},'限流':{http:429},'档位变化':{override:{effort:'low'}},
  '无法确认退出':{stopFailed:true},'已有历史':{collision:true},
})) test(name+'不自动发送',async t=>{
  const f=fixture(t,opts)
  await f.tick()
  await f.tick(180000)
  assert.equal(f.p.status,'error',f.p.problem)
  assert.ok(f.starts.length<=1)
  assert.equal(f.prompts.length,0)
  assert.ok(f.p.problem)
})

for (const key of ['session','folder','input']) test(key+' 改变时停止自动恢复',async t=>{
  const f=fixture(t)
  await f.tick()
  if(key==='session') f.p.session.sessionId='other'
  if(key==='folder') writeFileSync(join(f.desk.cwd(f.p),'index.html'),'unexpected')
  if(key==='input') f.p.pending.text='changed'
  await f.tick(10000)
  assert.equal(f.p.status,'error')
  assert.equal(f.starts.length,1)
  assert.equal(f.prompts.length,0)
})

for (const screen of ['❯ 草稿','Yes, I trust this folder','request refused\n❯\n? for shortcuts']) {
  test('恢复时输入框有意外内容，不代按确认键或发送 '+screen.slice(0,6),async t=>{
    const opts={}
    const f=fixture(t,opts)
    await f.tick()
    opts.screen=screen
    await f.tick(10000)
    assert.equal(f.p.status,'error')
    assert.equal(f.calls.some(path=>path.endsWith('/send')),false)
    assert.equal(f.prompts.length,0)
  })
}

for (const opts of [{lost:true},{denied:true}]) test('发送回包丢失或事件流拒绝不补发 '+JSON.stringify(opts),async t=>{
  const f=fixture(t,{...opts,timeouts:0})
  await f.tick()
  assert.equal(f.p.status,'error')
  assert.deepEqual(f.fences,[true])
  await f.reload()
  assert.throws(()=>f.desk.resume(f.p),/不能重放/)
  await f.tick(180000)
  assert.equal(f.starts.length,1)
  assert.deepEqual(f.prompts,[row.text])
})

for (const drops of [1,10]) test('事件中断只核对原运行，断流次数 '+drops,async t=>{
  const f=fixture(t,{timeouts:0,drops})
  await f.tick()
  for (const ms of [10000,30000,90000].slice(0,drops)) {
    assert.equal(f.p.pending.recovery.phase,'checking')
    await f.tick(ms)
  }
  assert.equal(f.p.status,drops===1?'ready':'error',f.p.problem)
  assert.equal(f.starts.length,1)
  assert.equal(f.calls.filter(x=>x.endsWith('/stream')).length,Math.min(drops,3)+1)
  assert.deepEqual(f.prompts,[row.text])
})

test('Busy 沿用原队列和 30 秒间隔，不占恢复次数',async t=>{
  const opts={http:409,timeouts:0}
  const f=fixture(t,opts)
  await f.tick()
  assert.equal(f.p.status,'queued')
  assert.equal(f.p.pending.recovery.attempts,0)
  delete opts.http
  await f.tick(29999)
  assert.equal(f.starts.length,0)
  await f.tick(1)
  assert.equal(f.p.status,'ready')
  assert.deepEqual(f.prompts,[row.text])
})

test('核对期间停止，立即中止读流退避',async t=>{
  const f=fixture(t,{timeouts:0,drops:1})
  await f.tick()
  f.desk.stop(f.p)
  await f.tick(180000)
  assert.equal(f.p.status,'halted')
  assert.equal(f.calls.filter(x=>x.endsWith('/stream')).length,1)
  assert.deepEqual(f.prompts,[row.text])
})

test('原运行身份改变，既不重连也不向不匹配的终端发停止指令',async t=>{
  const opts={timeouts:0,drops:1}
  const f=fixture(t,opts)
  await f.tick()
  opts.override={sessionId:'other'}
  await f.tick(10000)
  assert.equal(f.p.status,'error')
  assert.equal(f.calls.filter(x=>/\/(stream|stop)$/.test(x)).length,1)
  assert.deepEqual(f.prompts,[row.text])
})

for(const checks of [0,3]) test('重载已发送记录只核对原运行，已用次数 '+checks,async t=>{
  const f=fixture(t,{timeouts:0})
  await f.tick()
  const p=f.p
  p.status='working'
  p.version=0
  p.ready=false
  p.messages.length=1
  p.pending={text:row.text,recovery:{attemptedSend:true,attempts:0,checks}}
  p.session={...p.session,sent:true,termId:'T1'}
  f.desk.save(p)
  const previous=f.calls.length
  await f.reload()
  await f.tick()
  assert.equal(f.p.status,checks===0?'ready':'halted',f.p.problem)
  assert.equal(f.starts.length,1)
  assert.equal(f.calls.slice(previous).filter(x=>x.endsWith('/stream')).length,checks===0?1:0)
  assert.deepEqual(f.prompts,[row.text])
})

test('杰宇批次退避和启动期间均拒绝手动竞争，原文只发送一次',async t=>{
  const f=fixture(t,{tags:['杰宇']})
  await f.tick()
  for (const status of ['queued','working']) {
    if (status==='working') t.mock.timers.tick(10000)
    assert.equal(f.p.status,status)
    assert.throws(()=>f.desk.chat(f.p,{...row,text:'手动另发'}),/还在制作/)
    assert.throws(()=>f.desk.resume(f.p),/没有待继续/)
  }
  await f.tick()
  assert.equal(f.p.status,'ready',f.p.problem)
  assert.deepEqual(f.prompts,[row.text])
  assert.deepEqual(f.fences,[true])
  assert.equal(f.p.messages.filter(m=>m.role==='user').length,1)
})

test('只匹配新建时的完整自定义标签，关闭优先，不从正文、设备名或后改标签推断',async t=>{
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const calls=[]
  const desk=new Desk({root:join(dir,'games'),data:join(dir,'private'),
    models:[...claudeModels,{id:'mock',provider:'codex',levels:['high']}],
    async run(job){calls.push([job.prompt,!!job.beforePrompt]);throw Error('模拟失败')}})
  t.after(async()=>{await desk.close();rmSync(dir,{recursive:true,force:true})})
  const text='杰宇\n自动恢复'
  const input={token:randomUUID(),rows:[
    {...row,text,tags:['小杰宇','杰宇实验','作者:杰宇','其他人']},
    {...row,tags:['杰宇']},
    {...row,tags:['自动恢复']},
    {...row,tags:['杰宇','自动恢复','关闭自动恢复']},
    {...row,model:'mock',tags:['杰宇','自动恢复']},
    row,
  ]}
  const ids=desk.batch(input,'杰宇')
  const disabled={...row,tags:['关闭自动恢复']}
  desk.batch({token:randomUUID(),tags:['杰宇'],rows:[disabled]},'mock')
  desk.batch({token:randomUUID(),tags:['关闭自动恢复'],rows:[input.rows[2]]},'mock')
  await flush()
  assert.deepEqual(calls.map(c=>c[1]),[false,true,true,false,false,false,false,false])
  assert.deepEqual(calls.map(c=>c[0]),[text,...Array(7).fill(row.text)])
  const old=desk.project(ids[5])
  desk.editTags(old,{tags:['杰宇'],expected:[]})
  assert.deepEqual(desk.batch({...input,tags:['杰宇']},'mock'),ids)
  desk.recover()
  await flush()
  assert.equal(old.pending.recovery,undefined)
  assert.equal(calls.length,8)
  desk.chat(desk.project(ids[1]),row)
  await flush()
  assert.deepEqual(calls[8],[row.text,false])
})

test('同批两种开启方式各自恢复，未开启的第三行不动，重入和重交 UUID 不增加投递',async t=>{
  const {InputNotReady}=await import('../recovery.mjs')
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const seen=new Map(),sends=[]
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000})
  const desk=new Desk({root:join(dir,'games'),data:join(dir,'private'),models:claudeModels,
    async run(job){
      seen.set(job.id,(seen.get(job.id)??0)+1)
      const link={slotId:'mock',sessionId:'s'+job.id,established:false}
      job.saveSession(link)
      if(!job.recovering) throw new InputNotReady()
      job.beforePrompt({...link,sentAt:Date.now()})
      sends.push(job.id)
      return 'ok'
    }})
  t.after(async()=>{await desk.close();rmSync(dir,{recursive:true,force:true})})
  const yes={...row,tags:['自动恢复']}
  const input={token:randomUUID(),rows:[yes,{...row,tags:['杰宇']},row]}
  const ids=desk.batch(input,'mock')
  await flush()
  desk.recover()
  assert.deepEqual(desk.batch(input,'mock'),ids)
  t.mock.timers.tick(10000)
  desk.recover()
  await flush()
  assert.deepEqual(sends,ids.slice(0,2))
  assert.deepEqual([...seen.values()],[2,2,1])
  assert.equal(desk.project(ids[2]).status,'error')
})
