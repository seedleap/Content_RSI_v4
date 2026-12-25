import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createHomeMeta, defaultVideoName, isEnglishPrompt, openHomeMeta, promptHash } from '../home-meta.mjs'
import { companion } from '../home-meta-companion.mjs'
import { openReviews } from '../reviews.mjs'
import { tagFile } from '../tags.mjs'
import { start } from '../server.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(), '.playdesk-test-'))
  const root = join(dir, 'games')
  const projects = ['0016', '0058', '0059'].map(id => ({
    id, version: 1, text: '  Hi\n   there ', ready: true, status: 'ready', favorite: id === '0058',
  }))
  for (const p of projects) mkdirSync(join(root, p.id), { recursive: true })
  writeFileSync(join(root, '0016/index.html'), '<title>🐢</title>')
  writeFileSync(join(root, '0058/index.html'), '<TITLE>  尸潮飞跃\n</TITLE>')
  writeFileSync(join(root, '0059/index.html'), '<title>Document</title>')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, root, projects }
}

const post = (origin, path, data, headers = {}) => fetch(origin + path, {
  method: 'POST', headers: { origin, 'X-Playdesk': '1', ...headers }, body: JSON.stringify(data),
})
const api = '/api/home-meta'
const get = async origin => (await fetch(origin + api)).json()

test('入口优先级、缓存更新、emoji、同内容异名素材与提示词空白规范化', t => {
  const { dir, root, projects } = fixture(t)
  const store = openHomeMeta(dir)
  t.after(() => store.close())
  const file = join(root, '0058/333.mp4')
  const bytes = Buffer.alloc(150000, 7)
  projects[1].asset = '333.mp4'
  writeFileSync(file, bytes)
  writeFileSync(join(root, '0059/reference.mp4'), bytes)
  const read = () => store.snapshot(projects, root).items
  const items = read()
  assert.equal(items['0016'].title, '龟背猫厨')
  assert.equal(items['0058'].title, '尸潮飞跃')
  assert.equal(items['0059'].title, '参考视频 · 英文创意新作')
  assert.equal(items['0058'].legacyFavorite, true)
  assert.equal(items['0058'].promptHash, createHash('sha256').update('Hi there').digest('hex').slice(0, 16))
  assert.equal(promptHash('  \n'), '')
  assert.match(items['0058'].videoHash, /^[a-f0-9]{12}$/)
  assert.equal(items['0058'].videoHash, items['0059'].videoHash)
  writeFileSync(file, Buffer.concat([bytes, Buffer.of(2)]))
  assert.notEqual(read()['0058'].videoHash, items['0058'].videoHash)
  for (const web of ['public', 'build', 'dist']) {
    mkdirSync(join(root, '0058', web))
    writeFileSync(join(root, '0058', web, 'index.html'), '<title>' + web + '</title>')
    assert.equal(read()['0058'].title, web === 'public' ? '尸潮飞跃' : web)
  }
  writeFileSync(join(root, '0058/dist/index.html'), '<title>Vite App</title>')
  assert.equal(read()['0058'].title, '参考视频 · 英文创意新作')
  projects[0].asset = '../0058/333.mp4'
  symlinkSync(file, join(root, '0016/reference.mp4'))
  assert.equal(read()['0016'].videoHash, '')
})

test('制作中读取入口与素材，缺失、未写完和符号链接安全降级，首个 h1 限 24 字', t => {
  const { dir, root, projects } = fixture(t)
  const store = openHomeMeta(dir)
  t.after(() => store.close())
  const p = { ...projects[2], status: 'working', ready: false }
  const read = () => store.snapshot([p], root).items[p.id]
  const index = join(root, p.id, 'index.html')
  rmSync(index)
  assert.equal(read().title, '参考视频 · 英文创意新作')
  symlinkSync(join(root, '0058/index.html'), index)
  assert.equal(read().title, '参考视频 · 英文创意新作')
  rmSync(index)
  writeFileSync(index, '<title>未完成')
  assert.equal(read().title, '参考视频 · 英文创意新作')
  writeFileSync(index, '<title>Document</title><h1><b>风</b>' + '海'.repeat(30) + '</h1><h1>二</h1>')
  assert.equal(read().titleSource, 'inferred')
  writeFileSync(index, '<title>霜门弓手</title>')
  writeFileSync(join(root, p.id, 'reference.mp4'), 'video')
  assert.equal(read().title, '霜门弓手')
  assert.match(read().videoHash, /^[a-f0-9]{12}$/)
})

