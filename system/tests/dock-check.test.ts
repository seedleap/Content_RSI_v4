import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { dockIssues, verifyDock } from '../workshop/dockCheck.ts'
import { installBase } from '../workshop/foundation.ts'
import { bind, check, create, instructions, integrate, savePrototype } from '../workshop/game.ts'
import { openDraft } from '../workshop/workspace.ts'
import { digestSource, gamePath } from '../workshop/files.ts'
import { RoomCheckError } from '../workshop/roomCheck.ts'
import { SetupError, isLate, late } from '../workshop/runtime.ts'
import { together } from '../workshop/scene.ts'

const signal = new AbortController().signal
// 替身工具包：和 Creator 一样先检查类型再发请求。body 是检查那一步，stage 是放进 SDK 和作品后端的临时目录。
function kit(t:TestContext, body:string, deno = 'exit 0') {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'v4-dock-kit-')))
  // 逐项还原。整个换掉 process.env 后，homedir() 仍会读到改过的 HOME。
  const names = ['HOME','PATH','CONTENT_RSI_V4_DOCK_CHECK','CONTENT_RSI_V4_LOOPIT_BIN'], before = names.map(name => process.env[name])
  t.after(() => {
    names.forEach((name,i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i] })
    rmSync(root,{recursive:true,force:true})
  })
  const publisher = join(root,'kit/runtime/dist/localkit/local-publisher.js')
  mkdirSync(dirname(publisher),{recursive:true})
  mkdirSync(join(root,'home'))
  mkdirSync(join(root,'bin'))
  if (deno) writeFileSync(join(root,'bin/deno'),'#!/bin/sh\n'+deno+'\n',{mode:0o700})
  writeFileSync(join(root,'kit/runtime/package.json'),'{"type":"module"}')
  writeFileSync(publisher,`import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const runs = ${JSON.stringify(join(root,'runs.log'))}
export async function deployDock(dir, env, request) {
  appendFileSync(runs, JSON.stringify({dir,tmp:tmpdir(),home:process.env.HOME,skills:process.env.LOOPIT_SKILLS_ROOT})+'\\n')
  const turn = readFileSync(runs,'utf8').trim().split('\\n').length
  const stage = mkdtempSync(join(tmpdir(),'loopit-dock-check-'))
  writeFileSync(join(dir,'left-by-creator.txt'),'x')
  const failed = text => { throw new Error('Dock backend type-check failed:\\n'+text) }
  ${body}
  await request(env.SUPABASE_DEPLOY_URL)
}
`)
  process.env.HOME = join(root,'home')
  process.env.PATH = join(root,'bin')+delimiter+'/usr/bin:/bin'
  process.env.CONTENT_RSI_V4_DOCK_CHECK = publisher
  installBase(root)
  const cwd = join(root,'loopit')
  const runs = () => readFileSync(join(root,'runs.log'),'utf8').trim().split('\n').map(line => JSON.parse(line))
  return {root,cwd,runs,publisher}
}
const deno = "execFileSync('deno',['check'])"

test('a clean backend passes without a deployment request or a change to the acceptance copy',async t => {
  const {root,cwd,runs} = kit(t,deno), before = digestSource(cwd), log:string[] = []
  assert.equal(await verifyDock(cwd,signal,s => log.push(s)),true)
  assert.match(log.at(-1)!,/云存档类型检查通过/)
  assert.equal(digestSource(cwd),before)
  const [run] = runs()
  assert.notEqual(run.dir,cwd)
  assert.notEqual(run.home,process.env.HOME)
  assert.equal(run.skills,join(root,'kit/skills'))
  assert.ok(!existsSync(run.tmp),'临时目录没有清理')
  // Creator 没报错但没有跑过 Deno，不能当作查过。
  const skipped = kit(t,'')
  assert.equal(await verifyDock(skipped.cwd,signal,s => log.push(s)),false)
  assert.match(log.at(-1)!,/无法确认/)
})

