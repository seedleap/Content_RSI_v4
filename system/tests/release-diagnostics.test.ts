import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CommandFailure, diagnosticOf, uncertainUpload, validationDiagnostic, type Diagnostic } from '../release/diagnostics.ts'
import { commands } from '../release/loopit.ts'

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
  for(const name of win?['publish','test-private-command','deploy-colyseus','release-status','release']:['tool'])
    writeFileSync(join(root,name),script,{mode:0o700})
  return (name:string,signal?:AbortSignal,flag='test-private-argument')=>commands(root,root,signal).call(root,name,flag)
}

function safe(error:unknown){
  assert.ok(error instanceof CommandFailure)
  assert.equal(error.cause,undefined)
  assert.doesNotMatch(String(error)+JSON.stringify(error),/test-private|example\.invalid|--workspace/)
  const d=diagnosticOf(error)
  assert.ok(d && d.elapsedMs!==undefined && Number.isInteger(d.elapsedMs) && d.elapsedMs>=0)
  return d
}

test('仅记录白名单错误码、退出状态和用时，命令与未知报错不回显',async t=>{
  const call=fake(t)
  await assert.rejects(call('publish'),e=>{
    const d=safe(e)
    assert.equal(d.httpStatus,409)
    assert.equal(d.code,'project_busy')
    assert.equal(d.exitCode,7)
    assert.match(String(e),/loopit publish.*project_busy.*HTTP 409.*退出码 7/)
    return true
  })
  await assert.rejects(call('test-private-command'),e=>{
    const d=safe(e)
    assert.deepEqual(d,{tool:'loopit',command:'unknown',reason:'command',elapsedMs:d.elapsedMs,exitCode:7})
    return true
  })
  await assert.rejects(call('deploy-colyseus'),e=>{
    const d=safe(e)
    return d.code==='artifact_changed' && d.exitCode===0
  })
  await assert.rejects(call('publish',undefined,'malformed'),e=>safe(e).reason==='invalidResponse')
  assert.equal(diagnosticOf(new Error('test-private-output')),undefined)
})

test('区分网络异常、升级、进程信号、外部中断和工坊超时',async t=>{
  const call=fake(t)
  await assert.rejects(call('release-status'),e=>safe(e).reason==='network' && safe(e).code==='ECONNRESET')
  await assert.rejects(call('release'),e=>safe(e).reason==='upgrade' && /需要升级本机 Loopit CLI/.test(String(e)))
  const killed=process.platform==='win32'
    ?Promise.reject(new CommandFailure('loopit','pull',1,{signal:'SIGTERM'})):call('pull')
  await assert.rejects(killed,e=>safe(e).reason==='signalled' && safe(e).signal==='SIGTERM')
  const stopped=AbortSignal.abort(new Error('test-private-stop'))
  await assert.rejects(call('publish',stopped),e=>safe(e).reason==='interrupted')
  t.mock.method(AbortSignal,'timeout',()=>AbortSignal.abort(new Error('test-private-runtime')))
  await assert.rejects(call('publish'),e=>safe(e).reason==='timeout')
})

test('识别工具错误时保留标准代码，不把工具内部的超时当成工坊超时',()=>{
  for(const code of ['source_changed','artifact_changed','delivery_failed','OPERATION_UNKNOWN','build_failed','TOOL_CALL_DEADLINE']){
    const d=safe(new CommandFailure('loopit','publish',100,{stderr:'test-private-failure ('+code+')'}))
    assert.equal(d.reason,'command')
    assert.equal(d.code,code)
  }
  const anonymous=safe(new CommandFailure('pnpm','install',32,{stderr:'test-private-output',signal:'test-private-invalid'}))
  assert.equal(anonymous.signal,undefined)
})

test('上传后的本地校验故障只保留已知分类，一律拒绝续送审',()=>{
  for(const [message,code] of [
    ['缺少 Loopit Runtime','runtime_missing'],
    ['本地项目绑定 缺失、为空、超限或不是普通文件','invalid_binding'],
    ['上传尚未提交','upload_uncommitted'],
    ['上传任务不符','upload_task_mismatch'],
    ['交付任务与提交不符','delivery_task_mismatch'],
    ['部署后交付记录或基线不符','deployment_delivery_mismatch'],
    ['回执未对应本次提交','receipt_task_mismatch'],
    ['发布构建号不符','receipt_build_mismatch'],
    ['存档与验收记录不符，停止操作：/test-private-game','source_digest_mismatch'],
    ['test-private-message ECONNRESET HTTP 500','validation_failed'],
  ]){
    const diagnostic=validationDiagnostic('publish',new Error(message))
    assert.deepEqual(diagnostic,{tool:'loopit',command:'publish',reason:'validation',code})
    assert.equal(uncertainUpload(diagnostic),false)
  }
  assert.deepEqual(validationDiagnostic('test-private-step','test-private-arg'),
    {tool:'loopit',command:'unknown',reason:'validation',code:'validation_failed'})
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
  assert.equal(may({}),false)
})
