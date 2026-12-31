import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const MAX_CONCURRENCY = 4
const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const SAFE_DIR = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}){0,2}$/
const BITRATES = new Set(['48k', '64k', '80k', '96k', '112k', '128k', '160k', '192k'])
const PRIVATE_LINE = /:\/\/|\.dat\b|task[_ -]?id\b|token|password|api[_ -]?key|bearer|sk-/i
const ENV_ALLOW = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|ComSpec|PATHEXT|USERPROFILE|LOCALAPPDATA|APPDATA|CODEX_HOME|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i
const FALLBACK_HINT = '请勿继续重试，直接降级保留现有音效或改用 Web Audio（game.audioContext()）合成音效，照常交付（不阻塞验收）。'
const RETRY_FALLBACK_HINT = '若工具持续不可用请勿反复重试，直接降级保留现有音效或改用 Web Audio（game.audioContext()）合成音效后照常交付。'
const FAILURE_RULES = [
  {
    kind: 'quota',
    unavailable: true,
    label: 'Codex 额度已用完或触发限流',
    pattern: /usage limit|rate.?limit|limit (?:reached|exceeded|will reset)|(?:hit|reached) your .{0,48}limit|quota|credit balance|insufficient credits|resource_exhausted|\b(?:http|status|error)[ :]*429\b|too many requests|限额|额度/i,
  },
  {
    kind: 'auth',
    unavailable: true,
    label: 'Codex 登录或授权失效',
    pattern: /(?:requires|run) \/login|not logged in|sign in again|login required|invalid api key|authentication_error|permission_error|oauth token|refresh token|(?:api error|status|http)[ :(]*40[13]\b|(?:account|organization) (?:has been|is) (?:disabled|suspended)|未登录|登录失效|授权失效/i,
  },
  {
    kind: 'plugin',
    unavailable: true,
    label: 'Codex Sound 插件不可用',
    pattern: /(?:sound|audiogen|generate[_-]audio).{0,60}(?:unavailable|not available|missing|not installed|not connected|disabled|not enabled|not configured|unknown tool|not found|cannot access|no access|未安装|不可用|未启用|未连接)|(?:unavailable|missing|not installed|unknown tool).{0,40}(?:sound|audiogen|generate[_-]audio)|sound 插件不可用|音频插件不可用/i,
  },
  {
    kind: 'network',
    unavailable: true,
    label: '网络或上游音频服务暂不可用',
    pattern: /overloaded|(?:api error|status|http)[ :(]*5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out|connection (?:refused|reset|failed|closed|error)|unable to connect|stream disconnected|error sending request|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|SSL_ERROR_SYSCALL)\b/i,
  },
  {
    kind: 'blocked',
    unavailable: false,
    label: '内容被 Sound 策略拦截',
    pattern: /moderation_blocked|content_policy_violation|sound blocked this clip/i,
  },
]

function classifyFailure(text) {
  for (const rule of FAILURE_RULES) {
    if (rule.pattern.test(text)) return rule
  }
  return undefined
}

function makeFailure(message, unavailableReason) {
  const error = new Error(message)
  if (unavailableReason) {
    error.unavailable = true
    error.unavailableReason = unavailableReason
  }
  return error
}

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

function ensureTree(path) {
  const parts = path.split('/').filter(Boolean)
  let cur = ''
  for (const part of parts) {
    cur = cur ? cur + '/' + part : part
    folder(cur)
  }
  return cur
}

function parseClock(h, m, s) {
  return Number(h) * 3600 + Number(m) * 60 + Number(s)
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + 'B'
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + 'KB'
  return (bytes / 1048576).toFixed(2) + 'MB'
}

function parseVolume(stderr) {
  let mean, peak
  for (const line of stderr.split(/\r?\n/)) {
    const mv = line.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i)
    if (mv) mean = Number(mv[1])
    const pv = line.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i)
    if (pv) peak = Number(pv[1])
  }
  return { mean, peak }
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

async function runFfmpeg(args, env, source) {
  const child = spawn('ffmpeg', args, { env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    if (stderr.length < 65536) stderr += chunk
  })
  let status, signal
  try {
    ;[status, signal] = await once(child, 'close')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw makeFailure('找不到 ffmpeg，音频转码不可用，已保留 ' + source + '。' + FALLBACK_HINT, '找不到 ffmpeg')
    }
    throw new Error('MP3 转码失败，已保留 ' + source)
  }
  if (status !== 0 || signal) {
    const empty = /Output file is empty/i.test(stderr) ? '（音频全静音或输出为空）' : ''
    throw new Error('MP3 转码失败' + empty + '，已保留 ' + source)
  }
  return stderr
}

