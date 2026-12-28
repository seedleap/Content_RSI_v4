// The way round a review the workshop browser cannot play: yt-dlp saves it as a local video.
// It runs inside the broker with the cookies the site gave the workshop browser, guest or
// logged in, so neither the caller nor a production session ever handles them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../workshop/runtime.ts'
import { reviewBrowserEnv } from './cdp.ts'

export type Cookie = {name:string, value:string, domain:string, path:string, secure:boolean, httpOnly:boolean, expires:number}
export type Download = {file:string, title?:string, duration?:number, author?:string, description?:string}

// Netscape format, the one yt-dlp reads. A session cookie has expiry 0.
export const cookieFile = (cookies:Cookie[]) => '# Netscape HTTP Cookie File\n' + cookies
  .filter(c => !/[\t\r\n]/.test(c.name + c.value + c.domain + c.path))
  .map(c => (c.httpOnly ? '#HttpOnly_' : '') + [c.domain, c.domain.startsWith('.') ? 'TRUE' : 'FALSE', c.path,
    c.secure ? 'TRUE' : 'FALSE', Math.max(0, Math.floor(c.expires)), c.name, c.value].join('\t') + '\n').join('')

// The cookie file is private to this user and gone before this settles.
export async function download(url:string, cookies:Cookie[], dir:string, signal:AbortSignal):Promise<Download> {
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const temp = mkdtempSync(join(tmpdir(), 'v4-download-')), jar = join(temp, 'cookies.txt')
  let last = ''
  try {
    writeFileSync(jar, cookieFile(cookies), {mode: 0o600})
    await run('yt-dlp', ['--ignore-config', '--no-warnings', '--no-playlist', '--cookies', jar,
      // YouTube needs a JavaScript runtime, and the one running the workshop is always there.
      '--js-runtimes', 'node:' + process.execPath, '--socket-timeout', '20', '--match-filters', '!is_live',
      '-f', 'bv*+ba/b/bv*', '-S', 'res:1080,vcodec:h264', '--merge-output-format', 'mp4', '--remux-video', 'mp4',
      '--restrict-filenames', '-o', '%(extractor)s-%(id)s.%(ext)s', '--print', 'after_move:%(.{title,duration,uploader,description,filepath})j', '--', url],
    dir, signal, line => { if (line.startsWith('{')) last = line }, {env: reviewBrowserEnv(), error: () => {}, timeout: 55 * 60 * 1000})
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('没有找到 yt-dlp，请先按 README 的「下载原视频」安装')
    throw new Error((e as Error).message.replace(/[;,.]?\s*please report this issue[\s\S]*$/i, ''))
  } finally { rmSync(temp, {recursive: true, force: true}) }
  if (!last) throw new Error('没有下载到视频，可能是直播或图文')
  const {title, duration, uploader, description, filepath} = JSON.parse(last)
  return {file: filepath, title: title ?? undefined, duration: duration ?? undefined,
    ...(uploader ? {author: uploader} : {}), ...(description ? {description: String(description).slice(0, 3000)} : {})}
}
