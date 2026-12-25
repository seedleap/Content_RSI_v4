import { execFile } from 'node:child_process'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { recordSubdir } from './claude-turn.mjs'

const here = fileURLToPath(import.meta.url)
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const project = (cwd) => cwd.replace(/[^a-z0-9]/gi, '-')
const run = promisify(execFile)

// Only the official offline history operation runs in the helper. Give it one
// private project, no account environment, and no access to a shared settings file.
if (process.argv[1] === here) {
  const { forkSession } = await import('@anthropic-ai/claude-agent-sdk')
  const { sessionId } = await forkSession(process.argv[2], { dir: process.argv[3] })
  process.stdout.write(sessionId)
}

export async function forkClaude(job, slot, home) {
  const { cwd, data, forkOf: source } = job
  const parent = source.session.sessionId
  if (
    !uuid.test(parent) ||
    !/^\d+$/.test(String(slot?.internalSlot)) ||
    String(slot.id) !== String(source.session.slotId) ||
    (source.session.internalSlot != null && slot.internalSlot !== source.session.internalSlot) ||
    dirname(source.cwd) !== dirname(cwd) ||
    source.cwd === cwd
  )
    throw new Error('无法核对原版 Claude 会话。')
  const projects = join(await realpath(home), '.claude-slot' + slot.internalSlot, 'projects')
  const original = join(projects, project(source.cwd), parent + '.jsonl')
  const output = join(projects, project(cwd))
  const temp = await mkdtemp(join(data, 'fork-'))
  try {
    const st = await lstat(original)
    if (!st.isFile() || st.nlink !== 1 || !st.size || (await realpath(original)) !== original)
      throw new Error('invalid history')
    const stage = join(temp, 'projects', project(source.cwd))
    await mkdir(stage, { recursive: true, mode: 0o700 })
    await copyFile(
      original,
      join(stage, parent + '.jsonl'),
      constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
    )
    const { stdout } = await run(process.execPath, [here, parent, source.cwd], {
      cwd: temp,
      env: { HOME: temp, CLAUDE_CONFIG_DIR: temp },
      signal: job.signal,
      timeout: 120000,
    })
    const id = stdout.trim()
    if (!uuid.test(id) || id === parent) throw new Error('invalid fork id')

    // Keep every native message intact. Only the record's working directory
    // belongs to the new project. Do not reuse file history or parent hooks.
    const staged = join(temp, 'child.jsonl')
    const out = await open(staged, 'wx', 0o600)
    let user = false,
      assistant = false
    try {
      // readline consumes input immediately. Attach its iterator before yielding.
      const lines = createInterface({
        input: createReadStream(join(stage, id + '.jsonl')),
        crlfDelay: Infinity,
      })
      for await (const line of lines) {
        if (!line) continue
        const record = JSON.parse(line)
        const subdir = recordSubdir(source.cwd, record.cwd)
        if (subdir !== null) record.cwd = join(cwd, subdir)
        if (record.type === 'user' || record.type === 'assistant') {
          if (record.sessionId !== id) throw new Error('foreign session')
          if (subdir === null || recordSubdir(cwd, record.cwd) !== subdir)
            throw new Error('foreign directory')
          if (record.type === 'user') user = true
          else if (user) assistant = true
        }
        await out.writeFile(JSON.stringify(record) + '\n')
      }
    } finally {
      await out.close()
    }
    if (!assistant) throw new Error('missing conversation')
    const latest = await lstat(original)
    if (latest.ino !== st.ino || latest.size !== st.size || latest.mtimeMs !== st.mtimeMs)
      throw new Error('source changed')
    job.signal.throwIfAborted()
    await mkdir(output, { recursive: true, mode: 0o700 })
    if ((await realpath(output)) !== output) throw new Error('foreign directory')
    await copyFile(staged, join(output, id + '.jsonl'), constants.COPYFILE_EXCL)
    return { slotId: slot.id, internalSlot: slot.internalSlot, sessionId: id, established: true }
  } catch (err) {
    if (err.message === 'foreign directory')
      throw new Error('无法建立 Claude 原生分支。会话目录不属于本项目或含有链接，未发送消息。')
    throw new Error('无法建立 Claude 原生分支。请检查原会话是否完整、可用。未发送消息。')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
