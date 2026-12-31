import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createPlay, retryDelay } from '../../method/foundation/1214/src/continuity.ts'
import { createPrejoinPractice } from '../../method/foundation/1214/src/prejoinPractice.ts'
import { copySource, digestSource, repo } from '../workshop/files.ts'
import { foundationDigest, installBase } from '../workshop/foundation.ts'

function fresh(t: TestContext) {
  const work = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-基础 test-'))
  t.after(() => rmSync(work, { recursive:true, force:true }))
  return work
}

test('1214 template digest matches the installed tree in distinct workspaces', t => {
  const digest = foundationDigest()
  assert.match(digest, /^[a-f0-9]{64}$/)
  for (let i = 0; i < 2; i++) {
    const work = fresh(t)
    installBase(work)
    assert.deepEqual(readdirSync(work), ['loopit'])
    const base = join(work, 'loopit')
    assert.match(readFileSync(join(base, 'src/App.tsx'), 'utf8'), /data-lp-version="1214"/)
    assert.match(readFileSync(join(base, 'server/dev.mjs'), 'utf8'), /CONTENT_RSI_V3_PROBE/)
    assert.equal(digestSource(base), digest)
    writeFileSync(join(base, 'src/Game.tsx'), '// edit')
    assert.notEqual(digestSource(base), digest)
    assert.equal(foundationDigest(), digest)
  }
})

