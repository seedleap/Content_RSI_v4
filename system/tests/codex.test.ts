// Codex CLI fixtures for the cover and the independent integration author.
import { runIntegration } from '../workshop/integration.ts'
import { productionActor } from '../workshop/produce.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { coverActor, coverArgs, draw } from '../workshop/codex.ts'

const id = '01020304-0102-0304-0506-070809101112'
const other = '01020304-0102-0304-0506-070809101113'
const started = { type:'thread.started', thread_id:id }
const finished = { type:'turn.completed' }
const message = (text:string) => ({ type:'item.completed', item:{type:'agent_message',text} })
const posix = { skip:process.platform === 'win32' && 'The fake CLI requires a POSIX shebang' }
const shots = ['/studio/refs/ref-01.png', '/studio/refs/ref-02.png']

test('封面会话在断网沙箱里绘制，只在首轮附带实机截图，重画续接原会话', () => {
  assert.deepEqual(coverActor, { model:'gpt-6.3-astra', effort:'max' })
  const first = coverArgs(coverActor, undefined, shots), redraw = coverArgs(coverActor, id)
  for (const args of [first, redraw]) {
    assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write')
    assert.equal(args[args.indexOf('-m') + 1], coverActor.model)
    assert.equal(args[args.indexOf('--disable') + 1], 'memories')
    for (const flag of ['sandbox_workspace_write.network_access=false', 'mcp_servers.loopit.enabled=false',
      'project_doc_max_bytes=0', 'model_reasoning_effort="max"']) assert.ok(args.includes(flag), flag)
    assert.match(args.find(a => a.startsWith('developer_instructions='))!, /绘制封面/)
    assert.ok(!args.some(a => a.startsWith('mcp_servers.content_rsi_')))
    assert.equal(args.at(-1), '-')
  }
  assert.deepEqual(first.filter(a => a.startsWith('--image=')), shots.map(file => '--image=' + file))
  assert.ok(first.indexOf('--image=' + shots[1]) < first.indexOf('--json'))
  assert.ok(!first.includes('resume'))
  assert.deepEqual(redraw.slice(-3), ['resume', id, '-'])
  assert.ok(!redraw.some(a => a.startsWith('--image=')))
})

