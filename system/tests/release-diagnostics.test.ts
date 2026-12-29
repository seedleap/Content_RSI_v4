import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CommandFailure, diagnosticOf, disrupted, keyRefused, repeatableUpload, shortReason, signedOut, uncertainUpload, validationDiagnostic, type Diagnostic } from '../release/diagnostics.ts'
import { commands, installEnv } from '../release/loopit.ts'

function fake(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'release-test-private-'))
  const oldPath=process.env.PATH, oldBin=process.env.CONTENT_RSI_V4_LOOPIT_BIN
  process.env.PATH=root
  const win=process.platform==='win32'
  process.env.CONTENT_RSI_V4_LOOPIT_BIN=win?process.execPath:join(root,'tool')
  t.after(()=>{
    if(oldPath===undefined)delete process.env.PATH
    else process.env.PATH=oldPath
    if(oldBin===undefined)delete process.env.CONTENT_RSI_V4_LOOPIT_BIN
    else process.env.CONTENT_RSI_V4_LOOPIT_BIN=oldBin
    rmSync(root,{recursive:true,force:true})
  })
  const script=`#!${process.execPath}
const mode=process.platform==='win32'?require('path').basename(process.argv[1]):process.argv[2]
if(process.argv.includes('malformed'))console.log('test-private-output')
else if(mode==='pull')process.kill(process.pid,'SIGTERM')
else if(mode==='deploy-colyseus'){
  console.log(JSON.stringify({isError:true,error:{code:'ARTIFACT_CHANGED',message:'test-private-output'}}))
}else{
  console.error('test-private-output',process.argv.join(' '))
  if(mode==='publish')console.error('loopit: HTTP 409 (PROJECT_BUSY)')
  if(mode==='release')console.error('Loopit Creator must be upgraded')
  if(mode==='release-status')console.log('ECONNRESET https://example.invalid/path')
  process.exitCode=7
}
`
  // Windows 不执行带 shebang 的无扩展名文件。用 Node 直接读取同一段测试脚本。
  for(const name of win?['publish','link','deploy-colyseus','release-status','release']:['tool'])
    writeFileSync(join(root,name),script,{mode:0o700})
  return (name:string,signal?:AbortSignal,flag='test-private-argument')=>commands(root,root,signal).call(root,name,flag)
}

function safe(error:unknown){
  assert.ok(error instanceof CommandFailure)
  assert.equal(error.cause,undefined)
  assert.doesNotMatch(String(error)+JSON.stringify(error),/test-private|example\.invalid/)
  const d=diagnosticOf(error)
  assert.ok(d && d.elapsedMs!==undefined && Number.isInteger(d.elapsedMs) && d.elapsedMs>=0)
  return d
}

test('回执只留脱敏后的一行原因、退出状态和用时，不回显命令参数与原输出',async t=>{
  const call=fake(t)
  await assert.rejects(call('publish'),e=>{
    const d=safe(e)
    assert.deepEqual(d,{tool:'loopit',command:'publish',reason:'command',elapsedMs:d.elapsedMs,exitCode:7,
      detail:'loopit: HTTP 409 (PROJECT_BUSY)',httpStatus:409,rejected:true})
    assert.match(String(e),/loopit publish 执行失败（loopit: HTTP 409 \(PROJECT_BUSY\)，HTTP 409，退出码 7，\d+ ms）/)
    return true
  })
  await assert.rejects(call('link'),e=>{
    const d=safe(e)
    assert.equal(d.exitCode,7)
    assert.equal(d.rejected,undefined)
    return true
  })
  await assert.rejects(call('deploy-colyseus'),e=>{
    const d=safe(e)
    return d.detail==='ARTIFACT_CHANGED …' && d.rejected===true && d.exitCode===0
  })
  await assert.rejects(call('publish',undefined,'malformed'),e=>safe(e).reason==='invalidResponse')
  assert.equal(diagnosticOf(new Error('test-private-output')),undefined)
})

test('原因按形状脱敏，保留能看懂的报错',()=>{
  const id='1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed'
  for(const [text,reason] of [
    ['account alice@example.com cannot publish project '+id,'account … cannot publish project …'],
    ['Logged in as alice, token: lpk_live_abcdef','Logged in as …, token [已隐藏]'],
    ['user bob: quota exceeded','user … quota exceeded'],
    ["Cannot find module '/Users/alice/game/foo'",'Cannot find module …'],
    ['open /Users/alice/My Games/save.json failed','open … failed'],
    ['at C:\\Users\\bob\\x.ts','at …'],
    ['GET https://example.com/v1?key=1 answered 9f86d081884c7d659a2f','GET … answered …'],
    ['task 123456789 failed\n  retry later','task … failed retry later'],
    ['Dock backend type-check failed: TS2307','Dock backend type-check failed: TS2307'],
    ['部署后交付记录或基线不符','部署后交付记录或基线不符'],
  ])assert.equal(shortReason(text),reason)
  for(const text of ['','{}',id,'/private/internal'])assert.equal(shortReason(text),undefined)
  assert.equal(shortReason('fail '.repeat(100))!.length,160)
})