async function encode(source, target, env, opts = {}) {
  const pre = []
  if (opts.trimLead) pre.push('silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB')
  if (opts.maxDuration !== undefined) pre.push('atrim=end=' + opts.maxDuration, 'asetpts=PTS-STARTPTS')
  const chArgs = opts.channels === 'mono' ? ['-ac', '1'] : opts.channels === 'stereo' ? ['-ac', '2'] : []
  if (opts.loudness !== undefined) {
    const probeStderr = await runFfmpeg([
      '-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-f', 'wav', '-i', source,
      '-map', '0:a:0', '-af', [...pre, 'volumedetect'].join(','), ...chArgs, '-f', 'null', '-',
    ], env, source)
    const { mean, peak } = parseVolume(probeStderr)
    if (mean !== undefined && peak !== undefined && peak > -80) {
      const gain = Math.max(-24, Math.min(24, Math.min(opts.loudness - mean, -1.5 - peak)))
      if (Math.abs(gain) >= 0.1) pre.push('volume=' + gain.toFixed(2) + 'dB')
    }
  }
  const filters = [...pre, 'volumedetect', 'silencedetect=noise=-50dB:d=0.02'].join(',')
  const stderr = await runFfmpeg([
    '-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-n', '-xerror', '-abort_on', 'empty_output',
    '-f', 'wav', '-i', source, '-map', '0:a:0', '-map_metadata', '-1', '-af', filters,
    ...chArgs, '-ar', '48000', '-codec:a', 'libmp3lame', '-compression_level', '0', '-b:a', opts.bitrate || '128k', target,
  ], env, source)
  const bytes = statSync(target).size
  return { report: parseReport(stderr, bytes), bytes }
}