test('type errors in the game go to the repair with source lines, related SDK declarations do not blame the SDK',async t => {
  const {root,cwd} = kit(t,String.raw`const at = (file,place) => '    at \u001b[36mfile://'+stage+'/'+file+'\u001b[0m:\u001b[33m'+place+'\u001b[0m\n'
  failed('\u001b[1mTS2322 \u001b[0m[ERROR]: Type \'string\' is not assignable to type \'number\'.\nput({ score: "1" })\n      ~~~~~\n'+at('demo/src/extend.ts','2:17')+
    '\n    The expected type comes from property \'score\' which is declared here on type \'Row\'\n      score: number\n        '+at('_shared/project_runtime.ts','3:3')+
    '\nTS2345 [ERROR]: Argument of type \'A\' is not assignable to parameter of type \'B\'.\n'+at('demo/src/commerce.ts','9:4')+'\nFound 2 errors.\n\n\u001b[31merror\u001b[0m: Type checking failed.\n')`)
  const failed = await verifyDock(cwd,signal,() => {}).catch(e => e)
  assert.ok(failed instanceof Error && !(failed instanceof SetupError) && !isLate(failed))
  assert.match(failed.message,/^云存档类型检查未通过.*共 2 处/)
  assert.match(failed.message,/backend\/src\/extend\.ts:2 TS2322 Type 'string' is not assignable to type 'number'\./)
  // src/ 下有同名文件，认的是后端那一份。
  assert.match(failed.message,/ backend\/src\/commerce\.ts:9 TS2345 /)
  assert.match(failed.message,/。明细 \.screenshots\/qa\/dock\.log$/)
  const saved = readFileSync(join(cwd,'.screenshots/qa/dock.log'),'utf8')
  assert.match(saved,/put\(\{ score: "1" \}\)\n +~~~~~\n +at backend\/src\/extend\.ts:2:17/)
  assert.match(saved,/declared here on type 'Row'/)
  for (const text of [failed.message,saved]) assert.ok(!text.includes(root) && !text.includes('loopit-dock-check') && !text.includes('\u001b'))
})

test('toolkit, network and unknown failures never spend a repair',async t => {
  const sdk = kit(t,"failed('TS2307 [ERROR]: Import \"@supabase/supabase-js\" not a dependency\\n    at file://'+stage+'/_shared/project_runtime.ts:1:8\\n')")
  await assert.rejects(verifyDock(sdk.cwd,signal,() => {}),(e:Error) => e instanceof SetupError && /升级 Creator/.test(e.message))
  assert.ok(!existsSync(join(sdk.cwd,'.screenshots')))

  const offline = "failed('error: Failed loading https://registry.npmjs.org/x for package \"x\"\\n    0: error sending request for url (https://registry.npmjs.org/x)')"
  const cut = kit(t,offline)
  await assert.rejects(verifyDock(cut.cwd,signal,() => {}),(e:Error) => e instanceof SetupError && /没有跑完/.test(e.message))
  assert.equal(cut.runs().length,2)
  const slow = kit(t,"if (turn === 1) failed('Command failed: deno check --quiet --no-remote /tmp/x/handler.ts'); "+deno)
  assert.equal(await verifyDock(slow.cwd,signal,() => {}),true)
  assert.equal(slow.runs().length,2)

  for (const body of ["throw new Error('LOOPIT_NEW_SETTING is required')",'return','process.exit(3)','process.exit(0)']) {
    const odd = kit(t,body)
    await assert.rejects(verifyDock(odd.cwd,signal,() => {}),SetupError,body)
  }
})

test('the deploy module comes from the toolkit or an absolute override, games without a Dock backend skip it',async t => {
  const {root,cwd,publisher} = kit(t,deno)
  delete process.env.CONTENT_RSI_V4_DOCK_CHECK
  mkdirSync(join(root,'kit/runtime/bin'))
  writeFileSync(join(root,'kit/runtime/bin/launch-loopit'),'')
  process.env.CONTENT_RSI_V4_LOOPIT_BIN = join(root,'kit/runtime/bin/launch-loopit')
  assert.equal(await verifyDock(cwd,signal,() => {}),true)
  for (const override of ['local-publisher.js',publisher+'.missing']) {
    process.env.CONTENT_RSI_V4_DOCK_CHECK = override
    await assert.rejects(verifyDock(cwd,signal,() => {}),(e:Error) => e instanceof SetupError && /CONTENT_RSI_V4_DOCK_CHECK/.test(e.message))
  }
  rmSync(join(cwd,'backend'),{recursive:true})
  assert.equal(await verifyDock(cwd,signal,() => {}),false)
})

