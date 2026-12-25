import { dirname, join } from 'node:path'
import { constants, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, fstatSync,
  createReadStream, createWriteStream, realpathSync, readdirSync, rmSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { entry } from './desk.mjs'

export function locate(root, p) {
  if (!p || !/^\d{4,}$/.test(p.id) || p.status !== 'ready' || !p.ready)
    throw Error('仅可定位和导出已完成、可试玩的游戏。')
  const cwd = join(root, p.id)
  if (realpathSync(cwd) !== cwd) throw Error('作品目录已变更。')
  const folder = entry(cwd)
  if (!folder) throw Error('缺少网页入口。')
  const dir = join(cwd, folder)
  if (lstatSync(join(dir, 'index.html')).nlink !== 1) throw Error('网页入口不是独立文件。')
  return { id: p.id, dir, entry: join(dir, 'index.html') }
}

const asset = /\.(?:html?|css|m?js|json|wasm|png|jpe?g|svg|webp|gif|avif|bmp|ico|glb|gltf|bin|ktx2|hdr|obj|mtl|mp3|audio|ogg|wav|m4a|webm|mp4|woff2?|ttf|otf|atlas|frag|vert|glsl|data)$/i
export async function exportGame(game, dest, verify) {
  for (const path of [dirname(dest), dest]) {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 })
    const s = lstatSync(path)
    if (!s.isDirectory() || s.mode & 0o077 || realpathSync(path) !== path) throw Error('导出目录不安全。')
  }
  const out = mkdtempSync(join(dest, game.id + '-'))
  let files = 0, skipped = 0
  async function copy(src, target) {
    if (realpathSync(src) !== src) throw Error('源目录已变更。')
    for (const name of readdirSync(src)) {
      if (/^(?:\.|reference(?:[-.]|$)|node_modules$|package(?:-lock)?\.json$|.*\.config\.|(?:secrets?|credentials?|tokens?|auth)(?:[.-]|$))/i.test(name) ||
          /[\\:\p{Cc}]/u.test(name)) {
        skipped++
        continue
      }
      const path = join(src, name), to = join(target, name)
      const info = lstatSync(path)
      if (info.isSymbolicLink()) throw Error('拒绝导出符号链接。')
      if (info.isDirectory()) {
        mkdirSync(to, { mode: 0o700 })
        await copy(path, to)
      } else if (info.isFile() && asset.test(name)) {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const s = fstatSync(fd)
          if (!s.isFile() || s.nlink !== 1 || s.ino !== info.ino || s.dev !== info.dev || realpathSync(path) !== path)
            throw Error('拒绝导出链接或已变更的文件。')
          await pipeline(
            createReadStream(path, { fd, autoClose: false }),
            createWriteStream(to, { flags: 'wx', mode: 0o600 }),
          )
          const end = fstatSync(fd)
          if (end.size !== s.size || end.ctimeMs !== s.ctimeMs) throw Error('导出时源文件发生变化。')
          files++
        } finally {
          closeSync(fd)
        }
      } else skipped++
    }
  }
  try {
    await copy(game.dir, out)
    if (!lstatSync(join(out, 'index.html')).size) throw Error('导出入口已变更。')
    await verify()
    return { id: game.id, dir: out, entry: join(out, 'index.html'), files, skipped }
  } catch (error) {
    rmSync(out, { recursive: true, force: true })
    throw error
  }
}
