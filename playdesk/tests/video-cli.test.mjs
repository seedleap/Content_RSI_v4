import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { start } from '../server.mjs'
import { claudeModels } from '../claude.mjs'
import { cli, request } from '../cli.mjs'
import { tagFile } from '../tags.mjs'
import { videoCli } from '../video-cli.mjs'

const bytes = Buffer.from(Array.from({length: 131073}, (_,i) => i % 256))
const chunks = [bytes.subarray(0,3), bytes.subarray(3,90003), bytes.subarray(90003)]
const sha256 = createHash('sha256').update(bytes).digest('hex')
const filename = '模拟 参考.MP4'
const dry = ['batch','--dry-run','--expect','4']
const submit = ['batch','--expect','4']
const upload = ['upload','--filename',filename,'--bytes',String(bytes.length),'--sha256',sha256]
function input(clip) {
  return {
    token:randomUUID(), clip, filename, tags:['同题视频'],
    rows:[0,1,2,3].map(i => ({
      model:i<2 ? claudeModels[0].id : 'mock-codex', effort:'high',
      text:i%2 ? '短指令' : '长指令\r\n\n  原样保留\n' + '模拟内容'.repeat(10000),
      tags:[i%2 ? '短' : '长'],
    })),
  }
}
async function fixture(t, legacy = false) {
  const base = mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const dir = join(base,'private'), data = join(base,'data'), root = join(base,'games')
  const jobs = []
  const app = await start({
    root, data, tagsPath:legacy ? undefined : tagFile(dir),
    models:[...claudeModels, {id:'mock-codex',provider:'codex',levels:['high']}],
    status:{claude:true,codex:true},
    run:async job => { jobs.push(job); return '模拟完成' },
    capture:async () => null,
    openFolder:async () => assert.fail('不应打开桌面'),
  })
  t.after(async () => { await app.close(); rmSync(base,{recursive:true,force:true}) })
  assert.notEqual(app.origin,'http://127.0.0.1:4317')
  const call = (args, stdin = []) => videoCli(args,{origin:app.origin,dir,stdin})
  const batch = (payload, args = submit) => {
    const buf = Buffer.from('\uFEFF' + JSON.stringify(payload))
    const cut = buf.indexOf('长指令') + 1
    return call(args,[buf.subarray(0,cut),buf.subarray(cut)])
  }
  return { app, dir, data, root, jobs, call, batch }
}

test('一次二进制上传，四行共用 clip，文件可独立修改，提示原文与标签隔离', async t => {
  const { app, dir, data, root, jobs, call, batch } = await fixture(t)
  const result = await call(upload,chunks)
  assert.deepEqual(result,{ clip:result.clip,filename,bytes:bytes.length,sha256 })
  assert.match(result.clip,/^[a-f0-9-]{36}\.mp4$/)
  const file = join(data,'clips',result.clip)
  assert.deepEqual(readFileSync(file),bytes)
  const payload = input(result.clip)
  const preview = await batch(payload,dry)
  assert.equal(preview.dryRun,true)
  assert.equal(preview.count,4)
  assert.equal(preview.asset,'reference.mp4')
  assert.deepEqual(preview.rows.map(r => r.model),payload.rows.map(r => r.model))
  assert.equal(JSON.stringify(preview).includes('长指令'),false)
  assert.equal(jobs.length,0)
  assert.deepEqual(readdirSync(root),[])
  assert.equal(app.desk.db.prepare('SELECT COUNT(*) AS n FROM labels.cli_batches').get().n,0)
  const saved = await batch(payload)
  assert.equal(saved.dryRun,false)
  assert.deepEqual(saved.ids,['0001','0002','0003','0004'])
  assert.deepEqual(jobs.map(j => j.prompt),payload.rows.map(r => r.text))
  assert.ok(jobs.every(j => j.firstTurn && !j.session && !j.tags && !j.filename && !j.clip))
  const paths = jobs.map(j => join(j.cwd,'reference.mp4'))
  assert.equal(new Set([...paths,file].map(path => statSync(path).ino)).size,5)
  for (const path of paths) assert.deepEqual(readFileSync(path),bytes)
  writeFileSync(paths[0],'changed')
  for (const path of [...paths.slice(1),file]) assert.deepEqual(readFileSync(path),bytes)
  assert.deepEqual(readdirSync(join(data,'clips')),[result.clip])
  const api = (path, body) => request(path,body,app.origin)
  const list = await cli(['list','--batch',payload.token,'--tag','同题视频','--tag','长'],{ api,dir })
  assert.deepEqual(list.projects.map(p=>p.id).sort(),['0001','0003'])
  assert.equal((await call(['list','--batch',payload.token,'--tag','短'])).count,2)
  assert.equal((await call(['status','0004'])).projects[0].batch,payload.token)
  await cli(['tags','add','0001','后改'],{ api,dir })
  assert.equal((await batch(payload,dry)).replay,true)
  assert.deepEqual((await batch(payload)).ids,saved.ids)
  assert.equal((await call(['list','--tag','后改'])).count,1)
  await assert.rejects(batch({...payload,clip:randomUUID()+'.mp4'},dry),/UUID/)
  await assert.rejects(batch({...payload,tags:['不同']}),/UUID/)
  const {clip,filename:unused,...plain} = payload
  await assert.rejects(cli(submit,{api,dir,stdin:[JSON.stringify(plain)]}),/UUID/)
  assert.equal(jobs.length,4)
})