test('syntax errors keep their place in the source',t => {
  const {cwd} = kit(t,'')
  assert.deepEqual(dockIssues("error: SyntaxError: Unexpected token `<eof>`.\n  |\n1 | const x = {\n    at file:///tmp/s/demo/src/extend.ts:1:12\n",cwd),
    [{text:'SyntaxError: Unexpected token `<eof>`.',file:'backend/src/extend.ts',line:1,sdk:false}])
  assert.equal(dockIssues("error: The module's source code could not be parsed: Expected ',' at file:///tmp/s/demo/src/extend.ts:4:2\n",cwd)[0].text,
    "The module's source code could not be parsed: Expected ','")
})

test('problems found together reach one repair and keep the room check excerpt',() => {
  const dock = new Error('dock'), room = new RoomCheckError('room','excerpt')
  assert.equal(together([room]),room)
  const both = together([dock,room]) as Error & {problems:string[],detail?:string}
  assert.equal(both.message,'dock；room')
  assert.deepEqual([both.problems,both.detail,isLate(both)],[['dock','room'],'excerpt',false])
  assert.ok(isLate(together([dock,late(new Error('slow'))])))
  assert.equal(together([dock],'core').message,'core；dock')
})

// 空底座缺 README，在 pnpm 和浏览器启动之前就没过。
test('acceptance reports missing delivery files and backend types together, and a missing toolkit does not hide the former',async t => {
  const {root,cwd} = kit(t,"failed('TS2322 [ERROR]: wrong\\n    at file://'+stage+'/demo/src/extend.ts:6:1\\n')")
  rmSync(cwd,{recursive:true})
  const drafts = process.env.CONTENT_RSI_V4_DRAFTS_DIR
  process.env.CONTENT_RSI_V4_DRAFTS_DIR = join(root,'drafts')
  t.after(() => { if (drafts === undefined) delete process.env.CONTENT_RSI_V4_DRAFTS_DIR; else process.env.CONTENT_RSI_V4_DRAFTS_DIR = drafts })
  const games = join(root,'games')
  mkdirSync(games)
  const g = create(games,'https://example.org/review',{model:'claude-fixture',effort:'high'},{id:'game_1217_0001',localOnly:true}), dir = gamePath(games,g.gameId)
  openDraft(dir,g)
  bind(g,'aa000000-0000-4000-8000-00000000000a')
  writeFileSync(join(instructions(dir,g).work,'index.html'),'<button>0</button>')
  savePrototype(dir,g)
  integrate(dir,g)
  await assert.rejects(check(dir,g,signal,() => {}),(e:Error) => !(e instanceof SetupError) && /README\.md.*；云存档类型检查未通过.*backend\/src\/extend\.ts:6 TS2322/s.test(e.message))
  process.env.CONTENT_RSI_V4_DOCK_CHECK = join(root,'missing.js')
  await assert.rejects(check(dir,g,signal,() => {}),(e:Error) => !(e instanceof SetupError) && /README\.md/.test(e.message) && !/云存档/.test(e.message))
})

// 本机有 Deno 时用真实的检查核对报错格式，不联网。
const real = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir,'deno')).find(file => existsSync(file) && spawnSync(file,['--version']).status === 0)
test('the real deno check finds a wrong type that pnpm build never looks at',{skip:!real && '没有 Deno'},async t => {
  const {cwd} = kit(t,`mkdirSync(join(stage,'_shared'))
  writeFileSync(join(stage,'_shared/project_runtime.ts'),'export type ProjectHandler = (request: Request) => Promise<Response>\\n')
  cpSync(join(dir,'backend'),join(stage,'demo'),{recursive:true})
  writeFileSync(join(stage,'demo/src/handler.ts'),"import { extend } from './extend.ts'\\nvoid extend\\n")
  try { execFileSync('deno',['check','--quiet','--no-remote',join(stage,'demo/src/handler.ts')],{stdio:'pipe',encoding:'utf8'}) } catch (e) { failed(e.stderr || e.message) }`,
    'exec "'+real+'" "$@"')
  assert.equal(await verifyDock(cwd,signal,() => {}),true)
  const extend = join(cwd,'backend/src/extend.ts'), lines = readFileSync(extend,'utf8').split('\n').length
  writeFileSync(extend,readFileSync(extend,'utf8')+"export const broken: number = 'oops';\n")
  await assert.rejects(verifyDock(cwd,signal,() => {}),new RegExp('共 1 处.*backend/src/extend\\.ts:'+lines+" TS2322 Type 'string' is not assignable to type 'number'"))
})