test('只从已闭合的标题与正文取文字，忽略注释、脚本、模板和 SVG', t => {
  const { dir, root, projects } = fixture(t)
  const store = openHomeMeta(dir)
  t.after(() => store.close())
  const game = projects[2]
  const read = html => {
    writeFileSync(join(root, game.id, 'index.html'), html)
    return store.snapshot([game], root).items[game.id].title
  }
  assert.equal(read('<!-- <title>注释</title> --><script>"<h1>脚本</h1>"</script><title>猫 &amp; 海</title>'), '猫 & 海')
  assert.equal(read('<template><h2>模板</h2></template><svg><title>图标</title></svg>' +
    '<h1>小<b>船</b><style>隐藏</style>出发</h1>'), '小船出发')
})

test('联机模式只接受根目录普通服务文件或指定提示词', t => {
  const { dir, root, projects } = fixture(t)
  const store = openHomeMeta(dir)
  t.after(() => store.close())
  const p = projects[1]
  const mode = () => store.snapshot([p], root).items[p.id].mode
  assert.equal(mode(), 'singleplayer')
  for (const name of ['server.js', 'server.mjs']) {
    const path = join(root, p.id, name)
    writeFileSync(path, '')
    assert.equal(mode(), 'multiplayer')
    rmSync(path)
    symlinkSync(join(root, p.id, 'index.html'), path)
    assert.equal(mode(), 'singleplayer')
  }
  for (p.text of ['改成联机', '联机游戏', '多人联机', '同一个世界里']) assert.equal(mode(), 'multiplayer')
})

test('逆序 Fork 继承规范名，联机后缀去重，改名与独立标题优先', t => {
  const { dir, root, projects } = fixture(t)
  const store = openHomeMeta(dir)
  t.after(() => store.close())
  const [parent, child] = projects
  Object.assign(child, { forkedFrom: parent.id, text: '改成联机' })
  const read = () => store.snapshot([child, parent], root).items[child.id].title
  assert.equal(read(), '尸潮飞跃')
  const index = join(root, child.id, 'index.html')
  writeFileSync(index, '<title>🐢</title>')
  assert.equal(read(), '龟背猫厨（联机版）')
  for (const p of [parent, child]) writeFileSync(join(root, p.id, 'index.html'), '<title>Cat Chef</title>')
  assert.equal(read(), '龟背猫厨（联机版）')
  store.title(parent, root, '联机厨房')
  assert.equal(read(), '联机厨房')
  store.title(child, root, '新作')
  assert.equal(read(), '新作')
  assert.equal(store.title(child, root, '', projects).title, '联机厨房')
})

test('数据库拒绝共享目录与符号链接，预置十条译文，更新和删除跨进程打开后保留', t => {
  const { dir, projects, root } = fixture(t)
  chmodSync(dir, 0o755)
  assert.throws(() => openHomeMeta(dir))
  chmodSync(dir, 0o700)
  const path = join(dir, 'home-meta.sqlite')
  symlinkSync(join(dir, 'elsewhere'), path)
  assert.throws(() => openHomeMeta(dir))
  rmSync(path)
  const store = openHomeMeta(dir)
  const seeds = JSON.parse(readFileSync('seed-translations.json', 'utf8'))
  const [a, b] = Object.keys(seeds)
  assert.equal(Object.keys(seeds).length, 10)
  assert.deepEqual(store.snapshot(projects, root).translations, seeds)
  store.translation({ promptHash: a, zh: '新译文' })
  store.translation({ promptHash: b, zh: '' })
  store.close()
  const reopened = openHomeMeta(dir)
  t.after(() => reopened.close())
  const { translations } = reopened.snapshot(projects, root)
  assert.equal(translations[a], '新译文')
  assert.equal(Object.hasOwn(translations, b), false)
})