test('构建失败取第一行报错，JSON 回执取其中的错误',()=>{
  const build=safe(new CommandFailure('pnpm','run',9,{code:2,stderr:' ELIFECYCLE  Command failed with exit code 2.',
    stdout:'> build\n\nsrc/Game.tsx(12,3): error TS2304: Cannot find name "foo".\nmore'}))
  assert.equal(build.detail,'src/Game.tsx(12,3): error TS2304: Cannot find name ….')
  const json=(body:object)=>safe(new CommandFailure('loopit','publish',9,{code:0,stdout:JSON.stringify(body)})).detail
  assert.equal(json({isError:true,error:{code:'QUOTA',message:'Daily limit reached',fix:'test-private-fix'}}),'QUOTA Daily limit reached')
  assert.equal(json({error:'Upload refused'}),'Upload refused')
  assert.equal(json({status:'failed',workspace:'test-private'}),undefined)
})

test('区分网络异常、升级、进程信号、外部中断和工坊超时',async t=>{
  const call=fake(t)
  await assert.rejects(call('release-status'),e=>safe(e).reason==='network' && safe(e).detail==='ECONNRESET …')
  await assert.rejects(call('release'),e=>safe(e).reason==='upgrade' && /需要升级本机 Loopit CLI/.test(String(e)))
  const killed=process.platform==='win32'
    ?Promise.reject(new CommandFailure('loopit','pull',1,{signal:'SIGTERM'})):call('pull')
  await assert.rejects(killed,e=>safe(e).reason==='signalled' && safe(e).signal==='SIGTERM')
  const stopped=AbortSignal.abort(new Error('test-private-stop'))
  await assert.rejects(call('publish',stopped),e=>safe(e).reason==='interrupted')
  t.mock.method(AbortSignal,'timeout',()=>AbortSignal.abort(new Error('test-private-runtime')))
  await assert.rejects(call('publish'),e=>safe(e).reason==='timeout')
})

test('工具内部的超时不当成工坊超时，无效信号名不记录',()=>{
  const d=safe(new CommandFailure('loopit','publish',100,{code:1,stderr:'test-private-failure (TOOL_CALL_DEADLINE)'}))
  assert.equal(d.reason,'command')
  assert.equal(uncertainUpload(d),true)
  assert.equal(safe(new CommandFailure('pnpm','install',32,{stderr:'test-private-output',signal:'test-private-invalid'})).signal,undefined)
})

test('上传后的本地校验故障记下原因，一律拒绝续送审',()=>{
  for(const [message,detail] of [
    ['缺少 Loopit Runtime','缺少 Loopit Runtime'],
    ['存档与验收记录不符，停止操作：/test-private-game','存档与验收记录不符，停止操作：…'],
    ['test-private-message ECONNRESET HTTP 500','… ECONNRESET HTTP 500'],
  ]){
    const diagnostic=validationDiagnostic('publish',new Error(message))
    assert.deepEqual(diagnostic,{tool:'loopit',command:'publish',reason:'validation',detail})
    assert.equal(uncertainUpload(diagnostic),false)
  }
})

test('只对结果未明的上传进入提交核对，明确拒绝优先于含混错误',()=>{
  const classify=(stderr:string,code=1)=>uncertainUpload(safe(new CommandFailure('loopit','publish',4,{code,stderr})))
  for(const text of ['ECONNRESET','OPERATION_UNKNOWN','TOOL_CALL_DEADLINE','HTTP 503','test-private-unknown']){
    assert.equal(classify(text),true)
    assert.equal(classify(text,0),false)
  }
  for(const text of ['source_changed','artifact_changed','delivery_failed','build_failed','project_busy',
    'base_task_mismatch','HTTP 400','statusCode: 403','HTTP/2 429','UPGRADE_REQUIRED','ENOENT',
    'The delivery was closed without a commit','The project build failed:']){
    assert.equal(classify('ECONNRESET HTTP 503 '+text),false)
  }
  const may=(changes:Partial<Diagnostic>)=>uncertainUpload({tool:'loopit',command:'publish',reason:'command',...changes})
  assert.equal(may({reason:'timeout'}),true)
  assert.equal(may({reason:'interrupted'}),true)
  assert.equal(may({reason:'signalled',signal:'SIGTERM'}),true)
  assert.equal(may({exitCode:23}),true)
  assert.equal(may({exitCode:23,command:'deploy-colyseus'}),false)
  assert.equal(may({tool:'pnpm',reason:'timeout'}),false)
  assert.equal(may({reason:'network',httpStatus:401}),false)
  assert.equal(may({reason:'validation',exitCode:1}),false)
  assert.equal(may({reason:'network',exitCode:1,rejected:true}),false)
  assert.equal(may({}),false)
})

