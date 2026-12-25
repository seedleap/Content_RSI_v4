import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,existsSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {cli,request} from '../cli.mjs'
import {start} from '../server.mjs'
import {claudeModels} from '../claude.mjs'

test('chat 使用正式 HTTP 路由和隔离模拟模型，版本校验、续接、丢回执和并发保护',async t=>{
  const tmp=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const root=join(tmp,'games'),dir=join(tmp,'private'),calls=[]
  const model=claudeModels[0],effort=model.levels[0]
  const app=await start({root,data:join(tmp,'data'),models:claudeModels,status:{claude:true},capture:async()=>null,
    run:async job=>{calls.push(job);return '模拟答复'}})
  t.after(async()=>{await app.close();rmSync(tmp,{recursive:true,force:true})})
  const id='0001'
  mkdirSync(join(root,id))
  writeFileSync(join(root,id,'index.html'),'mock')
  const p={id,model:model.id,effort,provider:model.provider,version:1,ready:true,status:'ready',messages:[],
    session:{sessionId:'mock',slotId:1,established:true}}
  app.desk.records.set(id,p)
  const input={token:randomUUID(),model:model.id,effort,expectedVersion:1,text:'模拟\n\n多行'}
  const api=(path,body)=>request(path,body,app.origin)
  const run=(data,mode='--dry-run',client=api)=>cli(['chat',id,mode],{dir,stdin:[Buffer.from(JSON.stringify(data))],api:client})
  const dry=await run(input)
  assert.equal(dry.posted,false)
  assert.equal(existsSync(dir),false)
  for(const bad of [{expectedVersion:2},{text:'control hub'},{model:'bad'},{effort:'bad'},{text:''},{token:'bad'},{videos:[]}])
    await assert.rejects(run({...input,...bad}))
  p.status='working'
  await assert.rejects(run(input))
  p.status='ready'
  await assert.rejects(api(id+'/chat',{...input,expectedVersion:2}))
  assert.equal(calls.length,0)
  await Promise.allSettled([run(input,'--send'),run(input,'--send')])
  assert.equal(calls.length,1)
  assert.equal(calls[0].session.sessionId,'mock')
  assert.equal(calls[0].prompt,input.text)
  assert.equal(p.version,2)
  assert.equal((await run(input,'--send')).replay,true)
  await assert.rejects(run({...input,token:randomUUID()},'--send'))
  const next={...input,token:randomUUID(),expectedVersion:2}
  await assert.rejects(run(next,'--send',async(path,data)=>{
    const res=await api(path,data)
    if (data) throw Error('lost')
    return res
  }),/禁止重发/)
  await assert.rejects(run(next,'--send'),/禁止重发/)
  await assert.rejects(run({...next,token:randomUUID()},'--send'))
  assert.equal(calls.length,2)
})