test('原生与伴生共用同库，多人收藏、改名、旧 star 与字段校验', async t => {
  const { dir, projects, root } = fixture(t)
  const helper = await companion({ dir, catalog: () => ({ root, projects }) })
  t.after(() => helper.close())
  const id = '0058', guest = 'guest-' + 'a'.repeat(32)
  const write = (route, data) => post(helper.origin, api + '/' + route, { id, ...data })
  assert.deepEqual(await (await write('title', { title: ' 海\n浪\0 ' })).json(), { id, title: '海浪', customTitle: '海浪' })
  await write('favorite', { reviewer: guest, favorite: true, nickname: '路人' })
  const app = await start({ root, data: join(dir, 'data'), tagsPath: tagFile(dir), models: [], run: () => assert.fail() })
  t.after(() => app.close())
  for (const p of projects) app.desk.records.set(p.id, { ...p })
  const state = await (await fetch(app.origin + '/api/state')).json()
  assert.equal(state.homeMetaAPI, true)
  assert.equal(state.libraryAPI, true)
  const before = await get(app.origin)
  assert.equal(before.items[id].title, '海浪')
  assert.equal(before.items[id].favorites[0].name, '路人')
  assert.equal(before.items[id].legacyFavorite, false)
  const reviews = openReviews(dir)
  reviews.rename('jieyu', '小杰')
  reviews.close()
  const star = data => post(app.origin, '/api/' + id + '/star', data)
  assert.equal((await (await star({ favorite: false })).json()).favorite, false)
  assert.equal((await (await star({ favorite: true, reviewer: 'jieyu' })).json()).favorite, true)
  const both = (await get(helper.origin)).items[id].favorites
  assert.deepEqual(both.map(r => r.name), ['小杰', '路人'])
  assert.ok(both[0].updated >= both[1].updated)
  assert.equal((await (await star({ favorite: false, reviewer: 'jieyu' })).json()).favorite, true)
  assert.equal((await (await star({ favorite: false, reviewer: guest })).json()).favorite, false)
  const native = (route, data) => post(app.origin, api + '/' + route, { id, ...data })
  assert.equal((await (await native('favorite', { favorite: true, reviewer: 'member3' })).json()).favorites[0].name, '庆彬')
  assert.deepEqual(await (await native('title', { title: '' })).json(), { id, title: '尸潮飞跃', customTitle: '' })
  const value = { promptHash: promptHash('test'), zh: '译'.repeat(50000) }
  assert.deepEqual(await (await native('translation', value)).json(), value)
  assert.equal((await get(helper.origin)).translations[value.promptHash], value.zh)
  for (const invalid of [{ id: '9999' }, { reviewer: 'constructor' }, { reviewer: 'guest-abc' },
    { nickname: 'x\n' }, { nickname: 'x'.repeat(25) }, { favorite: 1 }])
    assert.equal((await write('favorite', { reviewer: 'jieyu', favorite: true, ...invalid })).status, 400)
  for (const invalid of [{ title: 'x'.repeat(61) }, { title: 1 }, { id: '9999', title: '' }])
    assert.equal((await write('title', invalid)).status, 400)
  for (const invalid of [{ promptHash: 'bad' }, { zh: value.zh + 'x' }, { zh: '\0' }])
    assert.equal((await write('translation', { ...value, ...invalid })).status, 400)
})