test('失败说明断在 Creator 的哪一步，能否在原交付里再试，以及是不是平台或网络的问题',()=>{
  const read=(command:string,stderr:string,ms=9)=>safe(new CommandFailure('loopit',command,ms,{code:1,stderr}))
  const cut=read('publish','Tool call /tools/request failed: tool_unavailable - fetch failed\nloopit: fetch failed')
  assert.deepEqual([cut.stage,cut.again,cut.reason,cut.detail],['request','upload','network','Tool call /tools/request failed: tool_unavailable - fetch failed'])
  assert.equal(read('publish','Tool call /tools/request failed: tool_unavailable - Upload of public/a.png failed (503). Run the command again.').again,'upload')
  const wait=read('deploy-colyseus','loopit: fetch failed',404312)
  assert.deepEqual([wait.stage,wait.again,wait.reason],[undefined,'wait','stalled'])
  // 看不出断在哪里、发布命令可能已发出，或文件本身有问题时都不能立刻再试。
  for(const [command,text,ms] of [
    ['deploy-colyseus','loopit: fetch failed',9],['publish','loopit: fetch failed',404312],['deploy-dock','loopit: fetch failed',404312],
    ['publish','Tool call /tools/finish failed: tool_unavailable - fetch failed',9],['publish','Tool call /tools/request failed: NETWORK - Loopit could not be reached (ECONNRESET).',9],
    ['publish','Tool call /tools/request failed: tool_unavailable - Upload of public/a.png failed (403).',9],
    ['deploy-colyseus','loopit: fetch failed\nTool call /tools/bootstrap failed: NETWORK - x',404312],
  ] as const)assert.equal(read(command,text,ms).again,undefined,command+text)
  for(const text of ['loopit: fetch failed','loopit: Loopit could not be reached (ECONNRESET). (NETWORK)','loopit: Dock health check failed (HTTP 503)',
    'loopit: This tool call reached its time limit.','loopit: The API Key was refused. It may be revoked or expired.','Loopit Creator must be upgraded'])
    assert.equal(disrupted(read('deploy-dock',text)),true,text)
  for(const text of ['loopit: HTTP 409 (PROJECT_BUSY)','loopit: source_changed','loopit: The game declares an unsupported room','loopit: HTTP 400'])
    assert.equal(disrupted(read('deploy-dock',text)),false,text)
  // 登录失效时请求没有写入，登录后核实过平台可以重传。权限不够和明确拒绝不行。
  for(const [text,ok] of [['loopit: The API Key was refused. It may be revoked or expired.',true],['loopit: HTTP 401',true],['loopit: HTTP 403',false],
    ['loopit: HTTP 401 source_changed',false]] as const)
    assert.deepEqual([disrupted(read('deploy-colyseus',text)),repeatableUpload(read('deploy-colyseus',text))],[ok,ok],text)
  assert.deepEqual(['loopit whoami HTTP 401','HTTP 4010','fetch failed'].map(signedOut),[true,false,false])
  assert.equal(disrupted(safe(new CommandFailure('loopit','publish',9,undefined,'interrupted'))),false)
  assert.equal(disrupted(safe(new CommandFailure('loopit','publish',9,undefined,'timeout'))),true)
  assert.equal(shortReason('open /tools/request/private failed'),'open … failed')
})

test('只识别 Creator 明确拒绝正式号 API Key 的失败',()=>{
  const message='The API Key was refused. It may be revoked or expired; ask for a new Key and run login. (UNAUTHORIZED)'
  const failed=(stderr:string)=>new CommandFailure('loopit','link',9,{code:1,stderr}).diagnostic
  assert.equal(keyRefused(failed('loopit: '+message)),true)
  assert.equal(keyRefused(failed('Tool call /tools/bootstrap failed: UNAUTHORIZED - '+message)),true)
  for(const other of ['HTTP 401','HTTP 403','HTTP 429','fetch failed','UNAUTHORIZED','The project build failed: '+message])
    assert.equal(keyRefused(failed('loopit: '+other)),false,other)
  assert.equal(keyRefused(validationDiagnostic('link',message)),false)
  assert.equal(keyRefused(new CommandFailure('pnpm','run',9,{code:1,stderr:message}).diagnostic),false)
  const release=(code:string)=>keyRefused({tool:'loopit',command:'release',reason:'command',releaseResult:{status:'failed',code,detail:message}})
  assert.equal(release('UNAUTHORIZED'),true)
  assert.equal(release('NOT_PUBLISHABLE'),false)
})

test('Creator 重新构建时用共用的包缓存，别的步骤不带',{skip:process.platform==='win32'},async t=>{
  const root=mkdtempSync(join(tmpdir(),'release-store-')), tool=join(root,'tool')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  writeFileSync(tool,`#!${process.execPath}
console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k])=>k.startsWith('npm_config_')))))`,{mode:0o700})
  const call=commands(root,root,undefined,tool).call
  for(const name of ['deploy-colyseus','publish'])assert.deepEqual(JSON.parse(await call(root,name)),installEnv(),name)
  for(const name of ['deploy-dock','release-status'])assert.deepEqual(JSON.parse(await call(root,name)),{},name)
})
