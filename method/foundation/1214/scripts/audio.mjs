import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'

const MAX_CONCURRENCY = 4
const BATCH_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const PRIVATE_LINE = /:\/\/|\.dat\b|task[_ -]?id\b|token|password|api[_ -]?key|bearer|sk-/i
const ENV_ALLOW = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|ComSpec|PATHEXT|USERPROFILE|LOCALAPPDATA|APPDATA|CODEX_HOME|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i

const brief = `Use the Sound plugin (audiogen:generate-audio) to create original game audio from the request below.
If Sound is unavailable, report that and stop. Work only in this directory and do not use other apps.
Keep originals and private continuation files here.
Export one final lossless PCM WAV per clip directly in out/ after editing or mixing. The caller encodes MP3. Do not edit game code.
Briefly describe each clip by name without extensions or explain what failed. Omit links, task IDs and private files.`

function folder(path) {
  mkdirSync(path, { recursive: true })
  if (!lstatSync(path).isDirectory()) throw new Error('需要真实目录 ' + path)
  return path
}

function parseClock(h, m, s) {
  return Number(h) * 3600 + Number(m) * 60 + Number(s)
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + 'B'
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + 'KB'
  return (bytes / 1048576).toFixed(2) + 'MB'
}

// 从同一次转码的 ffmpeg 输出中提取时长、声道、响度和开头静音，避免额外解码。
function parseReport(stderr, bytes) {
  let dur, ch, mean, peak, lead
  let leadOpen = false
  for (const line of stderr.split(/\r?\n/)) {
    const t = line.match(/\btime=(\d+):(\d+):(\d+(?:\.\d+)?)/)
    if (t) dur = parseClock(t[1], t[2], t[3])
    else if (dur === undefined) {
      const d = line.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
      if (d) dur = parseClock(d[1], d[2], d[3])
    }
    const outCh = line.match(/Audio:\s*mp3,\s*\d+\s*Hz,\s*([^,]+)/)
    if (outCh) ch = outCh[1].trim()
    else if (!ch) {
      const inCh = line.match(/Audio:[^,]+,\s*\d+\s*Hz,\s*([^,]+)/)
      if (inCh) ch = inCh[1].trim()
    }
    const mv = line.match(/mean_volume:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dB/i)
    if (mv) mean = mv[1]
    const pv = line.match(/max_volume:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dB/i)
    if (pv) peak = pv[1]
    const ss = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/)
    if (ss && lead === undefined && Number(ss[1]) <= 0.005) leadOpen = true
    const se = line.match(/silence_end:\s*(\d+(?:\.\d+)?)/)
    if (se && leadOpen) {
      lead = Number(se[1])
      leadOpen = false
    }
  }
  if (lead === undefined && leadOpen && dur !== undefined) lead = dur
  else if (lead === undefined && (mean !== undefined || peak !== undefined)) lead = 0
  return [
    dur !== undefined && dur.toFixed(2) + 's',
    ch,
    formatSize(bytes),
    mean !== undefined && 'mean=' + mean + 'dB',
    peak !== undefined && 'peak=' + peak + 'dB',
    lead !== undefined && 'lead=' + lead.toFixed(2) + 's',
  ].filter(Boolean).join(' ')
}

async function encode(source, target, env) {
  const child = spawn('ffmpeg', [
    '-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-n', '-xerror', '-abort_on', 'empty_output',
    '-f', 'wav', '-i', source, '-map', '0:a:0', '-map_metadata', '-1',
    '-af', 'volumedetect,silencedetect=noise=-50dB:d=0.02',
    '-ar', '48000', '-codec:a', 'libmp3lame', '-compression_level', '0', '-b:a', '128k', target,
  ], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    if (stderr.length < 65536) stderr += chunk
  })
  let status, signal
  try {
    ;[status, signal] = await once(child, 'close')
  } catch (error) {
    const reason = error?.code === 'ENOENT' ? '找不到 ffmpeg' : 'MP3 转码失败'
    throw new Error(reason + '，已保留 ' + source)
  }
  if (status !== 0 || signal) throw new Error('MP3 转码失败，已保留 ' + source)
  return parseReport(stderr, statSync(target).size)
}

async function generateOne(request, commit) {
  // 每次调用单独保存原件和剪辑后的 WAV。
  const studio = mkdtempSync(join(folder('.tmp'), 'audio-'))
  const out = join(studio, 'out')
  mkdirSync(out)
  // Sound 依赖本机插件配置。保留 Codex 的配置目录，不传入作品或发布账号的环境变量。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ENV_ALLOW.test(key)))
  // 没有内置下载工具时，Sound 需要在工作目录里联网取回生成的文件。
  const child = spawn('codex', [
    '-a', 'never', '-c', 'project_doc_max_bytes=0', '-c', 'sandbox_workspace_write.network_access=true',
    '--disable', 'memories', 'exec', '--no-subagents', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--ephemeral', '-',
  ], { cwd: studio, env })
  child.stdin.on('error', () => {})
  child.stdin.end(brief + '\n\n' + request)
  // 正常输出只有最终答复。诊断流可能很长，只摘启动错误，不转发工具日志。
  let problem = ''
  const summary = []
  createInterface({ input: child.stderr }).on('line', line => {
    if (/^error[: ]/i.test(line) && !PRIVATE_LINE.test(line)) problem = line.slice(0, 240)
  })
  createInterface({ input: child.stdout }).on('line', line => {
    if (line && !PRIVATE_LINE.test(line)) summary.push(line)
  })
  let status, signal
  try {
    ;[status, signal] = await once(child, 'close')
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('找不到 codex 命令行')
    throw error
  }
  if (status !== 0) throw new Error('Codex 音频生成未完成，' + (problem || signal || '退出码 ' + status))

  if (!lstatSync(out).isDirectory()) throw new Error('音频输出目录无效')
  const files = readdirSync(out).sort().filter(name => {
    const file = lstatSync(join(out, name))
    return file.isFile() && file.size > 0 && /\.wav$/i.test(name)
  })
  if (!files.length) throw new Error('Codex 没有导出可用的 WAV 文件')

  // 从 WAV 一次编码，保留原声道并附带体检摘要。整批成功后再移入游戏。
  const staged = mkdtempSync(join(studio, 'set-'))
  const encoded = []
  const seenTracks = new Set()
  try {
    for (const name of files) {
      const source = join(out, name)
      const track = name.replace(/\.wav$/i, '.mp3')
      if (seenTracks.has(track.toLowerCase())) throw new Error('同批存在重名音频 ' + track)
      seenTracks.add(track.toLowerCase())
      const report = await encode(source, join(staged, track), env)
      encoded.push({ track, report })
    }
    const tracks = commit(staged, encoded)
    return { summary, tracks }
  } catch (error) {
    rmSync(staged, { recursive: true, force: true })
    throw error
  }
}