async function generateOne(request, options, commit) {
  // 每次调用单独保存原件和剪辑后的 WAV。
  const studio = mkdtempSync(join(folder('.tmp'), 'audio-'))
  const out = join(studio, 'out')
  mkdirSync(out)
  // Sound 依赖本机插件配置。保留 Codex 的配置目录，不传入作品或发布账号的环境变量。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ENV_ALLOW.test(key)))
  // 没有内置下载工具时，Sound 需要在工作目录里联网取回生成的文件；显式锁定模型、推理强度与普通档位，不继承本机全局配置。
  const model = process.env.LP_AUDIO_MODEL?.trim() || 'gpt-6.3-astra'
  const effort = process.env.LP_AUDIO_EFFORT?.trim() || 'high'
  const child = spawn('codex', [
    '-a', 'never', '-c', 'project_doc_max_bytes=0', '-c', 'sandbox_workspace_write.network_access=true',
    '--disable', 'memories', 'exec', '-m', model, '--effort', effort, '--service-tier', 'default', '--no-subagents', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--ephemeral', '-',
  ], { cwd: studio, env })
  child.stdin.on('error', () => {})
  child.stdin.end(brief + '\n\n' + request)
  // 正常输出只有最终答复。诊断流可能很长，只摘安全报错；原文仅在内存用于故障归类，不打印敏感行。
  let problem = ''
  let matchedProblem = ''
  let rawDiag = ''
  const recordDiag = line => {
    if (rawDiag.length < 65536) rawDiag += line + '\n'
  }
  const summary = []
  createInterface({ input: child.stderr }).on('line', line => {
    recordDiag(line)
    if (PRIVATE_LINE.test(line)) return
    if (/^error[: ]/i.test(line)) problem = line.slice(0, 240)
    else if (!matchedProblem && classifyFailure(line)) matchedProblem = line.slice(0, 240)
  })
  createInterface({ input: child.stdout }).on('line', line => {
    recordDiag(line)
    if (line && !PRIVATE_LINE.test(line)) summary.push(line)
  })
  let status, signal
  try {
    ;[status, signal] = await once(child, 'close')
  } catch (error) {
    if (error?.code === 'ENOENT') throw makeFailure('找不到 codex 命令行，音频生成不可用。' + FALLBACK_HINT, '找不到 codex 命令行')
    throw error
  }
  if (status !== 0) {
    const diagnosed = classifyFailure(rawDiag)
    const detail = problem || matchedProblem || summary.at(-1)?.slice(0, 200) || ''
    const suffix = detail || signal || ('退出码 ' + status)
    if (diagnosed?.unavailable) {
      throw makeFailure(
        'Codex 音频生成未完成（' + diagnosed.label + '，当前工具不可用' + (detail ? '：' + detail : '，' + suffix) + '）。' + FALLBACK_HINT,
        diagnosed.label,
      )
    }
    if (diagnosed?.kind === 'blocked') {
      throw new Error('Codex 音频生成未完成（' + diagnosed.label + (detail ? '：' + detail : '，' + suffix) + '）。请不要原样重试同一请求，调整描述或直接降级改用现有音效 / Web Audio（game.audioContext()）')
    }
    throw new Error('Codex 音频生成未完成，' + suffix + '。' + RETRY_FALLBACK_HINT)
  }

  if (!lstatSync(out).isDirectory()) throw new Error('音频输出目录无效')
  const files = readdirSync(out).sort().filter(name => {
    const file = lstatSync(join(out, name))
    return file.isFile() && file.size > 0 && /\.wav$/i.test(name)
  })
  if (!files.length) {
    const diagnosed = classifyFailure(rawDiag)
    const note = summary.join(' ').replace(/\s+/g, ' ').trim().slice(0, 240)
    if (diagnosed?.unavailable) {
      throw makeFailure(
        'Codex 没有导出可用的 WAV 文件（' + diagnosed.label + '，当前工具不可用' + (note ? '：' + note : '') + '）。' + FALLBACK_HINT,
        diagnosed.label,
      )
    }
    if (diagnosed?.kind === 'blocked') {
      throw new Error('Codex 没有导出可用的 WAV 文件（' + diagnosed.label + (note ? '：' + note : '') + '）。请不要原样重试同一请求，调整描述或直接降级改用现有音效 / Web Audio（game.audioContext()）')
    }
    throw new Error('Codex 没有导出可用的 WAV 文件' + (note ? '（' + note + '）' : '') + '。' + RETRY_FALLBACK_HINT)
  }

  // 从 WAV 一次编码（或按需拉齐响度）并附带体检摘要。整批成功后再移入游戏。
  const staged = mkdtempSync(join(studio, 'set-'))
  const encoded = []
  const seenTracks = new Set()
  const exportedStems = new Set()
  const clipMax = new Map((options.clips || []).filter(c => c.maxDuration !== undefined).map(c => [c.file.toLowerCase(), c.maxDuration]))
  let totalBytes = 0
  try {
    for (const name of files) {
      const source = join(out, name)
      const stem = name.replace(/\.wav$/i, '')
      const track = stem + '.mp3'
      const key = stem.toLowerCase()
      if (seenTracks.has(key)) throw new Error('同批存在重名音频 ' + track)
      seenTracks.add(key)
      exportedStems.add(key)
      const maxDuration = clipMax.has(key) ? clipMax.get(key) : options.maxDuration
      const { report, bytes } = await encode(source, join(staged, track), env, { ...options, maxDuration })
      totalBytes += bytes
      encoded.push({ track, report })
    }
    const tracks = commit(staged, encoded)
    const missing = (options.clips || [])
      .filter(c => !exportedStems.has(c.file.toLowerCase()))
      .map(c => c.file + '.mp3')
    return { summary, tracks, missing, count: encoded.length, bytes: totalBytes }
  } catch (error) {
    rmSync(staged, { recursive: true, force: true })
    throw error
  }
}

function parseDir(raw, label) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !SAFE_DIR.test(raw)) {
    throw new Error(label + ' 的 dir 只允许 1~3 层字母/数字/-/_ 相对目录，不能含 .. 或前导斜杠：' + String(raw))
  }
  return raw
}

function parseChannels(raw, label) {
  if (raw === undefined) return undefined
  if (raw !== 'mono' && raw !== 'stereo') {
    throw new Error(label + ' 的 channels 只允许 mono 或 stereo')
  }
  return raw
}

function parseBitrate(raw, label) {
  if (raw === undefined) return undefined
  const text = typeof raw === 'number' && Number.isInteger(raw) ? raw + 'k' : raw
  if (typeof text !== 'string' || !BITRATES.has(text)) {
    throw new Error(label + ' 的 bitrate 只允许 48k、64k、80k、96k、112k、128k、160k 或 192k')
  }
  return text
}

function parseTrimLead(raw, label) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'boolean') throw new Error(label + ' 的 trimLead 必须是布尔值')
  return raw
}

function parseLoudness(raw, label) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < -30 || raw > -6) {
    throw new Error(label + ' 的 loudness 必须是 -30 到 -6 之间的数字（dB）')
  }
  return raw
}

function parseDurationHint(raw, label) {
  if (raw === undefined) return undefined
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0 || raw > 600) {
      throw new Error(label + ' 的 duration 秒数必须在 0 到 600 之间')
    }
    return raw + 's'
  }
  if (typeof raw === 'string' && raw.trim() && raw.trim().length <= 64) return raw.trim()
  throw new Error(label + ' 的 duration 必须是非空时长说明或正数秒')
}

