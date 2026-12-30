// 选题表的分类校验、追加、手工修改后的保留，以及备视频和回填。只用临时目录，由替身浏览器交出本地视频，不联网。
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fakeReview } from './fake-review.ts'

const repo = join(import.meta.dirname,'../..'), dir = '.agents/skills/loopit-select-topics'
const ffmpeg = (() => { try { execFileSync('ffmpeg',['-version'],{stdio:'ignore'}); return true } catch { return false } })()
const tiktok = (n:number) => 'https://www.tiktok.com/@a.b/video/76802611810591408'+String(n).padStart(2,'0')

function sandbox(t:TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'v4-topics-')))
  t.after(() => rmSync(home,{recursive:true,force:true}))
  const csv = join(home,'选题/选题库.csv'), list = join(home,'候选.json')
  const run = (...args:string[]) => new Promise<{code:number, out:any, error:string}>(ok => {
    execFile(process.execPath,['--experimental-strip-types','--no-warnings',join(repo,dir,'scripts/topics.ts'),...args],
      {cwd:home,env:{PATH:process.env.PATH,HOME:home,TMPDIR:home,CONTENT_RSI_V4_TOPICS_FILE:csv,CONTENT_RSI_V4_GAMES_DIR:join(home,'games'),
        CONTENT_RSI_V4_MATERIALS_DIR:join(home,'素材'),CONTENT_RSI_V4_REVIEW_PROFILE:join(home,'review-profile')}},
      (e,stdout,stderr) => ok({code:e ? Number(e.code) : 0,out:stdout ? JSON.parse(stdout) : undefined,error:stderr}))
  })
  const add = (...items:object[]) => { writeFileSync(list,JSON.stringify(items)); return run('add',list) }
  const lines = () => readFileSync(csv,'utf8').replace(/^\uFEFF/,'').trimEnd().split('\r\n')
  const records = () => {
    const [head,...rows] = lines().map(line => line.split(','))
    return rows.map(cols => Object.fromEntries(head.map((name,i) => [name,cols[i] ?? ''])))
  }
  return {home,csv,run,add,lines,records}
}

test('追加候选：自动编号、分类对齐到 L3、同链去重、特殊字符不串列',async t => {
  const {csv,add,lines} = sandbox(t)
  const first = await add(
    {
      链接:tiktok(1)+'?lang=en',标题:'Stack "it", 再来\n一局 🎯',平台:'TikTok',素材类型:'游戏',
      play_type_l0:'Game',play_type_l1:'Action & Timing',play_type_l2:'Precision Control',play_type_l3:'Stacking Alignment',
      theme_l0:'Entertainment',theme_l1:'Game / Social Gaming',theme_l2:'Mobile Casual Games',
      theme_ip:'',vibe_primary:'addictive',vibe_secondary:'tense;humorous',
      看点:'叠高方块抓准对齐时机，偏一点就整塔晃倒。',时长:24,播放量:609200,
    },
    {
      链接:'https://youtu.be/-osyW_rpoQs',标题:'=HYPERLINK("x")',素材类型:'非游戏',批次:'第1批',
      play_type_l0:'Toy & Experience',play_type_l1:'Sandbox & Exploration',play_type_l2:'Ecosystem Sandbox',
      theme_l0:'Daily Interests',theme_l1:'Pets / Animals',
      vibe_primary:'relaxing',看点:'透明瓶里搭蚁巢，地表和地底洞道一眼看全。',
    },
    {链接:'没有链接',标题:'坏的'},
    {链接:tiktok(1),标题:'同一条'})
  assert.equal(first.code,0,first.error)
  assert.deepEqual([first.out.added,first.out.total,first.out.newColumns],[['T0001','T0002'],2,[]])
  assert.deepEqual(first.out.skipped,[{链接:tiktok(1),编号:'T0001'}])
  assert.equal(first.out.rejected.length,1)
  assert.ok(readFileSync(csv,'utf8').startsWith(
    '\uFEFF编号,采集日期,批次,链接,标题,平台,素材类型,play_type_l0,play_type_l1,play_type_l2,play_type_l3,theme_l0,theme_l1,theme_l2,theme_l3,theme_ip,vibe_primary,vibe_secondary,看点,时长,发布时间,播放量,点赞量,素材编号,状态\r\n'))
  assert.match(lines()[1],/^T0001,(\d{4}-\d\d-\d\d),\1,https:\/\/www\.tiktok\.com\/@a\.b\/video\/7680261181059140801,"Stack ""it"", 再来 一局 🎯",TikTok,游戏,Game,Action & Timing,Precision Control,Stacking Alignment,Entertainment,Game \/ Social Gaming,Mobile Casual Games,unknow,,addictive,tense; humorous,叠高方块抓准对齐时机，偏一点就整塔晃倒。,24,,609200,,,候选$/)
  assert.match(lines()[2],/,第1批,https:\/\/www\.youtube\.com\/watch\?v=-osyW_rpoQs,"'=HYPERLINK\(""x""\)",,非游戏,Toy & Experience,Sandbox & Exploration,Ecosystem Sandbox,Unknown,Daily Interests,Pets \/ Animals,unknow,unknow,,relaxing,,透明瓶里搭蚁巢，地表和地底洞道一眼看全。,,,,,,候选$/)
  const before = lines()
  const again = await add({链接:'https://www.youtube.com/shorts/-osyW_rpoQs'},{链接:tiktok(3),画风:'黏土'})
  assert.deepEqual([again.out.added,again.out.skipped[0].编号,again.out.newColumns],[['T0003'],'T0002',['画风']])
  assert.deepEqual(lines().slice(1,3),before.slice(1).map(line => line+','),'旧行只多一个空格子')
  assert.match(lines()[3],/,候选,黏土$/)
})