test('缺 UUID 或条数、跨行视频、模型、档位和 Claude 校验失败均不派发', async t => {
  const { app, call, batch, root, jobs } = await fixture(t)
  const payload = input(randomUUID()+'.mp4')
  const invalid = (patch) => ({ ...payload, rows:payload.rows.map((row,i) => i===3 ? {...row,...patch} : row) })
  for (const args of [['batch'],['batch','--dry-run'],['batch','--expect','0'],['batch','--expect','3']])
    await assert.rejects(batch(payload,args),/expect/)
  await assert.rejects(batch({...payload,token:undefined}),/UUID/)
  await assert.rejects(batch({...payload,token:'-'.repeat(36)}),/UUID/)
  await assert.rejects(batch({...payload,clip:undefined}),/clip/)
  await assert.rejects(batch({...payload,clip:'../video.mp4'}),/clip/)
  await assert.rejects(batch({...payload,filename:'different.mov'}),/扩展名/)
  await assert.rejects(batch(invalid({clip:randomUUID()+'.mp4'})),/同一个/)
  await assert.rejects(batch(invalid({filename:'other.mp4'})),/同一个/)
  await assert.rejects(batch(invalid({model:'invalid'})),/model/)
  await assert.rejects(batch(invalid({effort:'invalid'})),/effort/)
  await assert.rejects(batch(invalid({source:'0001'})),/字段/)
  await assert.rejects(batch(invalid({tags:['bad\ntag']})),/单行/)
  await assert.rejects(batch(invalid({text:' '})),/text/)
  await assert.rejects(batch(invalid({text:'a'.repeat(50001)})),/text/)
  await assert.rejects(batch(invalid({model:claudeModels[0].id,text:'control hub'})),/移除/)
  await assert.rejects(call(submit,[Buffer.from([0xff,0xfe])]))
  assert.equal(app.desk.db.prepare('SELECT COUNT(*) AS n FROM labels.cli_batches').get().n,0)
  assert.equal((await batch(payload,dry)).dryRun,true)
  await assert.rejects(batch(payload),/视频找不到/)
  assert.equal(jobs.length,0)
  assert.deepEqual(readdirSync(root),[])
})

test('拒绝错误扩展、路径、空输入、长度截断和错误摘要', async t => {
  const { data, call, jobs } = await fixture(t)
  for (const file of ['clip.txt','../clip.mp4','a\rb.mp4','C:\\video.mp4'])
    await assert.rejects(call(['upload',file],chunks))
  await assert.rejects(call(['upload',filename],[]),/为空/)
  await assert.rejects(call(['upload',filename],['not-binary']),/二进制/)
  await assert.rejects(call(['upload',filename,'--bytes','4'],chunks),/bytes/)
  await assert.rejects(call(['upload',filename,'--bytes','200000'],chunks),/bytes/)
  await assert.rejects(call(['upload',filename,'--sha256','0'.repeat(64)],chunks),/sha256/)
  assert.ok(readdirSync(join(data,'clips')).every(s => s.endsWith('.upload')))
  assert.equal(jobs.length,0)
})