function parseMaxDuration(raw, label) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 600) {
    throw new Error(label + ' 的 maxDuration 必须是 0 到 600 之间的正数秒')
  }
  return raw
}

function parseClips(raw, label) {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.length) throw new Error(label + ' 的 clips 必须是非空数组')
  const seen = new Set()
  return raw.map((clip, i) => {
    const clipLabel = label + ' 第 ' + (i + 1) + ' 条 clip'
    if (!clip || typeof clip !== 'object' || Array.isArray(clip)) {
      throw new Error(clipLabel + ' 必须是对象，包含 file 和 desc')
    }
    if (typeof clip.file !== 'string' || !clip.file.trim()) {
      throw new Error(clipLabel + ' 缺少非空 file')
    }
    const stem = clip.file.trim().replace(/\.(wav|mp3)$/i, '')
    if (!SAFE_NAME.test(stem)) {
      throw new Error(clipLabel + ' 的 file 只允许字母、数字、- 和 _：' + clip.file)
    }
    const key = stem.toLowerCase()
    if (seen.has(key)) throw new Error(label + ' 中存在重复的 clip 文件名：' + stem)
    seen.add(key)
    if (typeof clip.desc !== 'string' || !clip.desc.trim()) {
      throw new Error(clipLabel + ' 缺少非空 desc')
    }
    if (clip.loop !== undefined && typeof clip.loop !== 'boolean') {
      throw new Error(clipLabel + ' 的 loop 必须是布尔值')
    }
    return {
      file: stem,
      desc: clip.desc.trim(),
      duration: parseDurationHint(clip.duration, clipLabel),
      maxDuration: parseMaxDuration(clip.maxDuration, clipLabel),
      loop: clip.loop,
    }
  })
}

function buildRequest(style, item) {
  const parts = []
  if (style) parts.push(style)
  if (item.prompt) parts.push(item.prompt)
  const hints = []
  if (item.channels) hints.push('Channels: ' + item.channels + '.')
  if (item.duration) hints.push('Target duration: ' + item.duration + '.')
  if (item.maxDuration !== undefined) hints.push('Maximum duration: ' + item.maxDuration + 's.')
  if (item.trimLead) hints.push('Keep attacks tight with no dead leading silence.')
  if (hints.length) parts.push(hints.join(' '))
  if (item.clips?.length) {
    const lines = item.clips.map(c => {
      const meta = [
        c.duration,
        c.maxDuration !== undefined && 'max ' + c.maxDuration + 's',
        c.loop === true ? 'seamless loop' : c.loop === false ? 'one-shot' : undefined,
      ].filter(Boolean).join(', ')
      return '- ' + c.file + '.wav' + (meta ? ' (' + meta + ')' : '') + ': ' + c.desc
    })
    parts.push('Export exact PCM WAV filenames in out/:\n' + lines.join('\n'))
  }
  return parts.join('\n\n')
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
  const defaults = {
    dir: parseDir(data.dir, '清单顶层'),
    channels: parseChannels(data.channels, '清单顶层'),
    bitrate: parseBitrate(data.bitrate, '清单顶层'),
    trimLead: parseTrimLead(data.trimLead, '清单顶层'),
    loudness: parseLoudness(data.loudness, '清单顶层'),
    duration: parseDurationHint(data.duration, '清单顶层'),
    maxDuration: parseMaxDuration(data.maxDuration, '清单顶层'),
  }
  if (!Array.isArray(data.batches) || !data.batches.length) {
    throw new Error('清单需要非空 batches 数组，每项包含 prompt 或 clips（可选 name）')
  }
  const seenNames = new Set()
  const batches = data.batches.map((item, i) => {
    const label = '清单第 ' + (i + 1) + ' 批'
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(label + ' 必须是对象')
    }
    let name
    if (item.name !== undefined) {
      if (typeof item.name !== 'string' || !SAFE_NAME.test(item.name)) {
        throw new Error('批次名称只允许字母、数字、- 和 _，且不能含路径分隔符：' + String(item.name))
      }
      const key = item.name.toLowerCase()
      if (seenNames.has(key)) throw new Error('清单中存在重复的批次名称：' + item.name)
      seenNames.add(key)
      name = item.name
    }
    if (item.prompt !== undefined && typeof item.prompt !== 'string') {
      throw new Error(label + ' 的 prompt 必须是字符串')
    }
    const prompt = (item.prompt || '').trim()
    const clips = parseClips(item.clips, label)
    if (!prompt && !clips) throw new Error(label + ' 至少需要非空 prompt 或 clips')
    return {
      name,
      dir: parseDir(item.dir, label),
      channels: parseChannels(item.channels, label) ?? defaults.channels,
      bitrate: parseBitrate(item.bitrate, label) ?? defaults.bitrate,
      trimLead: parseTrimLead(item.trimLead, label) ?? defaults.trimLead ?? false,
      loudness: parseLoudness(item.loudness, label) ?? defaults.loudness,
      duration: parseDurationHint(item.duration, label) ?? defaults.duration,
      maxDuration: parseMaxDuration(item.maxDuration, label) ?? defaults.maxDuration,
      prompt,
      clips,
    }
  })
  return { style, dir: defaults.dir, batches }
}