test('分类校验：拦截不在词典里的玩法、题材、氛围与素材类型，且不污染表头',async t => {
  const {add,lines} = sandbox(t)
  const r = await add(
    // 合法：同名 L3（KATSEYE）在对应父类下通过
    {
      链接:tiktok(10),素材类型:'游戏',
      play_type_l0:'Toy & Experience',play_type_l1:'Appearance & Decoration',play_type_l2:'Character Styling',play_type_l3:'Avatar Dress-Up',
      theme_l0:'Entertainment',theme_l1:'Music Culture',theme_l2:'K-pop',theme_l3:'KATSEYE',
      theme_ip:'KATSEYE',vibe_primary:'cute',vibe_secondary:'dreamy',看点:'女团舞台换装。',
    },
    // 非法素材类型
    {链接:tiktok(11),素材类型:'玩具',额外列:'不该写入'},
    // 非法 play_type 父子错配（Sandbox & Exploration 属于 Toy & Experience 而非 Game）
    {链接:tiktok(12),play_type_l0:'Game',play_type_l1:'Sandbox & Exploration',play_type_l2:'Combat Sandbox',play_type_l3:'Unknown'},
    // 非法 play_type 缺中间层级
    {链接:tiktok(13),play_type_l0:'Game',play_type_l1:'Action & Timing',play_type_l2:'',play_type_l3:'Flappy Bird'},
    // 非法 content_theme 父子错配
    {链接:tiktok(14),theme_l0:'Entertainment',theme_l1:'Anime / Animation',theme_l2:'K-pop',theme_l3:'KATSEYE'},
    // 非法 vibe（官方排除 satisfying）
    {链接:tiktok(15),vibe_primary:'satisfying'},
    // 非法 vibe_secondary（缺主氛围）
    {链接:tiktok(16),vibe_secondary:'humorous'},
    // 非法 vibe_secondary（超过 2 个）
    {链接:tiktok(17),vibe_primary:'humorous',vibe_secondary:'cute; quirky; brainrot'},
    // 非法 vibe_secondary（与主氛围重复）
    {链接:tiktok(18),vibe_primary:'scary',vibe_secondary:'scary'},
  )
  assert.equal(r.code,0,r.error)
  assert.deepEqual(r.out.added,['T0001'])
  assert.deepEqual(r.out.newColumns,[])
  assert.equal(r.out.rejected.length,8)
  assert.match(r.out.rejected[0].problem,/素材类型无效/)
  assert.match(r.out.rejected[1].problem,/play_type_v3 无效/)
  assert.match(r.out.rejected[2].problem,/play_type_v3 无效/)
  assert.match(r.out.rejected[3].problem,/content_theme 无效/)
  assert.match(r.out.rejected[4].problem,/vibe_primary 无效/)
  assert.match(r.out.rejected[5].problem,/必须先填 vibe_primary/)
  assert.match(r.out.rejected[6].problem,/最多 2 个/)
  assert.match(r.out.rejected[7].problem,/重复/)
  assert.equal(lines().length,2)
  assert.ok(!lines()[0].includes('额外列'))
})