// Node runs this file in an isolated test process. Give it only a temporary
// PATH with two entries: the test stub and this exact Node executable.
function fixture(t:TestContext, integration=false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Content_RSI_v4-fake-codex-')))
  const bin = join(root, 'bin')
  const cwd = join(root, '空 工作区')
  const home = join(root, 'home')
  for (const path of [bin, cwd, home]) mkdirSync(path)
  const original = process.env
  process.env = { PATH:bin, HOME:home, CODEX_HOME:home, TMPDIR:root, OPENAI_API_KEY:'sk-fixture-openai-0000000000',
    CONTENT_RSI_V4_PROD_HOME:'/fixture/prod-account' }
  t.after(() => {
    process.env = original
    rmSync(root, { recursive:true, force:true })
  })
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs')
const mock = JSON.parse(fs.readFileSync('mock.json','utf8'))
fs.writeFileSync('call.json', JSON.stringify({
  args:process.argv.slice(2), cwd:process.cwd(), prompt:fs.readFileSync(0,'utf8'), env:process.env
}))
for (const line of mock.lines) console.log(typeof line === 'string' ? line : JSON.stringify(line))
if (mock.stderr) console.error(mock.stderr)
process.exitCode = mock.code
`, { mode:0o700 })

  const ids:string[] = [], logs:string[] = []
  const prompt = '第一行\n「空格」 $TEST & --help\n'
  function run(lines:unknown[], thread?:string, code=0, stderr='') {
    writeFileSync(join(cwd, 'mock.json'), JSON.stringify({lines,code,stderr}))
    if(integration)return runIntegration({cwd,actor:productionActor.integrationActor,phase:'integrate',codex:true,thread,prompt,
      signal:new AbortController().signal, log:s => logs.push(s), onThread:value => ids.push(value)},prompt,10000)
    return draw({ cwd, actor:{ model:'fixture-only', effort:'high' }, prompt, thread, images:thread ? undefined : shots,
      signal:new AbortController().signal, log:s => logs.push(s), onThread:value => ids.push(value) })
  }
  function call():string[] {
    const recorded = JSON.parse(readFileSync(join(cwd, 'call.json'),'utf8'))
    assert.equal(recorded.cwd, cwd)
    assert.equal(recorded.prompt, prompt)
    assert.equal(recorded.env.CODEX_HOME, home)
    // Neither keys nor release accounts reach the studio.
    assert.ok(!('OPENAI_API_KEY' in recorded.env) && !Object.keys(recorded.env).some(key => key.startsWith('CONTENT_RSI')))
    assert.ok(!recorded.args.includes(cwd))
    if(!integration)assert.equal(recorded.args[recorded.args.indexOf('-C') + 1], '.')
    return recorded.args
  }
  return { run, call, ids, logs }
}

test('a new drawing delivers stdin and shots, captures the thread and the last agent message', posix, async t => {
  const stub = fixture(t)
  const reply = await stub.run(['local banner', started, message('准备中'),
    {type:'item.completed',item:{type:'command_execution',text:'ignored'}}, message('已完成'), finished])
  assert.deepEqual(reply, { id, result:'已完成' })
  assert.deepEqual(stub.ids, [id])
  assert.deepEqual(stub.logs, ['准备中','已完成'])
  assert.deepEqual(stub.call(), coverArgs({ model:'fixture-only', effort:'high' }, undefined, shots))
})

test('a redraw resumes the exact thread, and a wrong or changing one is rejected before binding', posix, async t => {
  const stub = fixture(t)
  const wrong = {...started,thread_id:other}
  await stub.run([started, message('重画'), finished], id)
  assert.deepEqual(stub.call().slice(-3), ['resume',id,'-'])
  assert.deepEqual(stub.ids, [id])
  await assert.rejects(stub.run([wrong, finished], id), /会话校验失败/)
  assert.deepEqual(stub.ids, [id])
  await assert.rejects(stub.run([started, wrong, finished]), /会话校验失败/)
  assert.deepEqual(stub.ids, [id, id])
})

test('missing thread or missing completion rejects even with a zero exit', posix, async t => {
  const stub = fixture(t)
  await assert.rejects(stub.run([message('不完整'), finished]), /未收到完整/)
  await assert.rejects(stub.run([started, message('不完整'), '{"type":']), /未收到完整/)
})

test('reported turn failure and nonzero process exit both reject with redacted details', posix, async t => {
  const stub = fixture(t)
  await assert.rejects(stub.run([started, {type:'turn.failed', error:{message:'失败 token=mockvalue'}}]),
    /失败 token \[已隐藏\]/)
  await assert.rejects(stub.run([started, finished], undefined, 7, 'error: failed token=mockvalue'),
    /codex 退出 7 .*\[已隐藏\]/)
  assert.deepEqual(stub.logs, ['error: failed token [已隐藏]'])
})

test('独立接入使用持久写入沙箱和精简上下文，续接只指定本作编号',posix,async t=>{
  const stub=fixture(t,true)
  const usage={input_tokens:9,output_tokens:3}
  for(const thread of [undefined,id]){
    const reply=await stub.run([started,message('进行中'),message('交付'),{...finished,usage}],thread)
    assert.deepEqual(reply,{id,result:'交付',tokens:usage})
    const args=stub.call()
    for(const flag of ['exec','--json','--ignore-user-config','project_doc_max_bytes=0','skills.include_instructions=false',
      'mcp_servers={}','approval_policy="never"','sandbox_workspace_write.network_access=true','--skip-git-repo-check'])
      assert.ok(args.includes(flag),flag)
    for(const flag of ['--ephemeral','--last','--dangerously-bypass-approvals-and-sandbox'])assert.ok(!args.includes(flag))
    assert.deepEqual(['--model','--effort','--sandbox','--web-search'].map(key=>args[args.indexOf(key)+1]),
      ['gpt-6.3-astra','xhigh','workspace-write','disabled'])
    assert.equal(args.includes('--no-subagents'),!thread)
    if(thread)assert.deepEqual(args.slice(-3),['resume',thread,'-'])
    else assert.ok(!args.includes('resume'))
  }
  assert.deepEqual(stub.ids,[id,id])
  assert.deepEqual(stub.logs,['交付','交付'])
})

test('接入拒绝错绑、流中断、空交付和失败回合',posix,async t=>{
  const stub=fixture(t,true)
  await assert.rejects(stub.run([{...started,thread_id:other},message('错绑'),finished],id),/会话与原记录不一致/)
  assert.deepEqual(stub.ids,[])
  await assert.rejects(stub.run([started,message('未完')]),/完整交付/)
  assert.deepEqual(stub.ids,[id])
  await assert.rejects(stub.run([started,message('  '),finished],id),/完整交付/)
  await assert.rejects(stub.run([started,message('未完'),{type:'turn.failed',error:{message:'失败 token=mockvalue'}}],id),
    /失败 token \[已隐藏\]/)
  await assert.rejects(stub.run([started,message('未完'),finished],id,7),/退出 7/)
})
