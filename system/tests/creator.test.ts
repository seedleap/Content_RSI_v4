// 跟进 Creator 新版。用临时目录、替身 gh 和替身工具包，走真实的解压、补丁、预检和换链接，不碰本机已装的 Creator。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { update, versions } from '../release/creator.ts'
import { repo } from '../workshop/files.ts'

// 和官方那段代码同样的写法，仓库里的补丁能原样打上。没有依赖映射时按 failure 报错。
const publisher = (failure:string) => `import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
export async function deployDock(dir, env, request) {
    if ((await readFile(join(dir, 'backend/src/handler.ts'), 'utf8')).includes('wrong')) throw new Error('TS2322 [ERROR]: wrong')
    const dockDir = join(import.meta.dirname, 'dock'), runtimeDir = join(dockDir, 'runtime')
    if (!existsSync(runtimeDir)) {
        throw new Error('no runtime')
    }
    const stage = await mkdtemp(join(tmpdir(), 'loopit-dock-check-'));
    try {
        await mkdir(join(stage, '_shared'), { recursive: true });
        for (const name of await readdir(runtimeDir)) {
            const full = join(runtimeDir, name);
        }
        if (!existsSync(join(stage, 'deno.json'))) throw new Error('${failure}')
    } finally {}
    await request()
}
`
// 官方的 install 把自己这一份复制到 Codex 插件目录。
const cli = (plugin:string, broken:boolean) => `import { cpSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
if (${broken} || process.argv[2] !== 'install') process.exit(1)
rmSync('${plugin}', { recursive: true, force: true })
cpSync(join(import.meta.dirname, '../..'), '${plugin}', { recursive: true })
writeFileSync('${plugin}/linked', String(process.env.LOOPIT_NO_AUTO_LINK))
`

function setup(t:TestContext, {latest='0.2.22',failure='TS2307 [ERROR]: Import not a dependency',broken=false,sum=''} = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'v4-creator-'))), path = process.env.PATH
  t.after(() => { process.env.PATH = path; rmSync(home,{recursive:true,force:true}) })
  const at = {kits:join(home,'kits'),command:join(home,'commands/loopit'),plugin:join(home,'plugin')}
  const kit = (dir:string, version:string) => {
    const files = {'build-info.json':JSON.stringify({version}),'runtime/package.json':JSON.stringify({version,type:'module'}),
      'runtime/dist/localkit/local-publisher.js':publisher(failure),'runtime/dist/localkit/dock/runtime/deno.json':'{"imports":{}}',
      'runtime/bin/loopit.mjs':cli(at.plugin,broken),'runtime/bin/launch-loopit':'#!/bin/sh\n'}
    for (const [name,text] of Object.entries(files)) { mkdirSync(dirname(join(dir,name)),{recursive:true}); writeFileSync(join(dir,name),text) }
  }
  const old = join(at.kits,'loopit-creator-0.2.21'), release = join(home,'release'), bin = join(home,'bin'), zip = 'loopit-creator-'+latest+'.zip'
  kit(old,'0.2.21')
  kit(at.plugin,'0.2.20')
  kit(join(release,'loopit-creator'),latest)
  for (const dir of [dirname(at.command),bin]) mkdirSync(dir,{recursive:true})
  symlinkSync(old,join(at.kits,'current'))
  symlinkSync(join(old,'runtime/bin/launch-loopit'),at.command)
  execFileSync('zip',['-qr',zip,'loopit-creator'],{cwd:release})
  writeFileSync(join(release,'SHA256SUMS'),(sum || createHash('sha256').update(readFileSync(join(release,zip))).digest('hex'))+'  '+zip+'\n')
  writeFileSync(join(bin,'gh'),`#!/bin/sh
echo "$1 $2" >> '${home}/calls'
if [ "$1" = api ]; then echo loopit-toolkit-v${latest}; exit; fi
while [ "$1" != -D ]; do shift; done
cp '${release}/${zip}' '${release}/SHA256SUMS' "$2"
`,{mode:0o755})
  process.env.PATH = bin+':'+path
  return {at,fresh:join(at.kits,'loopit-creator-'+latest),
    downloads:() => readFileSync(join(home,'calls'),'utf8').split('\n').filter(line => line==='release download').length}
}

test('a new Creator is patched, checked and then used by the workshop, the terminal and Codex',async t => {
  const {at,fresh,downloads} = setup(t), record = join(at.kits,'.active-version.json')
  writeFileSync(record,JSON.stringify({current:'0.2.21',previous:'0.2.20',by:'installer'}))
  assert.deepEqual(await versions(at),{current:'0.2.21',plugin:'0.2.20',latest:'0.2.22'})
  assert.deepEqual(await update(false,at),{current:'0.2.22',plugin:'0.2.22',latest:'0.2.22',updated:true})
  assert.equal(readlinkSync(join(at.kits,'current')),fresh)
  assert.equal(readlinkSync(at.command),join(fresh,'runtime/bin/launch-loopit'))
  const recorded = {current:'0.2.22',previous:'0.2.21',by:'installer'}
  assert.deepEqual(JSON.parse(readFileSync(record,'utf8')),recorded,'原有安装脚本能退回刚换下来的那一版')
  assert.match(readFileSync(join(fresh,'runtime/dist/localkit/local-publisher.js'),'utf8'),/sdkConfig/,'补丁已打上')
  assert.equal(readFileSync(join(at.plugin,'linked'),'utf8'),'1','不让官方安装命令改终端里的命令')
  // 旧版留着，临时文件不留。
  assert.deepEqual(readdirSync(at.kits).sort(),['.active-version.json','current','loopit-creator-0.2.21','loopit-creator-0.2.22'])
  assert.deepEqual(await update(false,at),{current:'0.2.22',plugin:'0.2.22',latest:'0.2.22'})
  assert.deepEqual(JSON.parse(readFileSync(record,'utf8')),recorded,'没有切换就不改记录')
  assert.equal(downloads(),1)
})