async function runSingle(request) {
  const result = await generateOne(request, {}, (staged, encoded) => {
    ensureTree('public/assets/audio')
    const dest = join('public/assets/audio', basename(staged))
    renameSync(staged, dest)
    return encoded.map(({ track, report }) => join(dest, track) + '\t' + report)
  })
  for (const line of result.summary) console.log(line)
  for (const line of result.tracks) console.log(line)
}

async function runManifest(manifest) {
  let root = ''
  let failed = 0
  let totalFiles = 0
  let totalBytes = 0
  const committedPaths = new Set()
  const ensureRoot = () => {
    if (!root) {
      ensureTree('public/assets/audio')
      root = mkdtempSync(join('public/assets/audio', 'set-'))
    }
    return root
  }
  let cursor = 0
  let abortedReason = ''
  const worker = async () => {
    while (cursor < manifest.batches.length && !abortedReason) {
      const index = cursor++
      const item = manifest.batches[index]
      const label = item.name || item.dir || '#' + (index + 1)
      const request = buildRequest(manifest.style, item)
      try {
        const res = await generateOne(request, item, (staged, encoded) => {
          let targetDir
          if (item.dir) targetDir = join('public/assets/audio', item.dir)
          else if (manifest.dir) targetDir = item.name ? join('public/assets/audio', manifest.dir, item.name) : join('public/assets/audio', manifest.dir)
          else targetDir = item.name ? join(ensureRoot(), item.name) : ensureRoot()

          ensureTree(dirname(targetDir))
          const existing = lstatSync(targetDir, { throwIfNoEntry: false })
          if (!existing) {
            for (const { track } of encoded) {
              const outPath = join(targetDir, track)
              if (committedPaths.has(outPath.toLowerCase())) throw new Error('批内存在同名音频文件 ' + outPath)
            }
            renameSync(staged, targetDir)
            for (const { track } of encoded) committedPaths.add(join(targetDir, track).toLowerCase())
            return encoded.map(({ track, report }) => join(targetDir, track) + '\t' + report)
          }
          if (!existing.isDirectory()) throw new Error('目标路径不是目录 ' + targetDir)
          for (const { track } of encoded) {
            const outPath = join(targetDir, track)
            if (committedPaths.has(outPath.toLowerCase()) || lstatSync(outPath, { throwIfNoEntry: false })) {
              throw new Error('目标目录已存在同名音频文件 ' + outPath)
            }
          }
          for (const { track } of encoded) {
            const outPath = join(targetDir, track)
            committedPaths.add(outPath.toLowerCase())
            renameSync(join(staged, track), outPath)
          }
          rmSync(staged, { recursive: true, force: true })
          return encoded.map(({ track, report }) => join(targetDir, track) + '\t' + report)
        })
        totalFiles += res.count
        totalBytes += res.bytes
        console.log('[' + label + ']')
        for (const line of res.summary) console.log(line)
        for (const line of res.tracks) console.log(line)
        if (res.missing.length) console.log('missing: ' + res.missing.join(', '))
      } catch (error) {
        failed++
        console.error('[' + label + '] ' + error.message)
        if (error?.unavailable && !abortedReason) abortedReason = error.unavailableReason || '音频生成工具不可用'
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, manifest.batches.length) }, worker))
  const skipped = abortedReason ? manifest.batches.length - cursor : 0
  if (totalFiles > 0) console.log('total: ' + totalFiles + ' files, ' + formatSize(totalBytes))
  if (abortedReason && skipped > 0) {
    const kept = totalFiles > 0 ? '已生成的 ' + totalFiles + ' 个音频已保留，其余' : ''
    console.error('音频工具当前不可用（' + abortedReason + '），已跳过其余 ' + skipped + ' 批。' + kept + FALLBACK_HINT)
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
  console.error(error.syscall === 'spawn codex' && error.code === 'ENOENT' ? '找不到 codex 命令行，音频生成不可用。' + FALLBACK_HINT : error.message)
  process.exitCode = 1
}