function parseManifest(path) {
  let raw
  try {
    raw = path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error('无法读取清单文件 ' + path + '：' + error.message)
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw new Error('清单不是合法 JSON：' + error.message)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('清单顶层需要是 JSON 对象，包含 batches 数组')
  }
  if (data.style !== undefined && typeof data.style !== 'string') {
    throw new Error('清单中的 style 必须是字符串')
  }
  const style = (data.style || '').trim()
  if (!Array.isArray(data.batches) || !data.batches.length) {
    throw new Error('清单需要非空 batches 数组，每项包含 prompt（可选 name）')
  }
  const seenNames = new Set()
  const batches = data.batches.map((item, i) => {
    if (!item || typeof item !== 'object' || typeof item.prompt !== 'string' || !item.prompt.trim()) {
      throw new Error('清单第 ' + (i + 1) + ' 批缺少非空 prompt')
    }
    let name
    if (item.name !== undefined) {
      if (typeof item.name !== 'string' || !BATCH_NAME.test(item.name)) {
        throw new Error('批次名称只允许字母、数字、- 和 _，且不能含路径分隔符：' + String(item.name))
      }
      const key = item.name.toLowerCase()
      if (seenNames.has(key)) throw new Error('清单中存在重复的批次名称：' + item.name)
      seenNames.add(key)
      name = item.name
    }
    return { name, prompt: item.prompt.trim() }
  })
  return { style, batches }
}

async function runSingle(request) {
  const result = await generateOne(request, (staged, encoded) => {
    for (const path of ['public', 'public/assets', 'public/assets/audio']) folder(path)
    const dest = join('public/assets/audio', basename(staged))
    renameSync(staged, dest)
    return encoded.map(({ track, report }) => join(dest, track) + '\t' + report)
  })
  for (const line of result.summary) console.log(line)
  for (const line of result.tracks) console.log(line)
}

async function runManifest(manifest) {
  const results = new Array(manifest.batches.length)
  let root = ''
  const committedNames = new Set()
  const ensureRoot = () => {
    if (!root) {
      for (const path of ['public', 'public/assets', 'public/assets/audio']) folder(path)
      root = mkdtempSync(join('public/assets/audio', 'set-'))
    }
    return root
  }
  let cursor = 0
  const worker = async () => {
    while (cursor < manifest.batches.length) {
      const index = cursor++
      const item = manifest.batches[index]
      const label = item.name || '#' + (index + 1)
      const request = manifest.style ? manifest.style + '\n\n' + item.prompt : item.prompt
      try {
        const res = await generateOne(request, (staged, encoded) => {
          const base = ensureRoot()
          if (item.name) {
            const targetDir = join(base, item.name)
            renameSync(staged, targetDir)
            return encoded.map(({ track, report }) => join(targetDir, track) + '\t' + report)
          }
          for (const { track } of encoded) {
            if (committedNames.has(track.toLowerCase()) || lstatSync(join(base, track), { throwIfNoEntry: false })) {
              throw new Error('批内存在同名音频文件 ' + track)
            }
          }
          for (const { track } of encoded) {
            committedNames.add(track.toLowerCase())
            renameSync(join(staged, track), join(base, track))
          }
          rmSync(staged, { recursive: true, force: true })
          return encoded.map(({ track, report }) => join(base, track) + '\t' + report)
        })
        results[index] = { ok: true, label, ...res }
      } catch (error) {
        results[index] = { ok: false, label, error: error.message }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, manifest.batches.length) }, worker))
  let failed = 0
  for (const res of results) {
    if (res.ok) {
      console.log('[' + res.label + ']')
      for (const line of res.summary) console.log(line)
      for (const line of res.tracks) console.log(line)
    } else {
      failed++
      console.error('[' + res.label + '] ' + res.error)
    }
  }
  if (failed) process.exitCode = 1
}

try {
  const args = process.argv.slice(2)
  if (args[0] === '--file') {
    if (!args[1]) throw new Error('请指定清单文件，例如 pnpm -s audio --file audio.json')
    if (args.length > 2) throw new Error('使用 --file 时不要再附带其他参数')
    await runManifest(parseManifest(args[1]))
  } else {
    const request = args.join(' ').trim()
    if (!request) throw new Error('请运行 pnpm -s audio "描述想要的声音" 或 pnpm -s audio --file <清单.json>')
    await runSingle(request)
  }
} catch (error) {
  console.error(error.syscall === 'spawn codex' && error.code === 'ENOENT' ? '找不到 codex 命令行' : error.message)
  process.exitCode = 1
}