test('底座按需调用 Sound，从 WAV 一次转成 MP3 并附体检摘要，同名不覆盖，失败不收半批文件', {skip:process.platform==='win32'}, t => {
  const work = fresh(t), cwd = join(work,'loopit')
  installBase(work)
  const script = JSON.parse(readFileSync(join(cwd,'package.json'),'utf8')).scripts.audio
  assert.equal(script, 'node scripts/audio.mjs')
  const run = (request:string, extraEnv:Record<string,string> = {}) => spawnSync(process.execPath, ['scripts/audio.mjs', request], {
    cwd, encoding:'utf8', env:{HOME:work, CODEX_HOME:work, PATH:work, GH_TOKEN:'mock', LOOPIT_HOME:'mock', ...extraEnv},
  })
  const fake = join(work, 'codex')
  assert.match(run('').stderr, /pnpm -s audio/)
  assert.match(run('rain').stderr, /找不到 codex/)
  writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv, prompt = fs.readFileSync(0,'utf8')
const wantModel = prompt.endsWith('override') ? 'gpt-6.2-sol' : 'gpt-6.3-astra'
const wantEffort = prompt.endsWith('override') ? 'low' : 'high'
if (!args.includes('exec') || args.includes('--ignore-user-config') || args[args.indexOf('--sandbox')+1] !== 'workspace-write' ||
    args[args.indexOf('-m')+1] !== wantModel || args[args.indexOf('--effort')+1] !== wantEffort ||
    args[args.indexOf('--service-tier')+1] !== 'default' ||
    !prompt.includes('Sound') || !prompt.includes('PCM WAV') || !process.cwd().includes('/.tmp/audio-') ||
    fs.realpathSync(process.env.CODEX_HOME) !== __dirname || process.env.GH_TOKEN || process.env.LOOPIT_HOME || process.env.LP_AUDIO_MODEL) process.exit(3)
fs.writeFileSync('original.wav','private')
fs.writeFileSync('out/state.dat','private')
fs.writeFileSync('out/empty.wav','')
fs.symlinkSync('../original.wav','out/link.wav')
fs.writeFileSync('out/rain.mp3','lossy')
if (prompt.endsWith('empty')) process.exit(0)
fs.writeFileSync('out/rain.WAV',prompt)
fs.writeFileSync('out/door.wav','creak')
if (prompt.endsWith('failed')) {
  console.error('Error loading config.toml')
  console.error('Error: https://example.org/private')
  process.exit(1)
}
console.log('drizzle\\nhttps://example.org/private')
`,{mode:0o700})
  const before = digestSource(cwd)
  assert.match(run('empty').stderr, /没有导出/)
  const failed = run('failed')
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /未完成.*Error loading config/)
  assert.doesNotMatch(failed.stderr, /private/)
  assert.match(run('rain').stderr, /找不到 ffmpeg.*\.tmp.*\.wav/)
  writeFileSync(join(work,'ffmpeg'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv, value = flag => args[args.indexOf(flag)+1]
if (value('-codec:a') !== 'libmp3lame' || value('-b:a') !== '128k' || value('-ar') !== '48000' ||
    value('-map_metadata') !== '-1' || args.includes('-ac') ||
    !String(value('-af') || '').includes('volumedetect') ||
    !String(value('-af') || '').includes('silencedetect')) process.exit(2)
const src = value('-i'), wav = fs.readFileSync(src,'utf8')
fs.writeFileSync(args.at(-1),wav)
if (wav.endsWith('broken')) process.exit(1)
if (src.endsWith('door.wav')) {
  console.error('  Duration: 00:00:00.60, bitrate: 706 kb/s')
  console.error('  Stream #0:0: Audio: mp3, 48000 Hz, mono, s16p, 128 kb/s')
  console.error('[silencedetect @ 0x1] silence_start: 0.40')
  console.error('[Parsed_volumedetect_0 @ 0x2] mean_volume: -21.1 dB')
  console.error('[Parsed_volumedetect_0 @ 0x2] max_volume: -18.1 dB')
  console.error('[silencedetect @ 0x1] silence_end: 0.60 | silence_duration: 0.20')
  console.error('size= 10KiB time=00:00:00.60 bitrate= 138.8kbits/s speed=32x')
} else {
  console.error('  Duration: 00:00:01.50, bitrate: 1536 kb/s')
  console.error('  Stream #0:0: Audio: mp3, 48000 Hz, stereo, s16p, 128 kb/s')
  console.error('[silencedetect @ 0x1] silence_start: 0')
  console.error('[silencedetect @ 0x1] silence_end: 0.350083 | silence_duration: 0.350083')
  console.error('[Parsed_volumedetect_0 @ 0x2] mean_volume: -18.4 dB')
  console.error('[Parsed_volumedetect_0 @ 0x2] max_volume: -1.8 dB')
  console.error('size= 24KiB time=00:00:01.50 bitrate= 133.4kbits/s speed=40x')
}
`,{mode:0o700})
  const broken = run('broken')
  assert.equal(broken.status, 1)
  assert.doesNotMatch(broken.stdout, /public\//)
  const retained = broken.stderr.match(/转码失败.*(\.tmp\/audio-[^/]+\/out\/rain\.WAV)/)
  assert.ok(retained, broken.stderr)
  assert.ok(readFileSync(join(cwd,retained[1]),'utf8').endsWith('broken'))
  assert.equal(digestSource(cwd), before)
  const failedStudios = readdirSync(join(cwd, '.tmp')).filter(name => name.startsWith('audio-')).sort()
  const request = 'rain & "thunder"\nwooden door'
  const result = run(request)
  assert.equal(result.status, 0, result.stderr)
  const [summary, doorLine, rainLine] = result.stdout.trim().split('\n')
  assert.equal(summary, 'drizzle')
  const [door, doorReport] = doorLine.split('\t')
  const [rain, rainReport] = rainLine.split('\t')
  assert.match(door, /^public\/assets\/audio\/[^/]+\/door\.mp3$/)
  assert.match(rain, /^public\/assets\/audio\/[^/]+\/rain\.mp3$/)
  assert.equal(doorReport, '0.60s mono 5B mean=-21.1dB peak=-18.1dB lead=0.00s')
  assert.match(rainReport, /^1\.50s stereo \d+B mean=-18\.4dB peak=-1\.8dB lead=0\.35s$/)
  assert.ok(readFileSync(join(cwd,rain),'utf8').endsWith(request))
  assert.equal(run('more rain').status, 0)
  assert.equal(run('override', {LP_AUDIO_MODEL:'gpt-6.2-sol', LP_AUDIO_EFFORT:'low'}).status, 0)
  // 成功提交的批次会清理自己的 .tmp/audio-* 目录，不额外残留临时 WAV
  const afterStudios = readdirSync(join(cwd, '.tmp')).filter(name => name.startsWith('audio-')).sort()
  assert.deepEqual(afterStudios, failedStudios)
  const sealed = join(work,'sealed')
  copySource(cwd,sealed)
  assert.ok(readFileSync(join(sealed,rain),'utf8').endsWith(request))
  assert.ok(!readdirSync(sealed).includes('.tmp'))
  const sets = join(sealed,'public/assets/audio')
  assert.equal(readdirSync(sets).length, 3)
  for (const set of readdirSync(sets)) assert.deepEqual(readdirSync(join(sets,set)).sort(), ['door.mp3','rain.mp3'])
})

