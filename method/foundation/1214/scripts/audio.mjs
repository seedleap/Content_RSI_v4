import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'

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

async function generate(request) {
  if (!request) throw new Error('请运行 pnpm -s audio "描述想要的声音"')
  // 每次调用单独保存原件和剪辑后的 WAV。
  const studio = mkdtempSync(join(folder('.tmp'), 'audio-'))
  const out = join(studio, 'out')
  mkdirSync(out)
  // Sound 依赖本机插件配置。保留 Codex 的配置目录，不传入作品或发布账号的环境变量。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|ComSpec|PATHEXT|USERPROFILE|LOCALAPPDATA|APPDATA|CODEX_HOME|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)))
  // 没有内置下载工具时，Sound 需要在工作目录里联网取回生成的文件。
  const child = spawn('codex', [
    '-a', 'never', '-c', 'project_doc_max_bytes=0', '-c', 'sandbox_workspace_write.network_access=true',
    '--disable', 'memories', 'exec', '--no-subagents', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--ephemeral', '-',
  ], { cwd: studio, env })
  child.stdin.on('error', () => {})
  child.stdin.end(brief + '\n\n' + request)
  // 正常输出只有最终答复。诊断流可能很长，只摘启动错误，不转发工具日志。
  let problem = ''
  const privateLine = /:\/\/|\.dat\b|task[_ -]?id\b|token|password|api[_ -]?key|bearer|sk-/i
  createInterface({input:child.stderr}).on('line', line => {
    if (/^error[: ]/i.test(line) && !privateLine.test(line)) problem = line.slice(0, 240)
  })
  createInterface({input:child.stdout}).on('line', line => {
    if (line && !privateLine.test(line)) console.log(line)
  })
  const [status, signal] = await once(child, 'close')
  if (status !== 0) throw new Error('Codex 音频生成未完成，' + (problem || signal || '退出码 ' + status))

  if (!lstatSync(out).isDirectory()) throw new Error('音频输出目录无效')
  const files = readdirSync(out).filter(name => {
    const file = lstatSync(join(out, name))
    return file.isFile() && file.size > 0 && /\.wav$/i.test(name)
  })
  if (!files.length) throw new Error('Codex 没有导出可用的 WAV 文件')

  // 从 WAV 一次编码，保留原声道。整批成功后再移入游戏。
  const batch = mkdtempSync(join(studio, 'set-'))
  const dest = join('public/assets/audio', basename(batch))
  const tracks = []
  try {
    for (const name of files) {
      const source = join(out, name)
      const track = name.replace(/\.wav$/i, '.mp3')
      const result = spawnSync('ffmpeg', [
        '-nostdin', '-v', 'error', '-n', '-xerror', '-abort_on', 'empty_output', '-f', 'wav', '-i', source,
        '-map', '0:a:0', '-map_metadata', '-1', '-ar', '48000', '-codec:a', 'libmp3lame',
        '-compression_level', '0', '-b:a', '128k', join(batch, track),
      ], { env, stdio:'ignore' })
      if (result.status !== 0) {
        const reason = result.error?.code === 'ENOENT' ? '找不到 ffmpeg' : 'MP3 转码失败'
        throw new Error(reason + '，已保留 ' + source)
      }
      tracks.push(join(dest, track))
    }
    for (const path of ['public', 'public/assets', 'public/assets/audio']) folder(path)
    renameSync(batch, dest)
  } catch (error) {
    rmSync(batch, { recursive:true, force:true })
    throw error
  }
  for (const track of tracks) console.log(track)
}

try {
  await generate(process.argv.slice(2).join(' ').trim())
} catch (error) {
  console.error(error.syscall === 'spawn codex' && error.code === 'ENOENT' ? '找不到 codex 命令行' : error.message)
  process.exitCode = 1
}