test('旧标签映射兼容，按行复用，模拟回执丢失后用原 UUID 恢复', async t => {
  const { app, dir, call, jobs, batch } = await fixture(t,true)
  const { clip } = await call(['upload',filename],chunks)
  const data = input(clip)
  const payload = { token:data.token, tags:data.tags, rows:data.rows.map(row=>({...row,clip,filename})) }
  let loseReply = true
  const original = globalThis.fetch
  t.mock.method(globalThis,'fetch',async (url,options) => {
    assert.ok(url.startsWith(app.origin+'/api/'))
    const response = await original(url,options)
    if (url.endsWith('/state')) {
      const state = await response.json()
      delete state.tagAPI
      for (const p of state.projects) {
        delete p.tags
        delete p.batch
      }
      return Response.json(state)
    }
    if (url.endsWith('/batch') && loseReply) {
      loseReply = false
      await response.json()
      throw Error('模拟断线')
    }
    return response
  })
  assert.equal((await batch(payload,dry)).count,4)
  assert.equal(existsSync(dir),false)
  await assert.rejects(batch(payload),/原 UUID/)
  assert.equal(jobs.length,4)
  const result = await batch(payload)
  assert.equal(result.ids.length,4)
  assert.equal((await call(['list','--batch',payload.token,'--tag','短'])).count,2)
  assert.equal((await batch(data)).replay,true)
  await assert.rejects(batch({...data,rows:data.rows.map(r=>({...r,text:'不同'}))}),/UUID/)
  assert.equal(jobs.length,4)
})

test('并发同批提交一次派发，文字批次的 UUID 不可被视频批次复用', async t => {
  const { app, dir, batch, call, jobs } = await fixture(t)
  const { clip } = await call(upload,chunks)
  const data = input(clip)
  const [a,b] = await Promise.all([batch(data),batch(data)])
  assert.deepEqual(a.ids,b.ids)
  assert.equal(jobs.length,4)
  const plain = { token:randomUUID(), rows:[...data.rows,...data.rows], tags:['八行'] }
  const api = (path,body) => request(path,body,app.origin)
  const textBatch = await cli(['batch','--expect','8'],{dir,api,stdin:[JSON.stringify(plain)]})
  assert.equal(textBatch.ids.length,8)
  await assert.rejects(batch({...data,token:plain.token},dry),/UUID/)
  await assert.rejects(batch({...data,token:plain.token}),/UUID/)
  assert.equal((await call(['list','--batch',plain.token,'--tag','八行'])).count,8)
  assert.equal(jobs.length,12)
})

test('独立 Node 进程经真实 stdin 管道传入原始二进制和 UTF-8 JSON', async t => {
  const { app, dir, data, jobs } = await fixture(t)
  const script = `
    import { videoCli } from './video-cli.mjs'
    const [origin, dir, ...args] = process.argv.slice(1)
    if (!origin || !dir || origin.endsWith(':4317')) throw Error('必须使用隔离服务')
    console.log(JSON.stringify(await videoCli(args,{origin,dir})))
  `
  function pipe(args, body) {
    return new Promise((resolve,reject) => {
      const child = execFile(process.execPath, [
        '--disable-warning=ExperimentalWarning','--input-type=module','-e',script,app.origin,dir,...args,
      ], {timeout:10000}, (error,stdout,stderr) => {
        if (error || stderr) return reject(error || Error(stderr))
        try { resolve(JSON.parse(stdout)) } catch (e) { reject(e) }
      })
      child.stdin.on('error',reject)
      child.stdin.end(body)
    })
  }
  const result = await pipe(upload,bytes)
  assert.equal(result.sha256,sha256)
  assert.deepEqual(readFileSync(join(data,'clips',result.clip)),bytes)
  const payload = input(result.clip)
  const json = Buffer.from(JSON.stringify(payload))
  assert.equal((await pipe(dry,json)).dryRun,true)
  assert.equal(jobs.length,0)
  assert.equal((await pipe(submit,json)).ids.length,4)
  assert.deepEqual(jobs.map(j=>j.prompt),payload.rows.map(r=>r.text))
})