test('底座音频清单支持并行多批、共用风格、标准输入与部分失败保留成功组', {skip:process.platform==='win32'}, t => {
  const work = fresh(t), cwd = join(work,'loopit')
  installBase(work)
  const env = {HOME:work, CODEX_HOME:work, PATH:work, GH_TOKEN:'mock', LOOPIT_HOME:'mock'}
  const runArgs = (args:string[], input?:string) => spawnSync(process.execPath, ['scripts/audio.mjs', ...args], {
    cwd, encoding:'utf8', env, input,
  })
  writeFileSync(join(work,'codex'), `#!${process.execPath}
const fs = require('node:fs')
const prompt = fs.readFileSync(0,'utf8')
if (prompt.includes('FAIL_BATCH')) {
  console.error('Error: synthetic sound failure')
  process.exit(1)
}
if (prompt.includes('SLOW_BGM')) {
  const start = Date.now()
  const wait = () => {
    const base = '../../public/assets/audio'
    const done = fs.existsSync(base) && fs.readdirSync(base).some(d => fs.existsSync(base + '/' + d + '/sfx/hit.mp3'))
    if (done || Date.now() - start > 3000) {
      fs.writeFileSync('out/bgm.wav', prompt)
      console.log('slow bgm ready')
    } else setTimeout(wait, 25)
  }
  wait()
} else if (prompt.includes('BGM_JOB')) {
  fs.writeFileSync('out/bgm.wav', prompt)
  console.log('bgm ready')
} else if (prompt.includes('SFX_JOB')) {
  fs.writeFileSync('out/hit.wav', prompt)
  console.log('sfx ready')
} else if (prompt.includes('DUP_JOB')) {
  fs.writeFileSync('out/same.wav', prompt)
  console.log('dup ready')
}
`,{mode:0o700})
  writeFileSync(join(work,'ffmpeg'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv, value = flag => args[args.indexOf(flag)+1]
fs.writeFileSync(args.at(-1), fs.readFileSync(value('-i'),'utf8'))
console.error('  Duration: 00:00:02.00, bitrate: 768 kb/s')
console.error('  Stream #0:0: Audio: mp3, 48000 Hz, mono, s16p, 128 kb/s')
console.error('[Parsed_volumedetect_0 @ 0x1] mean_volume: -16.0 dB')
console.error('[Parsed_volumedetect_0 @ 0x1] max_volume: -2.0 dB')
console.error('size= 32KiB time=00:00:02.00 bitrate= 128.0kbits/s speed=50x')
`,{mode:0o700})

  // 参数与清单校验在调用 codex 前拦截
  assert.match(runArgs(['--file']).stderr, /请指定清单文件/)
  assert.match(runArgs(['--file', 'a.json', 'extra']).stderr, /不要再附带其他参数/)
  assert.match(runArgs(['--file', '-'], '{bad json').stderr, /合法 JSON/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({batches:[]})).stderr, /非空 batches/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({batches:[{name:'../evil',prompt:'x'}]})).stderr, /批次名称/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({batches:[{name:'sfx',prompt:'a'},{name:'SFX',prompt:'b'}]})).stderr, /重复的批次名称/)

  // 正常清单：共用 style + 命名子目录 + 同一次 set-* 根目录 + 先完成组先输出
  const manifestPath = join(cwd, '.tmp', 'manifest.json')
  mkdirSync(join(cwd, '.tmp'), {recursive:true})
  writeFileSync(manifestPath, JSON.stringify({
    style: 'Warm toy arcade style',
    batches: [
      {name: 'music', prompt: 'SLOW_BGM'},
      {name: 'sfx', prompt: 'SFX_JOB'},
    ],
  }))
  const ok = runArgs(['--file', manifestPath])
  assert.equal(ok.status, 0, ok.stderr)
  const lines = ok.stdout.trim().split('\n')
  const sfxIdx = lines.indexOf('[sfx]')
  const musicIdx = lines.indexOf('[music]')
  assert.ok(sfxIdx >= 0 && musicIdx > sfxIdx, ok.stdout)
  assert.equal(lines[sfxIdx + 1], 'sfx ready')
  const [hitPath] = lines[sfxIdx + 2].split('\t')
  assert.match(hitPath, /^public\/assets\/audio\/set-[^/]+\/sfx\/hit\.mp3$/)
  assert.equal(lines[musicIdx + 1], 'slow bgm ready')
  const [bgmPath, bgmReport] = lines[musicIdx + 2].split('\t')
  assert.match(bgmPath, /^public\/assets\/audio\/set-[^/]+\/music\/bgm\.mp3$/)
  assert.match(bgmReport, /^2\.00s mono \d+B mean=-16\.0dB peak=-2\.0dB lead=0\.00s$/)
  assert.equal(bgmPath.split('/')[3], hitPath.split('/')[3])
  assert.match(lines.at(-1) || '', /^total: 2 files, \d+/)
  assert.match(readFileSync(join(cwd, bgmPath), 'utf8'), /Warm toy arcade style\n\nSLOW_BGM$/)
  assert.match(readFileSync(join(cwd, hitPath), 'utf8'), /Warm toy arcade style\n\nSFX_JOB$/)

  // --file - 标准输入 + 部分批次失败：保留成功组并非零退出
  const partial = runArgs(['--file', '-'], JSON.stringify({
    batches: [
      {name: 'ok', prompt: 'SFX_JOB'},
      {name: 'bad', prompt: 'FAIL_BATCH'},
    ],
  }))
  assert.equal(partial.status, 1)
  assert.match(partial.stdout, /\[ok\]\nsfx ready\npublic\/assets\/audio\/set-[^/]+\/ok\/hit\.mp3\t/)
  assert.match(partial.stderr, /\[bad\].*synthetic sound failure/)
  const okMatch = partial.stdout.match(/(public\/assets\/audio\/set-[^/]+)\/ok\/hit\.mp3/)
  assert.ok(okMatch)
  assert.deepEqual(readdirSync(join(cwd, okMatch[1])), ['ok'])

  // 全失败清单：不新建 set-* 目录
  const setsBefore = readdirSync(join(cwd, 'public/assets/audio')).length
  const allFail = runArgs(['--file', '-'], JSON.stringify({
    batches: [{name: 'only', prompt: 'FAIL_BATCH'}],
  }))
  assert.equal(allFail.status, 1)
  assert.equal(readdirSync(join(cwd, 'public/assets/audio')).length, setsBefore)

  // 未命名多批若导出同名文件：拒绝覆盖先到的成品
  const dup = runArgs(['--file', '-'], JSON.stringify({
    batches: [{prompt: 'DUP_JOB first'}, {prompt: 'DUP_JOB second'}],
  }))
  assert.equal(dup.status, 1)
  assert.match(dup.stderr, /同名音频文件.*same\.mp3/)

  // 新增输入参数校验
  assert.match(runArgs(['--file', '-'], JSON.stringify({dir:'../escape', batches:[{prompt:'x'}]})).stderr, /dir/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({dir:'a/b/c/d', batches:[{prompt:'x'}]})).stderr, /dir/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({channels:'quad', batches:[{prompt:'x'}]})).stderr, /channels/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({bitrate:'320k', batches:[{prompt:'x'}]})).stderr, /bitrate/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({trimLead:'yes', batches:[{prompt:'x'}]})).stderr, /trimLead/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({loudness:-2, batches:[{prompt:'x'}]})).stderr, /loudness/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({duration:-1, batches:[{prompt:'x'}]})).stderr, /duration/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({maxDuration:0, batches:[{prompt:'x'}]})).stderr, /maxDuration/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({batches:[{name:'empty'}]})).stderr, /prompt 或 clips/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({batches:[{clips:[{file:'../bad',desc:'x'}]}]})).stderr, /file/)
  assert.match(runArgs(['--file', '-'], JSON.stringify({batches:[{clips:[{file:'hit',desc:'a'},{file:'HIT',desc:'b'}]}]})).stderr, /重复的 clip/)

  // 自定义 dir + 结构化 clips + 预期文件缺失提示 + 同目录同名绝不覆盖
  const structured = runArgs(['--file', '-'], JSON.stringify({
    style: 'Toy wood style',
    batches: [{
      name: 'sfx',
      dir: 'sfx',
      channels: 'mono',
      bitrate: 96,
      trimLead: true,
      duration: '0.3-0.6s',
      maxDuration: 1.2,
      clips: [
        {file: 'hit.wav', desc: 'Crisp knock', duration: 0.3, maxDuration: 0.8, loop: false},
        {file: 'coin', desc: 'Bright chime', duration: '0.4s'},
      ],
    }],
  }))
  // mock codex sees SFX_JOB only if present; here let's check using a clip-aware prompt
  assert.equal(structured.status, 1) // no WAV exported by mock without SFX_JOB

  const customDirRun = runArgs(['--file', '-'], JSON.stringify({
    style: 'Toy wood style',
    batches: [{
      name: 'sfx',
      dir: 'sfx',
      channels: 'mono',
      bitrate: 96,
      trimLead: true,
      duration: '0.3-0.6s',
      maxDuration: 1.2,
      prompt: 'SFX_JOB',
      clips: [
        {file: 'hit', desc: 'Crisp knock', duration: 0.3, maxDuration: 0.8, loop: false},
        {file: 'coin', desc: 'Bright chime', duration: '0.4s'},
      ],
    }],
  }))
  assert.equal(customDirRun.status, 0, customDirRun.stderr)
  assert.match(customDirRun.stdout, /public\/assets\/audio\/sfx\/hit\.mp3\t/)
  assert.match(customDirRun.stdout, /missing: coin\.mp3/)
  const savedHit = readFileSync(join(cwd, 'public/assets/audio/sfx/hit.mp3'), 'utf8')
  assert.match(savedHit, /Channels: mono\./)
  assert.match(savedHit, /Target duration: 0\.3-0\.6s\./)
  assert.match(savedHit, /Maximum duration: 1\.2s\./)
  assert.match(savedHit, /Keep attacks tight with no dead leading silence\./)
  assert.match(savedHit, /- hit\.wav \(0\.3s, max 0\.8s, one-shot\): Crisp knock/)
  assert.match(savedHit, /- coin\.wav \(0\.4s\): Bright chime/)

  // 同一 dir 追加不同文件名允许成功，写同名文件拒绝覆盖
  const addOther = runArgs(['--file', '-'], JSON.stringify({
    batches: [{dir: 'sfx', prompt: 'BGM_JOB'}],
  }))
  assert.equal(addOther.status, 0, addOther.stderr)
  assert.ok(readdirSync(join(cwd, 'public/assets/audio/sfx')).sort().join(',') === 'bgm.mp3,hit.mp3')
  const overwriteAttempt = runArgs(['--file', '-'], JSON.stringify({
    batches: [{dir: 'sfx', prompt: 'SFX_JOB'}],
  }))
  assert.equal(overwriteAttempt.status, 1)
  assert.match(overwriteAttempt.stderr, /已存在同名音频文件.*sfx\/hit\.mp3/)
  assert.equal(readFileSync(join(cwd, 'public/assets/audio/sfx/hit.mp3'), 'utf8'), savedHit)

  // 顶层 dir 指定时，带 name 但未单设 dir 的批次直接平铺写入顶层 dir（不套 <name>/ 子目录），单设 item.dir 时按 item.dir 走
  const flatTopDir = runArgs(['--file', '-'], JSON.stringify({
    dir: 'flat',
    batches: [
      {name: 'impact', prompt: 'SFX_JOB'},
      {name: 'music', prompt: 'BGM_JOB'},
      {name: 'nested', dir: 'flat/sub', prompt: 'DUP_JOB'},
    ],
  }))
  assert.equal(flatTopDir.status, 0, flatTopDir.stderr)
  assert.deepEqual(readdirSync(join(cwd, 'public/assets/audio/flat')).sort(), ['bgm.mp3', 'hit.mp3', 'sub'])
  assert.deepEqual(readdirSync(join(cwd, 'public/assets/audio/flat/sub')), ['same.mp3'])

  // 顶层 dir 平铺下不同批次导出同名文件时仍拒绝覆盖
  const flatDup = runArgs(['--file', '-'], JSON.stringify({
    dir: 'flat-dup',
    batches: [
      {name: 'a', prompt: 'DUP_JOB first'},
      {name: 'b', prompt: 'DUP_JOB second'},
    ],
  }))
  assert.equal(flatDup.status, 1)
  assert.match(flatDup.stderr, /同名音频文件.*flat-dup\/same\.mp3/)
})

test('底座音频脚本配真实 ffmpeg 产出合法 MP3、精确体检摘要与时长/声道/码率/静音/响度控制', {
  skip: process.platform === 'win32' || spawnSync('ffmpeg', ['-version'], {stdio:'ignore'}).status !== 0,
}, t => {
  const work = fresh(t), cwd = join(work,'loopit')
  installBase(work)
  const realFfmpeg = spawnSync('which', ['ffmpeg'], {encoding:'utf8'}).stdout.trim()
  writeFileSync(join(work,'codex'), `#!${process.execPath}
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const prompt = fs.readFileSync(0,'utf8')
const ff = ${JSON.stringify(realFfmpeg)}
if (prompt.includes('RICH_REAL')) {
  for (const [name, lead, tone] of [['long.wav', '0.30', '1.20'], ['short.wav', '0.15', '0.85']]) {
    const r = spawnSync(ff, [
      '-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=' + lead,
      '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=' + tone,
      '-filter_complex', '[1:a]aformat=channel_layouts=stereo,volume=-6dB[t];[0:a][t]concat=n=2:v=0:a=1',
      'out/' + name,
    ], { stdio: 'inherit' })
    if (r.status !== 0) process.exit(r.status || 1)
  }
  console.log('rich created')
} else {
  const r = spawnSync(ff, [
    '-nostdin', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=0.25',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=0.50',
    '-filter_complex', '[1:a]aformat=channel_layouts=mono,volume=-10dB[t];[0:a][t]concat=n=2:v=0:a=1',
    'out/ping.wav',
  ], { stdio: 'inherit' })
  if (r.status !== 0) process.exit(r.status || 1)
  console.log('ping created')
}
`,{mode:0o700})
  const env = {HOME:work, CODEX_HOME:work, PATH:work + ':' + (process.env.PATH || '')}
  const result = spawnSync(process.execPath, ['scripts/audio.mjs', 'ping'], {cwd, encoding:'utf8', env})
  assert.equal(result.status, 0, result.stderr)
  const [summary, line] = result.stdout.trim().split('\n')
  assert.equal(summary, 'ping created')
  const [path, report] = line.split('\t')
  assert.match(path, /^public\/assets\/audio\/set-[^/]+\/ping\.mp3$/)
  assert.match(report, /^0\.7[456]s mono \d+(\.\d+)?(B|KB) mean=-?\d+\.\ddB peak=-?\d+\.\ddB lead=0\.2[456]s$/)

  // 真实 ffmpeg 核对 trimLead + maxDuration（含单条 clip 覆盖）+ loudness + mono + 96k + 自定义 dir
  const rich = spawnSync(process.execPath, ['scripts/audio.mjs', '--file', '-'], {
    cwd, encoding:'utf8', env,
    input: JSON.stringify({
      batches: [{
        name: 'sfx',
        dir: 'fx',
        channels: 'mono',
        bitrate: '96k',
        trimLead: true,
        loudness: -16,
        maxDuration: 0.7,
        prompt: 'RICH_REAL',
        clips: [
          {file: 'long', desc: 'Long sound'},
          {file: 'short', desc: 'Short sound', maxDuration: 0.4},
        ],
      }],
    }),
  })
  assert.equal(rich.status, 0, rich.stderr)
  const outLines = rich.stdout.trim().split('\n')
  const longLine = outLines.find(l => l.startsWith('public/assets/audio/fx/long.mp3\t'))
  const shortLine = outLines.find(l => l.startsWith('public/assets/audio/fx/short.mp3\t'))
  assert.ok(longLine, rich.stdout)
  assert.ok(shortLine, rich.stdout)
  const longRep = longLine.split('\t')[1]
  const shortRep = shortLine.split('\t')[1]
  assert.match(longRep, /^0\.7[012]s mono \d+(\.\d+)?(B|KB) mean=-1[567]\.\ddB peak=-?\d+\.\ddB lead=0\.00s$/)
  assert.match(shortRep, /^0\.4[012]s mono \d+(\.\d+)?(B|KB) mean=-1[567]\.\ddB peak=-?\d+\.\ddB lead=0\.00s$/)
  assert.match(outLines.at(-1) || '', /^total: 2 files, /)
})

test('底座音频工具不可用时明确归类、脱敏报错并提示降级，清单模式遇不可用立即跳过余批', {skip:process.platform==='win32'}, t => {
  const work = fresh(t), cwd = join(work,'loopit')
  installBase(work)
  const callsLog = join(work, 'calls.log')
  const env = {HOME:work, CODEX_HOME:work, PATH:work}
  const runArgs = (args:string[], input?:string) => spawnSync(process.execPath, ['scripts/audio.mjs', ...args], {
    cwd, encoding:'utf8', env, input,
  })

  // 找不到 codex 时直接说明不可用与降级路径
  const noCodex = runArgs(['rain'])
  assert.equal(noCodex.status, 1)
  assert.match(noCodex.stderr, /找不到 codex 命令行，音频生成不可用/)
  assert.match(noCodex.stderr, /game\.audioContext\(\)/)

  writeFileSync(join(work,'codex'), `#!${process.execPath}
const fs = require('node:fs')
const prompt = fs.readFileSync(0,'utf8')
const tag = (prompt.match(/CASE:([A-Z0-9_]+)/) || [])[1] || 'UNKNOWN'
fs.appendFileSync(${JSON.stringify(callsLog)}, tag + '\\n')
if (tag === 'QUOTA_PLAIN') {
  console.error("You've hit your usage limit. Resets at 3pm.")
  process.exit(1)
}
if (tag === 'AUTH_SECRET') {
  console.error('Error: OAuth token sk-secret999 expired. Please run /login')
  process.exit(1)
}
if (tag === 'PLUGIN_DOWN') {
  console.log('Sound plugin (audiogen:generate-audio) is unavailable in this session.')
  process.exit(0)
}
if (tag === 'NET_503') {
  console.error('Error: API Error: 503 Service Unavailable')
  process.exit(1)
}
if (tag === 'MOD_BLOCK') {
  console.log('moderation_blocked: Sound blocked this clip.')
  process.exit(0)
}
if (tag === 'OK_ONE') {
  setTimeout(() => {
    fs.writeFileSync('out/ok.wav', 'ok')
    console.log('ok clip')
    process.exit(0)
  }, 20)
}
if (tag === 'QUOTA_BATCH_1') {
  console.error('Error: 429 rate_limit_error')
  process.exit(1)
}
if (tag.startsWith('QUOTA_BATCH_') && tag !== 'QUOTA_BATCH_1') {
  setTimeout(() => {
    console.error('Error: 429 rate_limit_error')
    process.exit(1)
  }, 60)
}
`,{mode:0o700})
  writeFileSync(join(work,'ffmpeg'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv, value = flag => args[args.indexOf(flag)+1]
fs.writeFileSync(args.at(-1), fs.readFileSync(value('-i'),'utf8'))
console.error('  Duration: 00:00:01.00, bitrate: 768 kb/s')
console.error('  Stream #0:0: Audio: mp3, 48000 Hz, mono, s16p, 128 kb/s')
console.error('[Parsed_volumedetect_0 @ 0x1] mean_volume: -16.0 dB')
console.error('[Parsed_volumedetect_0 @ 0x1] max_volume: -2.0 dB')
console.error('size= 16KiB time=00:00:01.00 bitrate= 128.0kbits/s speed=50x')
`,{mode:0o700})

  const quota = runArgs(['CASE:QUOTA_PLAIN'])
  assert.equal(quota.status, 1)
  assert.match(quota.stderr, /Codex 额度已用完或触发限流，当前工具不可用/)
  assert.match(quota.stderr, /usage limit/)
  assert.match(quota.stderr, /请勿继续重试.*game\.audioContext\(\)/)

  const auth = runArgs(['CASE:AUTH_SECRET'])
  assert.equal(auth.status, 1)
  assert.match(auth.stderr, /Codex 登录或授权失效，当前工具不可用/)
  assert.doesNotMatch(auth.stderr, /sk-secret999|token/i)
  assert.match(auth.stderr, /请勿继续重试/)

  const plugin = runArgs(['CASE:PLUGIN_DOWN'])
  assert.equal(plugin.status, 1)
  assert.match(plugin.stderr, /没有导出可用的 WAV 文件（Codex Sound 插件不可用，当前工具不可用/)
  assert.match(plugin.stderr, /Sound plugin/)
  assert.match(plugin.stderr, /请勿继续重试.*game\.audioContext\(\)/)

  const net = runArgs(['CASE:NET_503'])
  assert.equal(net.status, 1)
  assert.match(net.stderr, /网络或上游音频服务暂不可用，当前工具不可用/)

  // 单条内容被策略拦截不熔断后续批次
  const blocked = runArgs(['--file', '-'], JSON.stringify({
    batches: [
      {name: 'b1', prompt: 'CASE:MOD_BLOCK'},
      {name: 'b2', prompt: 'CASE:OK_ONE'},
    ],
  }))
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /\[b1\].*内容被 Sound 策略拦截.*不要原样重试同一请求/)
  assert.match(blocked.stdout, /\[b2\][\s\S]*ok\.mp3\t/)

  // 清单模式遇全局不可用（额度用完）：保留已完成音频，跳过其余未开始批次
  writeFileSync(callsLog, '')
  const manifestAbort = runArgs(['--file', '-'], JSON.stringify({
    batches: [
      {name: 'good', prompt: 'CASE:OK_ONE'},
      {name: 'q1', prompt: 'CASE:QUOTA_BATCH_1'},
      {name: 'q2', prompt: 'CASE:QUOTA_BATCH_2'},
      {name: 'q3', prompt: 'CASE:QUOTA_BATCH_3'},
      {name: 'later1', prompt: 'CASE:QUOTA_BATCH_4'},
      {name: 'later2', prompt: 'CASE:QUOTA_BATCH_5'},
    ],
  }))
  assert.equal(manifestAbort.status, 1)
  assert.match(manifestAbort.stdout, /\[good\][\s\S]*ok\.mp3\t/)
  assert.match(manifestAbort.stdout, /total: 1 files, /)
  assert.match(manifestAbort.stderr, /音频工具当前不可用（Codex 额度已用完或触发限流），已跳过其余 \d+ 批。已生成的 1 个音频已保留，其余请勿继续重试/)
  const called = readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean)
  assert.ok(!called.includes('QUOTA_BATCH_4') && !called.includes('QUOTA_BATCH_5'), '应跳过未开始的后续批次: ' + called.join(','))
})

