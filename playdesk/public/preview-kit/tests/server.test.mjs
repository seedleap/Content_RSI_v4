import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { linkSync, symlinkSync, mkdirSync, writeFileSync, truncateSync, unlinkSync } from 'node:fs'
import { clipName, extension, mediaFiles } from '../formats.js'
import { bytes, clip, fixture, prefix } from './fixture.mjs'

test('upload allowlist remains compatible with File, paste, version zero and historical clips', async t => {
  for (const ext of 'mp4 mov webm m4v mkv avi png jpg jpeg webp gif avif wav mp3 m4a ogg flac aac'.split(' ')) {
    assert.ok(clipName.test(clip.replace('mp4', ext)))
    assert.equal(extension('中文.' + ext.toUpperCase()), ext)
  }
  assert.deepEqual(mediaFiles([
    new File(['a'], '截图', { type: 'image/png' }), new File(['a'], 'clip', { type: 'video/quicktime' }),
    new File([], 'x.mp4'), new File(['x'], 'x.svg', { type: 'image/svg+xml' }),
  ]).map(f => f.name), ['截图.png','clip.mov'])
  const { projects, data, dir, get } = await fixture(t)
  projects[0].version = 0
  delete projects[0].asset
  unlinkSync(join(dir, 'reference.mp4'))
  writeFileSync(join(data, 'clips', clip), bytes)
  const path = '/materials/0001/0/main'
  assert.deepEqual(Buffer.from(await (await get(path)).arrayBuffer()), bytes)
  projects[0].clip = '../' + clip
  assert.equal((await get(path)).status, 404)
})

test('GET, HEAD, seek, end clamp, suffix, invalid ranges, abort and >4 GiB sparse file', async t => {
  const { dir, get } = await fixture(t)
  const read = (range, method = 'GET') => get(prefix + 'main', { method, headers: range ? { range } : {} })
  const full = await read()
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'video/mp4')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes)
  for (const [header, start, end] of [['bytes=0-1',0,1],['bytes=4-',4,311],['bytes=-17',295,311],
    ['bytes=311-999',311,311],['bytes=-900',0,311]]) {
    const res = await read(header)
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), 'bytes ' + start + '-' + end + '/312')
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(start,end+1))
  }
  for (const invalid of ['bytes=312-','bytes=5-4','bytes=-0','bytes=3-5,8-9','bytes=-','bad']) {
    const res = await read(invalid)
    assert.equal(res.status, 416)
    assert.equal(res.headers.get('content-range'), 'bytes */312')
  }
  const size = 2 ** 32 + 70
  truncateSync(join(dir,'reference.mp4'), size)
  const head = await read(null, 'HEAD')
  assert.equal(head.headers.get('content-length'), String(size))
  assert.equal(await head.text(), '')
  const large = await read('bytes=4294967296-')
  assert.equal(large.status, 206)
  assert.equal((await large.arrayBuffer()).byteLength, 70)
  const aborted = await read()
  await aborted.body.cancel()
  assert.equal((await read('bytes=0-5', 'HEAD')).status, 206)
})

test('message association, provider changes, duplicate injection, no private names or paths', async t => {
  const { dir, get } = await fixture(t)
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  writeFileSync(join(dir, 'reference-3-1-11223344.png'), png)
  writeFileSync(join(dir, 'reference-3-2-1234abcd.wav'), 'RIFF0000WAVE')
  for (const file of ['.hidden.png','other.png','reference-2-1-11223344.png','reference-3-3-11223344.png',
    'reference-3-2-11223344.png','reference-99-1-11223344.png']) writeFileSync(join(dir,file), png)
  const manifest = await get(prefix + 'manifest')
  const { items } = await manifest.json()
  assert.equal((await get(prefix + 'main/r' + items[0].rev)).status, 200)
  assert.equal((await get(prefix + 'main/r0000000000000000')).status, 404)
  assert.deepEqual(items.map(({rev,...item}) => item), [
    { slot:'main', message:0, ext:'mp4', kind:'video' },
    { slot:'m3-1', message:3, ext:'png', kind:'image' },
    { slot:'m3-2', message:3, ext:'wav', kind:'audio' },
  ])
  assert.equal((await get(prefix + 'm3-1')).headers.get('content-type'), 'image/png')
  writeFileSync(join(dir, 'reference-3-1-55667788.png'), png)
  assert.equal((await get(prefix + 'm3-1')).status, 404)
})

test('only literal assets, correct origin, allowed LAN, GET/HEAD, authorized version and slots', async t => {
  const { root, get, options } = await fixture(t)
  mkdirSync(join(root,'0002'))
  writeFileSync(join(root,'0002','reference.mp4'),bytes)
  for (const path of ['/materials/server.mjs','/materials/tests/server.test.mjs','/materials/README.md',
    '/materials/0002/2/main','/materials/0001/1/main', ...['main?path=x','m0-1','main/','%2e%2e%2fmain',
    'reference.mp4','main%00','clips/' + clip,'.env','file:///tmp/main'].map(x => prefix+x)]) {
    const res = await get(path)
    assert.equal(res.status,404,path)
    assert.equal(await res.text(), '')
  }
  for (const name of ['index.js','markdown.js','formats.js','style.css']) {
    assert.equal((await get('/materials/' + name)).status, 200)
  }
  assert.equal((await get(prefix + 'main',{method:'POST'})).status,405)
  for (const headers of [{origin:'https://invalid.example'}, {'sec-fetch-site':'cross-site'}])
    assert.equal((await get(prefix+'main',{headers})).status,403)
  options.lan = {address:'192.168.1.2', netmask:'255.255.255.0'}
  assert.equal((await get(prefix+'main')).status,403)
})

test('reject symlink, hardlink, linked project, forged extension, disallowed metadata and root', async t => {
  const { dir, tmp, root, projects, options, get } = await fixture(t)
  const main = join(dir, 'reference.mp4')
  const other = join(tmp,'other')
  const reject = async () => assert.equal((await get(prefix + 'main')).status,404)
  writeFileSync(other, bytes)
  for (const link of [linkSync,symlinkSync]) {
    unlinkSync(main)
    link(other, main)
    await reject()
  }
  unlinkSync(main)
  writeFileSync(main, '<script>unsafe</script>')
  await reject()
  writeFileSync(main, bytes)
  projects[0].asset = '../reference.mp4'
  await reject()
  projects[0].asset = 'reference.mp4'
  symlinkSync(dir, join(root,'0003'))
  projects.push({...projects[0], id:'0003'})
  assert.equal((await get('/materials/0003/2/main')).status,404)
  options.root = join(tmp, 'alias')
  symlinkSync(root, options.root)
  await reject()
})

test('LAN host and subnet validation without a LAN listener', async () => {
  const { handleMaterials } = await import('../server.mjs')
  const { Writable } = await import('node:stream')
  const host = '192.168.20.5:8888'
  const options = { origin:'http://' + host, lan:{address:'192.168.20.5',netmask:'255.255.255.0'} }
  async function simulate(remoteAddress, reqHost = host) {
    const req = {method:'HEAD',url:'/materials/index.js',headers:{host:reqHost},socket:{remoteAddress}}
    const res = new Writable({write(chunk,enc,next){next()}})
    res.setHeader = () => {}
    res.writeHead = code => { res.statusCode = code; return res }
    await handleMaterials(req,res,options)
    return res.statusCode
  }
  assert.equal(await simulate('192.168.20.61'),200)
  assert.equal(await simulate('192.168.21.61'),403)
  assert.equal(await simulate('192.168.20.61','foreign.example'),403)
})
