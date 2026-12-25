// Isolated Loopit room and browser. The Creator handshake is tools/list only.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { make } from '../../method/loopit-create/base.ts'
import { creator, toolkit, withRoomDependencies } from '../../method/loopit-create/mcp.ts'
import { writeProbe } from './probe.ts'
import { cleanEnv } from '../workshop/runtime.ts'

const dir=mkdtempSync(join(tmpdir(),'direct-test-'))
try {
  const tools=await creator((_call,list)=>list())
  for(const name of ['link_project','deploy_dock','deploy_colyseus','publish_game','release_games','get_release_status'])
    assert.ok(tools.includes(name),name)
  console.log('Creator MCP tools/list OK')
  make(dir,'触控和回座测试')
  writeProbe(dir)
  writeFileSync(join(dir,'qa/game.mjs'),`export default {
    async together({ a, b }, kit) {
      const total = page => page.locator('[data-probe-tap]').getAttribute('data-probe-total').then(Number)
      for(const [player,peer] of [[a,b],[b,a]]){
        const before = await total(peer)
        await kit.tap(player,'[data-probe-tap]')
        await kit.until(async () => await total(peer)===before+1, '对方没有看到操作')
      }
    }
  }`)
  const options={cwd:dir,env:{...cleanEnv(),CI:'true'}}
  // Use the real local pre-check on a clean workspace, without opening a delivery.
  await withRoomDependencies(async (_name,{workspace})=>{
    const check=join(toolkit(),'../../../skills/loopit-game-colyseus/scripts/check-room.mjs')
    const output=execFileSync(process.execPath,[check,'--workspace',workspace],{...options,encoding:'utf8'})
    assert.match(output,/TWO-PLAYER CHECK PASSED/)
    console.log(output.trim())
    return {}
  })('deploy_colyseus',{workspace:dir})
  execFileSync('pnpm',['install','--prefer-offline','--frozen-lockfile'],options)
  execFileSync('pnpm',['build'],{...options,stdio:'inherit'})
  const report=execFileSync('pnpm',['-s','qa','core','room','perf'],{...options,encoding:'utf8'})
  console.log(report)
  assert.match(report,/core 通过/)
  assert.match(report,/room 通过/)
  assert.match(report,/"group":\{"players":\[8,8\],"visibleNames":8/)
} finally { rmSync(dir,{recursive:true,force:true}) }