test('base installation refuses to overwrite an existing integration or prototype', t => {
  const work = fresh(t)
  writeFileSync(join(work, 'index.html'), '<main>prototype</main>')
  installBase(work)
  const before = digestSource(work)
  assert.throws(() => installBase(work), /已有 loopit/)
  assert.equal(digestSource(work), before)
  assert.equal(readFileSync(join(work, 'index.html'), 'utf8'), '<main>prototype</main>')
})

test('the type check in games/ ignores type packages of the enclosing repository',t=>{
  // Same layout as games/<id>/work/loopit under a repository with its own node_modules.
  const outer=fresh(t), work=join(outer,'games/sample/work')
  mkdirSync(work,{recursive:true})
  installBase(work)
  const base=join(work,'loopit')
  // @types/node ships this .at() polyfill, which the isolated acceptance copy never sees.
  const types=join(outer,'node_modules/@types/node')
  mkdirSync(types,{recursive:true})
  writeFileSync(join(types,'package.json'),'{"name":"@types/node","version":"22.0.0","types":"index.d.ts"}')
  writeFileSync(join(types,'index.d.ts'),'interface Array<T>{at(index:number):T|undefined}')
  symlinkSync(join(repo,'node_modules/typescript'),join(outer,'node_modules/typescript'),'junction')
  // Keep only the probe. The template's own packages are not installed here.
  for(const name of ['src','types'])rmSync(join(base,name),{recursive:true})
  mkdirSync(join(base,'src'))
  writeFileSync(join(base,'src/probe.ts'),'export const last=(list:number[])=>list.at(-1)')
  const typecheck=()=>spawnSync(process.execPath,['scripts/tsc_diagnostics.mjs','--project','tsconfig.app.json'],{cwd:base,encoding:'utf8'})
  const result=typecheck()
  assert.equal(result.status,1,result.stderr)
  assert.match(result.stdout,/TS2550/)
  // Without the pin the outer package leaks in and hides the error.
  const config=join(base,'tsconfig.app.json')
  writeFileSync(config,readFileSync(config,'utf8').replace(/^.*"typeRoots".*\n/m,''))
  assert.equal(typecheck().status,0)
})

