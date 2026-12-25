import { chromium } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const target = join(homedir(), 'Desktop', 'Playdesk.app')
if (existsSync(target)) throw Error('桌面已存在 Playdesk.app，已保留原文件。')
const temp = mkdtempSync(join(tmpdir(), 'playdesk-launcher-'))
const icons = join(temp, 'Playdesk.iconset')
mkdirSync(icons)
const shellQuote = (s) => "'" + s.replaceAll("'", "'\\''") + "'"
const cmd =
  'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec ' +
  shellQuote(process.execPath) +
  ' ' +
  shellQuote(join(import.meta.dirname, 'launch.mjs'))
const script =
  'on run\ntry\ndo shell script ' +
  JSON.stringify(cmd) +
  '\non error errText\ndisplay alert "Playdesk" message errText\nend try\nend run'

try {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    const symbol = readFileSync(join(import.meta.dirname, 'public', 'mark.svg'), 'utf8')
      .replace('#5843ed', '#fff')
      .replace('fill="#fff" d="M10 13', 'fill="#503adc" d="M10 13')
    await page.setContent(
      '<style>*{margin:0}body{width:100vw;height:100vh;display:grid;place-items:center}div{display:grid;place-items:center;width:83vw;height:83vh;background:linear-gradient(160deg,#917bff,#5a44eb 55%,#4731c9);border-radius:23%;box-shadow:0 3vh 4vh #25164c38,inset 0 1vh .7vh #ffffff33}svg{width:68%;filter:drop-shadow(0 1.4vh 0 #3624a9)}</style><div>' +
        symbol +
        '</div>',
    )
    for (const n of [16, 32, 128, 256, 512])
      for (const scale of [1, 2]) {
        const size = n * scale
        await page.setViewportSize({ width: size, height: size })
        await page.screenshot({
          omitBackground: true,
          path: join(icons, 'icon_' + n + 'x' + n + (scale === 1 ? '' : '@2x') + '.png'),
        })
      }
  } finally {
    await browser.close()
  }
  execFileSync('/usr/bin/osacompile', ['-o', target, '-e', script])
  execFileSync('/usr/bin/iconutil', [
    '-c',
    'icns',
    icons,
    '-o',
    join(target, 'Contents', 'Resources', 'applet.icns'),
  ])
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', target])
  console.log(target)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