test('while the queue runs, the new version is only prepared and nothing in use changes',async t => {
  const {at,downloads} = setup(t)
  assert.deepEqual(await update(true,at),{current:'0.2.21',plugin:'0.2.20',latest:'0.2.22',ready:'0.2.22'})
  assert.equal((await update(false,at)).updated,true)
  assert.equal(downloads(),1,'切换时不再下载')
})

test('a package that is damaged or fails the check never replaces the version in use',async t => {
  for (const [options,reason] of [[{sum:'0'.repeat(64)},/安装包校验不符/],[{failure:'TS9999 [ERROR]: other'},/Dock 预检没有通过，TS9999/]] as const) {
    const {at} = setup(t,options), r = await update(false,at)
    assert.match(r.problem!,/^Creator 0\.2\.22 没有装好，工坊现在用的是 0\.2\.21：/)
    assert.match(r.problem!,reason)
    assert.deepEqual([r.current,r.plugin,r.updated],['0.2.21','0.2.20',undefined])
    assert.deepEqual(readdirSync(at.kits).sort(),['current','loopit-creator-0.2.21'])
  }
})

test('the Codex plugin is reported when it cannot follow, and an older release is never installed',async t => {
  const f = setup(t,{broken:true}), r = await update(false,f.at)
  assert.deepEqual([r.current,r.plugin,r.updated],['0.2.22','0.2.20',true])
  assert.match(r.problem!,/Codex 插件没有升级成功，仍是 0\.2\.20/)
  const g = setup(t,{latest:'0.2.9'})
  assert.deepEqual(await update(false,g.at),{current:'0.2.21',plugin:'0.2.20',latest:'0.2.9'})
  assert.equal(existsSync(g.fresh),false)
})

test('a terminal command that belongs to another installation is left alone',async t => {
  const {at} = setup(t)
  rmSync(at.command)
  symlinkSync('/opt/other/loopit',at.command)
  assert.equal((await update(false,at)).updated,true)
  assert.equal(readlinkSync(at.command),'/opt/other/loopit')
})

test('the update skill is routed, and its script finds and replaces the platform files that changed',t => {
  const text = (path:string) => readFileSync(join(repo,path),'utf8'), dir = '.agents/skills/loopit-update-base'
  assert.match(text(dir+'/SKILL.md'),/^---\nname: loopit-update-base\ndescription: \S[^\n]*\n---\n/)
  assert.match(text(dir+'/agents/openai.yaml'),/\$loopit-update-base/)
  assert.ok(text('AGENTS.md').includes(dir+'/SKILL.md'))
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),'v4-base-'))), base = join(cwd,'method/foundation/1214'), kit = join(cwd,'kit')
  t.after(() => rmSync(cwd,{recursive:true,force:true}))
  const put = (file:string, body:string) => { mkdirSync(dirname(file),{recursive:true}); writeFileSync(file,body) }
  put(join(base,'package.json'),JSON.stringify({dependencies:{'@seedleap/loopit-runtime':'npm:@seedleap-ai/loopit-runtime@0.11.40'}}))
  put(join(kit,'build-info.json'),JSON.stringify({version:'0.2.23'}))
  const game = 'skills/loopit-game-colyseus/assets/'
  for (const [mine,theirs,body] of [['src/room/gameRoom.ts',game+'room-kit/client/gameRoom.ts','new'],['src/room/gameSession.ts',game+'client/gameSession.ts','old'],
    ['server/room/dock.ts',game+'room-kit/server/dock.ts','old'],['src/dock/index.ts','skills/carmack-dock-function/client/index.ts','old']]) {
    put(join(base,mine),'old')
    put(join(kit,theirs),body)
  }
  put(join(base,'src/dock/gone.ts'),'old')
  const run = (...args:string[]) => {
    const r = spawnSync(process.execPath,[join(repo,dir,'scripts/base.mjs'),'--kit',kit,...args],{cwd,encoding:'utf8'})
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  const seen = run()
  assert.deepEqual([seen.creator,seen.changed,seen.missing,seen.lego.base],['0.2.23',['method/foundation/1214/src/room/gameRoom.ts'],['method/foundation/1214/src/dock/gone.ts'],'0.11.40'])
  assert.equal(readFileSync(join(base,'src/room/gameRoom.ts'),'utf8'),'old','只看不改')
  assert.deepEqual(run('--write').written,seen.changed)
  assert.deepEqual(run().changed,[])
})