test('用户改过的表照原样保留，读不懂时不动它',async t => {
  const {csv,add,run,lines} = sandbox(t)
  await add({链接:tiktok(1)})
  // 换了列序，删了列，加了自己的列和状态，手工加了一行没编号的，还有一格没有表头。
  writeFileSync(csv,'状态,负责人,链接,编号\n不要,"甲\n乙",'+tiktok(1)+',T0007\n选中,,'+tiktok(2)+',,没表头\n')
  const r = await add({链接:tiktok(3),状态:'候选'})
  assert.equal(r.code,0,r.error)
  assert.deepEqual(r.out.added,['T0009'])
  assert.deepEqual(r.out.newColumns,['采集日期','批次'])
  assert.deepEqual(lines().slice(0,3),['状态,负责人,链接,编号,,采集日期,批次','不要,"甲\n乙",'+tiktok(1)+',T0007,,,','选中,,'+tiktok(2)+',T0008,没表头,,'])
  for (const [bad,why] of [[Buffer.from([0xb1,0xe0,0xba,0xc5,0x2c,0xc1,0xb4]),/不是 UTF-8/],[Buffer.from('编号;链接\nT0001;x\n'),/没有“编号”列/]] as const) {
    writeFileSync(csv,bad)
    const refused = await add({链接:tiktok(4)})
    assert.equal(refused.code,1)
    assert.match(refused.error,why)
    assert.deepEqual(readFileSync(csv),bad)
  }
  assert.match((await run('make','T0001')).error,/topics\.ts add/)
})

test('只备指定的选题，回填素材编号和状态，期间改的表不丢，也不开始制作',{skip:!ffmpeg && '需要 ffmpeg'},async t => {
  const {home,csv,add,run,records} = sandbox(t), answer = join(home,'probe.json'), clip = join(import.meta.dirname,'fixtures/review.mp4')
  const review = fakeReview(join(home,'review-profile'),answer)
  t.after(() => review.stop())
  await add(...[1,2,3].map(n => ({链接:tiktok(n),标题:'第'+n+'条'})))
  assert.match((await run('prepare','T0001','T0099')).error,/选题表里没有 T0099/)
  assert.equal(review.downloads(),0)

  writeFileSync(answer,JSON.stringify({download:{file:clip,title:'原标题'}}))
  const working = run('prepare','T0002')
  for (let i = 0; i<400 && records()[1]['状态']!=='备视频中'; i++) await sleep(5)
  assert.deepEqual([records()[1]['素材编号'],records()[1]['状态']],['tiktok-7680261181059140802','备视频中'])
  writeFileSync(csv,readFileSync(csv,'utf8').replace('第1条','用户改过'))
  const done = await working
  assert.equal(done.code,0,done.error)
  assert.deepEqual([done.out.items.length,done.out.items[0].编号,done.out.items[0].状态],[1,'T0002','已备好'])
  assert.ok(existsSync(done.out.items[0].video) && existsSync(done.out.page))
  assert.deepEqual(records().map(r => [r['标题'],r['时长'],r['素材编号'],r['状态']]),
    [['用户改过','','','候选'],['第2条','12','tiktok-7680261181059140802','已备好'],['第3条','','','候选']])

  writeFileSync(answer,JSON.stringify({capture:{error:'网页提示：视频不存在'}}))
  const gone = await run('prepare','T0002','T0003')
  assert.equal(gone.code,0,gone.error)
  assert.deepEqual(gone.out.items.map((i:any) => [i.状态,i.problem]),[['已备好',undefined],['拿不到','网页提示：视频不存在']])
  assert.equal(review.downloads(),2,'已备好的不重取')
  assert.ok(!existsSync(join(home,'games')))
  assert.deepEqual(readdirSync(join(home,'选题')),['选题库.csv'])
})

test('选题 Skill 的入口、词典、列名和命令与脚本一致',() => {
  const text = (path:string) => readFileSync(join(repo,path),'utf8').replaceAll('\r\n','\n')
  const skill = text(dir+'/SKILL.md'), code = text(dir+'/scripts/topics.ts')
  assert.match(skill,/^---\nname: loopit-select-topics\ndescription: \S[^\n]*\n---\n/)
  assert.match(text(dir+'/agents/openai.yaml'),/\$loopit-select-topics/)
  assert.ok(text('AGENTS.md').includes(dir+'/SKILL.md'))
  assert.match(text('.gitignore'),/^\/选题\/$/m)
  for (const command of ['add','prepare']) assert.ok(skill.includes(dir+'/scripts/topics.ts '+command+' ') && code.includes("'"+command+"'"),command)
  const table = skill.slice(skill.indexOf('| 列 |'),skill.indexOf('## 找候选'))
  for (const name of code.match(/const columns = \[(.*)\]/)![1].split(',').map(s => s.slice(1,-1))) assert.ok(table.includes(name),name)
  for (const state of ['候选','备视频中','已备好','拿不到']) assert.ok(table.includes('`'+state+'`') && code.includes("'"+state+"'"),state)
  for (const field of ['skipped','rejected','newColumns','items','problem','page']) assert.ok(skill.includes('`'+field+'`') && code.includes(field),field)
  // 校验 3 张词典 CSV 存在且行数与线上基线一致
  const countRows = (name:string) => text(dir+'/taxonomy/'+name).trimEnd().split('\n').length - 1
  assert.equal(countRows('play_type_v3.csv'),397)
  assert.equal(countRows('content_theme.csv'),288)
  assert.equal(countRows('vibe.csv'),22)
})
