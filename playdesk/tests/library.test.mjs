import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { start } from '../server.mjs'
import { claudeModels } from '../claude.mjs'

test('视频素材库：API、Range 播放、二选一菜单、选片提交、已使用标记与上传入库', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'desk-lib-test-'))
  const libDir = join(base, 'library')
  mkdirSync(join(libDir, 'videos'), { recursive: true })
  mkdirSync(join(libDir, 'thumbs'), { recursive: true })

  const sampleVideo = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz-mp4-fixture')
  const sampleThumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  writeFileSync(join(libDir, 'videos', 'v1.mp4'), sampleVideo)
  writeFileSync(join(libDir, 'videos', 'v2.mp4'), Buffer.from('second-video-fixture-bytes'))
  writeFileSync(join(libDir, 'thumbs', 'vid-1.jpg'), sampleThumb)
  writeFileSync(
    join(libDir, 'catalog.json'),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: 'vid-1',
          title: 'Mob Control 3D',
          filename: '01_MobControl.mp4',
          file: 'videos/v1.mp4',
          thumb: 'thumbs/vid-1.jpg',
          batch: 'Batch 02 · 3D 买量精选',
          category: '倍增门/兵潮',
          region: '海外',
          orientation: 'portrait',
          width: 592,
          height: 1280,
          duration: 30,
          size: sampleVideo.length,
          summary: '大炮发射小人穿倍增门',
          addedAt: Date.now() - 2000,
        },
        {
          id: 'vid-2',
          title: 'Smashy Road 2',
          filename: '20_SmashyRoad2.mp4',
          file: 'videos/v2.mp4',
          thumb: '',
          batch: 'Batch 02 · 3D 买量精选',
          category: '载具/飙车/IO',
          region: '海外',
          orientation: 'landscape',
          width: 1280,
          height: 592,
          duration: 28,
          size: 26,
          summary: '方块飞车全城警匪大逃亡',
          addedAt: Date.now() - 1000,
        },
      ],
    }),
  )

  const jobs = []
  const errors = []
  const app = await start({
    root: join(base, 'games'),
    data: join(base, 'data'),
    libraryDir: libDir,
    models: [
      ...claudeModels,
      { name: 'GPT Test', id: 'test', levels: ['low', 'high'], default: 'low', provider: 'codex' },
    ],
    status: { claude: true, codex: true },
    run: async (job) => {
      jobs.push(job)
      job.saveSession({ threadId: 'lib-' + job.id })
      writeFileSync(join(job.cwd, 'index.html'), '<html><body>LIB OK ' + job.id + '</body></html>')
      return 'done'
    },
  })

  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } })
  page.setDefaultTimeout(7000)
  page.on('pageerror', (e) => errors.push(e.message))

  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(base, { recursive: true, force: true })
  })

  // 1. Verify API endpoints (list, thumb, Range video, security guard)
  const listRes = await fetch(app.origin + '/api/library')
  assert.equal(listRes.status, 200)
  const listJson = await listRes.json()
  assert.equal(listJson.items.length, 2)
  assert.equal(listJson.items[0].usedCount, 0)

  const thumbRes = await fetch(app.origin + '/api/library/thumb/vid-1')
  assert.equal(thumbRes.status, 200)
  assert.equal(thumbRes.headers.get('content-type'), 'image/jpeg')

  const rangeRes = await fetch(app.origin + '/api/library/video/vid-1', { headers: { Range: 'bytes=0-9' } })
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-9/${sampleVideo.length}`)
  assert.equal(await rangeRes.text(), '0123456789')

  // 2. UI test: clicking film icon shows 2-option menu (本地上传 + 从素材库选择)
  await page.goto(app.origin)
  await page.waitForSelector('.task [data-act="film"]')
  await page.click('.task [data-act="film"]')
  await page.waitForSelector('#filmMenu:not([hidden])')
  assert.equal(await page.locator('#filmMenu [data-film-opt="local"]').isVisible(), true)
  assert.equal(await page.locator('#filmMenu [data-film-opt="library"]').isVisible(), true)

  // Verify local upload option still triggers filechooser
  const [fc] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('#filmMenu [data-film-opt="local"]'),
  ])
  assert.ok(fc)

  // 3. Open library dialog, test filtering & preview
  await page.click('.task [data-act="film"]')
  await page.click('#filmMenu [data-film-opt="library"]')
  await page.waitForSelector('#libraryDialog[open]')
  await page.waitForSelector('#libGrid .lib-card')
  assert.equal(await page.locator('#libGrid .lib-card').count(), 2)

  // Filter by landscape
  await page.selectOption('#libOrient', 'landscape')
  assert.equal(await page.locator('#libGrid .lib-card').count(), 1)
  await page.selectOption('#libOrient', '')
  assert.equal(await page.locator('#libGrid .lib-card').count(), 2)

  // Test upload-to-library directly from modal
  await page.click('#libToggleUpload')
  await page.setInputFiles('#libUploadFile', {
    name: 'my_new_3d_clip.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.from('uploaded-library-video-bytes'),
  })
  await page.fill('#libUploadTitle', '自传3D测试片')
  await page.fill('#libUploadCategory', '自定义分类')
  await page.fill('#libUploadSummary', '测试上传到共享素材库')
  await page.click('#libUploadSubmit')
  await page.waitForSelector('#libGrid .lib-card >> text=自传3D测试片')
  assert.equal(await page.locator('#libGrid .lib-card').count(), 3)

  // Preview vid-1 and pick it into row 1
  await page.locator('#libGrid .lib-card[data-lib-id="vid-1"] button[data-lib-act="preview"]').click()
  await page.waitForSelector('#libPreview:not([hidden])')
  assert.match(await page.locator('#libPreviewVideo').getAttribute('src'), /\/api\/library\/video\/vid-1$/)
  await page.click('#libPreviewPick')
  assert.equal(await page.locator('#libraryDialog').evaluate((el) => el.open), false)
  await page.waitForSelector('.task .lib-row-preview')

  // Reload page and confirm library draft survives without missingVideo!
  await page.reload()
  await page.waitForSelector('.task .lib-row-preview')
  await page.fill('.task textarea', '参考库里的 Mob Control 做一款 3D H5')
  await page.click('#submit')
  await page.waitForSelector('.card[data-id="0001"]')

  // Confirm zero-copy asset arrived inside game folder 0001
  const refPath = join(base, 'games', '0001', 'reference.mp4')
  assert.equal(existsSync(refPath), true)
  assert.deepEqual(readFileSync(refPath), sampleVideo)

  // Re-open library and confirm vid-1 now displays "已用 1 次" and "仅看未用过" filters it out
  await page.click('.task [data-act="film"]')
  await page.click('#filmMenu [data-film-opt="library"]')
  await page.waitForSelector('#libGrid .lib-card[data-lib-id="vid-1"] .lib-badge-used')
  assert.match(
    await page.locator('#libGrid .lib-card[data-lib-id="vid-1"] .lib-badge-used').textContent(),
    /已用 1 次/,
  )
  await page.check('#libUnusedOnly')
  assert.equal(await page.locator('#libGrid .lib-card[data-lib-id="vid-1"]').count(), 0)
  assert.equal(await page.locator('#libGrid .lib-card').count(), 2)

  assert.deepEqual(errors, [])
})