test('a practice attempt cannot become scored until the next start',()=>{
  const p=createPlay()
  p.begin()
  p.connect(true)
  p.begin()
  assert.ok(p.practice)
  assert.equal(p.submit(),false)
  p.finish()
  p.begin()
  assert.equal(p.submit(),true)
  assert.equal(p.submit(),false)
  p.confirm()
  p.finish()
  p.begin()
  p.connect(false)
  p.connect(true)
  assert.ok(p.practice)
  assert.equal(p.submit(),false)
})
test('an unresolved submission stays pending without replay, including through another practice',()=>{
  const p=createPlay()
  p.connect(true)
  p.begin()
  assert.ok(p.submit())
  p.connect(false)
  assert.ok(p.pending)
  p.finish()
  p.connect(true)
  p.begin()
  assert.ok(p.pending && p.practice)
  p.confirm()
  assert.ok(!p.pending && p.practice)
  assert.equal(p.submit(),false)
  p.finish()
  p.begin()
  assert.ok(p.submit())
  p.reject()
  assert.ok(p.submit())
  p.confirm()
  p.connect(false)
  assert.ok(!p.pending)
})
test('preview cannot submit and only a fresh live scene can score',t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document')
  Object.defineProperty(globalThis,'document',{value:{hidden:false},configurable:true})
  t.after(()=>{
    if(prior)Object.defineProperty(globalThis,'document',prior)
    else Reflect.deleteProperty(globalThis,'document')
  })
  const sent:string[]=[]
  let feedback=0
  const send=(v:string)=>{sent.push(v)}
  const preview=createPrejoinPractice(send,()=>()=>{})
  preview.setMode('practice')
  preview.submit('upgrade',()=>feedback++)
  preview.setMode('live')
  preview.submit('stale')
  assert.equal(feedback,1)
  assert.deepEqual(sent,[])

  const play=createPlay()
  const gate=createPrejoinPractice(send,()=>()=>{},play)
  const motion=gate.createMotion<{x:number},number>({
    spawn:()=>({x:10}),
    advance:(p,h,dt)=>{p.x+=(h??0)*dt},
    live:(_,h,p)=>({x:(p?.x??0)+(h??0)}),
  })
  gate.setMode('practice')
  motion.hold(2)
  motion.frame(50)
  const spot=motion.frame(100)!.x
  gate.submit('practice',()=>feedback++)
  play.connect(true)
  gate.setMode('live')
  assert.equal(motion.frame(120)!.x,spot+2)
  assert.equal(feedback,2)
  assert.deepEqual(sent,[])
  gate.submit('next')
  assert.deepEqual(sent,['next'])
  gate.setMode('blocked')
  gate.submit('hidden',()=>feedback++)
  assert.equal(feedback,2)
  assert.deepEqual(sent,['next'])
})
test('going live keeps the same motion, held input and trial position, and only new receipts score',t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document')
  Object.defineProperty(globalThis,'document',{value:{hidden:false},configurable:true})
  t.after(()=>{
    if(prior)Object.defineProperty(globalThis,'document',prior)
    else Reflect.deleteProperty(globalThis,'document')
  })
  const sent:string[]=[]
  const input=createPrejoinPractice<string>(v=>{sent.push(v)},()=>()=>{})
  const handed:(number|undefined)[]=[]
  let x=0
  const motion=input.createMotion<{x:number},number>({
    spawn:()=>({x:10}),
    advance:(p,h,dt)=>{p.x+=(h??0)*dt},
    live:(_,h,from)=>{handed.push(from?.x);x=(from?.x??x)+(h??0);return {x}},
  })
  input.setMode('practice')
  motion.hold(2)
  motion.frame(0)
  const spot=motion.frame(100)!.x
  assert.ok(spot>10)
  input.submit('trial')

  // 房间已就绪，但结算状态还没接上时不能提交。
  input.setMode('live')
  assert.equal(input.canAct(),false)
  const play=createPlay()
  play.connect(true)
  input.attach(play)
  assert.equal(motion.frame(120)!.x,spot+2,'按住的方向和试玩位置应接着走')
  motion.frame(140)
  assert.deepEqual(handed,[spot,undefined],'试玩位置只交接一次')
  // 试玩里起手的动作补一次 begin 才能提交。
  assert.equal(play.submit(),false)
  play.begin()
  assert.equal(play.submit(),true)
  input.submit('live')
  assert.deepEqual(sent,['live'])
})
test('a single notice queue ignores duplicates, expired timers and old hints',()=>{
  const p=createPlay()
  p.notify('earned',100,'one')
  const m=p.message!
  p.notify('repeated',200,'one')
  p.notify('second')
  p.explain('needs connection')
  p.connect(true)
  assert.equal(p.hint,undefined)
  p.dismiss(m)
  p.dismiss(m)
  assert.equal(p.message?.text,'second')
  p.dismiss(p.message!)
  assert.equal(p.message,undefined)
  assert.deepEqual([0,1,2,3,4,1000].map(retryDelay),[1200,2400,4800,9600,15000,15000])
})