test('伴生桥仅授权同主机工作台，校验 Host、来源、channel 和方法路径白名单', async t => {
  const { dir, projects, root } = fixture(t)
  const desk = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<body>'))
  await new Promise(resolve => desk.listen(0, '127.0.0.1', resolve))
  t.after(() => { desk.close(); desk.closeAllConnections() })
  const deskPort = desk.address().port, parent = 'http://127.0.0.1:' + deskPort
  const { origin, close } = await companion({ dir, deskPort, catalog: () => ({ projects, root }) })
  t.after(close)
  const bridge = origin + '/meta/bridge.html'
  assert.ok((await fetch(bridge)).headers.get('content-security-policy').endsWith('frame-ancestors ' + parent))
  assert.equal((await fetch(origin + api, { headers: { Origin: parent } })).status, 403)
  assert.equal((await fetch(origin + api, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await post(origin, api + '/title', {}, { 'X-Playdesk': '0' })).status, 403)
  assert.equal((await post(origin, api + '/title', {}, { origin: parent })).status, 403)
  assert.equal((await fetch(origin + '/api/state')).status, 404)
  const status = await new Promise((resolve, reject) => {
    http.get(origin + api, { headers: { host: 'unexpected.test' } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  assert.equal(status, 403)
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio', '--no-proxy-server'] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(parent)
  const channel = 'b'.repeat(32)
  await page.evaluate(({ bridge, origin, channel }) => {
    const frame = document.createElement('iframe')
    frame.hidden = true
    window.messages = []
    window.send = data => frame.contentWindow.postMessage({ channel, ...data }, origin)
    addEventListener('message', e => {
      if (e.source === frame.contentWindow && e.origin === origin) messages.push(e.data)
    })
    frame.src = bridge + '#' + channel
    document.body.append(frame)
  }, { bridge, origin, channel })
  const receive = async () => {
    await page.waitForFunction(() => messages.length, null, { timeout: 4000 })
    return page.evaluate(() => messages.shift())
  }
  assert.deepEqual(await receive(), { channel, ready: true })
  const data = { request: 'r1', path: api + '/title', method: 'POST', body: { id: '0058', title: '新名称' } }
  await page.evaluate(data => send({ ...data, channel: 'wrong' }), data)
  await page.evaluate(path => send({ path, request: 'r2', method: 'GET' }), api)
  const read = await receive()
  assert.equal(read.request, 'r2')
  assert.equal(read.result.items['0058'].title, '尸潮飞跃')
  await page.evaluate(data => send(data), data)
  assert.deepEqual(await receive(), { channel, request: 'r1', result: { id: '0058', title: '新名称', customTitle: '新名称' } })
  const body = { videoHash: '10bbaa409fb1', name: '宝石' }
  await page.evaluate(data => send(data), { ...data, path: api + '/video-name', body })
  assert.deepEqual((await receive()).result, body)
  const translation = { text: 'Bridge test', promptHash: promptHash('Bridge test') }
  await page.evaluate(data => send(data), { ...data, path: api + '/translate', body: translation })
  assert.equal((await receive()).result.status, 'pending')
  await page.evaluate(data => send({ ...data, path: '/api/state' }), data)
  assert.ok((await receive()).error)
})

test('同哈希共享素材库名称，按 ID、文件名匹配并刷新缓存，手动名称可重置', async t => {
  const { dir, projects, root } = fixture(t)
  const [a, b] = projects
  for (const p of [a, b]) writeFileSync(join(root, p.id, 'reference.mp4'), 'same')
  a.filename = 'Ocean_Race.mp4'
  b.libraryId = 'reef'
  const app = await start({ root, data: join(dir, 'data'), libraryDir: dir,
    tagsPath: tagFile(dir), models: [], run: () => assert.fail() })
  t.after(() => app.close())
  for (const p of projects) app.desk.records.set(p.id, p)
  const helper = await companion({ dir, catalog: () => ({ root, projects }) })
  t.after(() => helper.close())
  const read = () => get(app.origin)
  const { videoHash } = (await read()).items[a.id]
  assert.deepEqual((await read()).videoNames, { [videoHash]: 'Ocean Race' })
  const save = items => writeFileSync(join(dir, 'catalog.json'), JSON.stringify({ items }))
  const item = { filename: a.filename, title: '海洋竞速' }
  save([item])
  assert.equal((await read()).items[b.id].videoName, item.title)
  save([item, { id: 'reef', title: '珊瑚礁' }])
  assert.equal((await read()).items[a.id].videoName, '珊瑚礁')
  const path = api + '/video-name'
  const rename = data => post(helper.origin, path, { videoHash, ...data })
  assert.deepEqual(await (await rename({ videoHash: videoHash.toUpperCase(), name: ' 海岛 ' })).json(),
    { videoHash, name: '海岛' })
  assert.equal((await read()).videoNames[videoHash], '海岛')
  for (const invalid of [{ videoHash: 'z'.repeat(12) }, { videoHash: 'abc' }, { name: 2 },
    { name: '😀'.repeat(41) }, { name: 'a\nb' }, { name: '\u2028' }, { name: '\0' }])
    assert.equal((await rename({ name: 'a', ...invalid })).status, 400)
  assert.equal((await post(app.origin, path, { videoHash, name: '' })).status, 200)
  assert.equal((await read()).videoNames[videoHash], '珊瑚礁')
})

test('工程标题、最新助手回复和只读数据库，排除参考名与通用词', t => {
  const { dir, root, projects } = fixture(t)
  const p = projects[2], projectDb = join(dir, 'playdesk.sqlite')
  const db = new DatabaseSync(projectDb)
  db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY, body TEXT)')
  db.prepare('INSERT INTO projects VALUES(?,?)').run(p.id, JSON.stringify({
    messages: [{ role: 'assistant', text: '叫「潮声」' }, { role: 'user', text: '《忽略》' }],
  }))
  db.close()
  const store = openHomeMeta(dir, { projectDb })
  t.after(() => store.close())
  const read = () => store.snapshot([p], root).items[p.id]
  assert.equal(read().title, '潮声')
  p.messages = [{ role: 'assistant', text: '《旧名》' }, { role: 'assistant',
    text: '参考是《火山》，《Undersea Conquest》《index.html》，游戏叫《暖灯》' }]
  assert.equal(read().title, '暖灯')
  p.messages[1].text = 'I built **Tidal Dream**'
  assert.equal(read().title, 'Tidal Dream')
  assert.equal(read().titleSource, 'context')
  const write = (name, text) => writeFileSync(join(root, p.id, name), text)
  write('package.json', JSON.stringify({ name: 'playdesk-client', description: 'game' }))
  assert.equal(read().title, 'Tidal Dream')
  write('package.json', JSON.stringify({ name: 'reef-rush' }))
  assert.equal(read().title, 'reef-rush')
  write('README.md', '# 海潮\n说明')
  assert.equal(read().title, '海潮')
  write('index.html', '<title>🎐</title><h2>风铃</h2>')
  assert.equal(read().title, '风铃')
  assert.equal(read().titleSource, 'html')
  store.title(p, root, '手动')
  assert.equal(read().titleSource, 'custom')
})

test('无入口的语义标题与无意义文件名过滤', t => {
  const { dir, root, projects } = fixture(t)
  const store = openHomeMeta(dir)
  t.after(() => store.close())
  const p = projects[2]
  const read = () => store.snapshot([p], root).items[p.id]
  for (p.filename of ['333.mp4', 'reference.mp4', 'file_v3_ii.mov', '飞书2026录屏.mp4', '2026-clip.mp4'])
    assert.equal(read().videoName, '参考视频')
  p.filename = '末日尸潮突围.mp4'
  for (const [text, suffix] of [['互动影游', '叙事新作'], ['多人联机', '联机新作'],
    ['Build a game', '英文创意新作'], ['增加HUD', '成长新作'], ['开始', '新作']]) {
    p.text = text
    assert.equal(read().title, '末日尸潮 · ' + suffix)
    assert.equal(read().titleSource, 'inferred')
  }
  p.status = 'error'
  assert.equal(read().title, '末日尸潮 · 待修复')
})

test('旧库只补 0075–0078 译文，重复开启保留用户删除', t => {
  const { dir, root, projects } = fixture(t)
  const db = new DatabaseSync(join(dir, 'home-meta.sqlite'))
  db.exec('PRAGMA user_version=1; CREATE TABLE translations(hash TEXT PRIMARY KEY, zh TEXT, updated INTEGER)')
  db.close()
  const store = openHomeMeta(dir)
  const hash = 'e4c0a5d51e8be290'
  const { translations } = store.snapshot(projects, root)
  assert.deepEqual(Object.keys(translations), [hash])
  assert.equal(translations[hash].split('\n\n').length, 6)
  assert.match(translations[hash], /好玩的恶作剧互动/)
  store.translation({ promptHash: hash, zh: '' })
  store.close()
  const reopened = openHomeMeta(dir)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.snapshot(projects, root).translations, {})
})

test('11 组内置参考名优先于文件名，0039 默认双语名可手动覆盖', t => {
  const names = {
    '10bbaa409fb1': '铲车推矿 / 推宝石', '0c533838273f': '火山厨房 / 小吃摊',
    '2f41df13591f': '末日尸潮突围', '941fd6853319': '车尾大炮射击',
    '1cb0186baaea': '雪原弓手倍增门', '5e7c34d86d67': '双指彩绘跑酷',
    'b0fb269b453f': '牧场动物经营', 'ed14333b6143': '画圈圈物 / 圈鱼',
    '12348163dd13': '云顶攀升跑酷', 'c89fbb156da9': '海底潜艇建造（Undersea Conquest）',
    '84261ab16611': '新参考视频 #90',
  }
  for (const [hash, name] of Object.entries(names)) assert.equal(defaultVideoName(hash, 'Other.mov'), name)
  const { dir, root } = fixture(t)
  const store = openHomeMeta(dir)
  t.after(() => store.close())
  const p = { id: '0039' }
  assert.equal(store.snapshot([p], root).items[p.id].title, '潮汐翻涌 · Tumbletide')
  assert.equal(store.title(p, root, 'Tumbletide').title, 'Tumbletide')
})

const tick = () => new Promise(resolve => setImmediate(resolve))
const english = 'Make a beautiful game about a little bird exploring the deep ocean.'

test('英文识别、串行自动翻译、同摘要合并与 SQLite 跨重开复用', async t => {
  assert.equal(isEnglishPrompt('x'.repeat(40)), false)
  assert.equal(isEnglishPrompt('x'.repeat(41)), true)
  assert.equal(isEnglishPrompt('x'.repeat(60) + '中'.repeat(9)), false)
  const { dir, root, projects } = fixture(t)
  projects[0].text = english
  projects[1].text = '  ' + english.replace(' ', '\n')
  projects[2].text = english + ' Again.'
  const hashes = [promptHash(english), promptHash(projects[2].text)]
  const calls = [], gate = Promise.withResolvers()
  const opts = { dir, translator: async text => {
    calls.push(text)
    await gate.promise
    return '  ```zh\n 一只小鸟\n\n探索海洋。\n```  '
  } }
  const store = createHomeMeta(opts)
  const read = () => store.snapshot(projects, root)
  assert.deepEqual(read().translating, hashes)
  assert.deepEqual(calls, [])
  await tick()
  assert.deepEqual(read().translating, hashes)
  assert.deepEqual(calls, [english])
  gate.resolve()
  await tick()
  assert.deepEqual(read().translating, [])
  assert.deepEqual(calls, [english, projects[2].text])
  store.close()
  const next = createHomeMeta(opts)
  t.after(() => next.close())
  const result = next.snapshot(projects, root)
  assert.deepEqual(result.translating, [])
  for (const hash of hashes) assert.equal(result.translations[hash], '一只小鸟\n\n探索海洋。')
})

test('翻译接口跨服务缓存、强制更新、校验与手工修改保护', async t => {
  const { dir, projects, root } = fixture(t)
  const gate = Promise.withResolvers()
  let calls = 0
  const helper = await companion({ dir, catalog: () => ({ root, projects }),
    translator: () => { calls++; return gate.promise } })
  t.after(() => helper.close())
  const app = await start({ root, data: join(dir, 'data'), tagsPath: tagFile(dir), models: [],
    translator: () => '新译文', run: () => assert.fail() })
  t.after(() => app.close())
  const hash = promptHash(english)
  const data = { promptHash: hash, text: english }
  const send = (extra, origin = helper.origin) => post(origin, api + '/translate', { ...data, ...extra })
  const pending = { promptHash: hash, status: 'pending', zh: '' }
  assert.deepEqual(await (await send()).json(), pending)
  assert.deepEqual(await (await send()).json(), pending)
  assert.deepEqual((await get(helper.origin)).translating, [hash])
  assert.equal(calls, 1)
  gate.resolve('小鸟')
  await tick()
  assert.deepEqual(await (await send({}, app.origin)).json(), { promptHash: hash, status: 'ready', zh: '小鸟' })
  assert.deepEqual(await (await send({ force: true }, app.origin)).json(), pending)
  await tick()
  assert.equal((await get(helper.origin)).translations[hash], '新译文')
  for (const invalid of [{ promptHash: '1' }, { text: ' ' }, { text: 1 }, { text: '鱼'.repeat(12001) }, { force: 'yes' }])
    assert.equal((await send(invalid)).status, 400)
  const store = createHomeMeta({ dir, translator: () => '机器译文' })
  t.after(() => store.close())
  store.translate({ ...data, force: true })
  store.translation({ promptHash: hash, zh: '人工译文' })
  await tick()
  assert.equal((await get(helper.origin)).translations[hash], '人工译文')
})

test('鉴权和限流全队列退避，按事件恢复，两次冷却后三次暂停', async t => {
  const { dir, projects, root } = fixture(t)
  projects[0].text = english
  projects[1].text = english + ' Again.'
  let time = 0, attempts = 0
  const warn = t.mock.method(console, 'warn', () => {})
  const store = createHomeMeta({ dir, now: () => time, translator: () => {
    attempts++
    if (attempts === 1) return 'Please sign in'
    if (attempts === 2) throw Object.assign(Error(), { stderr: '429' })
    throw Object.assign(Error(), { code: 40 })
  } })
  t.after(() => store.close())
  const read = () => store.snapshot(projects, root).translating
  for (const delay of [120000, 600000]) {
    assert.equal(read().length, 2)
    await tick()
    time += delay - 1
    assert.deepEqual(read(), [])
    time++
  }
  assert.equal(attempts, 2)
  assert.equal(read().length, 2)
  await tick()
  time += 86400000
  assert.deepEqual(read(), [])
  assert.equal(attempts, 3)
  assert.equal(warn.mock.callCount(), 1)
})

test('原生进度、对话轮数、分支继承与前缀不匹配时的首段', async t => {
  const { dir, projects, root } = fixture(t)
  const app = await start({ root, data: join(dir, 'data'), tagsPath: tagFile(dir), models: [], run: () => assert.fail() })
  t.after(() => app.close())
  const [parent, child, other] = projects
  const user = text => ({ role: 'user', text })
  parent.messages = [user('开始'), { role: 'assistant', text: '完成' }]
  Object.assign(child, { status: 'working', forkedFrom: parent.id,
    messages: [...parent.messages, user('添加\n多人'), user('再改')] })
  Object.assign(other, { forkedFrom: parent.id, text: '首段\n\n第二段', live: '过期' })
  for (const p of projects) app.desk.records.set(p.id, p)
  app.desk.jobs.set(child.id, { live: ' 正在\n制作  ' + '鱼'.repeat(90) })
  const { items } = await get(app.origin)
  app.desk.jobs.delete(child.id)
  assert.equal(items[child.id].liveProgress, '正在 制作 ' + '鱼'.repeat(74))
  assert.equal(items[child.id].turnCount, 3)
  assert.equal(items[child.id].forkPrompt, '添加 多人')
  assert.equal(items[child.id].forkSplitIndex, 1)
  assert.equal(items[parent.id].forkSplitIndex, 0)
  assert.equal(items[parent.id].forkPrompt, '')
  assert.equal(items[other.id].forkPrompt, '首段')
  assert.equal(items[other.id].turnCount, 1)
  assert.equal(items[other.id].liveProgress, '')
})

test('伴生进度跨快照合并，最多四个请求，单项失败降级并缓存', async t => {
  const { dir, root } = fixture(t)
  const projects = Array.from({ length: 10 }, (_, i) => ({
    id: String(1000 + i), status: i ? 'working' : 'ready',
  }))
  let active = 0, peak = 0, calls = 0
  const helper = await companion({ dir, catalog: () => ({ root, projects }), detail: async id => {
    calls++
    peak = Math.max(peak, ++active)
    await tick()
    active--
    if (id === '1002') throw Error()
    return '制作\n中'
  } })
  t.after(() => helper.close())
  const results = await Promise.all([get(helper.origin), get(helper.origin)])
  for (const { items } of results) {
    assert.equal(items['1001'].liveProgress, '制作 中')
    assert.equal(items['1002'].liveProgress, '')
  }
  await get(helper.origin)
  assert.equal(calls, 9)
  assert.equal(peak, 4)
})

test('只读消息缓存随外部写入更新，分支只继承重置后的消息', t => {
  const { dir, root, projects } = fixture(t)
  const projectDb = join(dir, 'playdesk.sqlite')
  const writer = new DatabaseSync(projectDb)
  t.after(() => writer.close())
  writer.exec('CREATE TABLE projects(id TEXT PRIMARY KEY, body TEXT)')
  const save = (id, messages) => writer.prepare('INSERT OR REPLACE INTO projects VALUES(?,?)')
    .run(id, JSON.stringify({ messages }))
  const [parent, child] = projects
  child.forkedFrom = parent.id
  const user = text => ({ role: 'user', text })
  const shared = [user('共同起点'), { role: 'assistant', text: '已完成' }]
  save(parent.id, [user('旧版'), { role: 'system', text: '重置' }, ...shared])
  save(child.id, [...shared, user('鱼'.repeat(101))])
  const store = createHomeMeta({ dir, projectDb })
  t.after(() => store.close())
  const read = () => store.snapshot([child, parent], root).items[child.id]
  assert.equal(read().forkPrompt, '鱼'.repeat(100))
  assert.equal(read().forkSplitIndex, 1)
  assert.equal(read().turnCount, 2)
  save(child.id, [...shared, user('新增'), user('修改')])
  assert.equal(read().turnCount, 3)
  assert.equal(read().forkPrompt, '新增')
})

test('测试环境默认离线，关闭自动发现仍可手动翻译，非中文结果不入库', async t => {
  const { dir, root, projects } = fixture(t)
  projects[0].text = english
  const offline = createHomeMeta({ dir, autoTranslate: true })
  assert.deepEqual(offline.snapshot(projects, root).translating, [])
  offline.close()
  let calls = 0
  const store = createHomeMeta({ dir, autoTranslate: false, translator: () => {
    calls++
    return 'English only'
  } })
  t.after(() => store.close())
  const read = () => store.snapshot(projects, root)
  const hash = promptHash(english)
  assert.deepEqual(read().translating, [])
  store.translate({ promptHash: hash, text: english })
  await tick()
  assert.equal(calls, 1)
  assert.equal(read().translations[hash], undefined)
  assert.deepEqual(read().translating, [])
})
