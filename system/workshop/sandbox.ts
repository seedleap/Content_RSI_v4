import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { SetupError } from './runtime.ts'

// 制作会话的命令运行在 Codex 的 workspace-write 沙箱里。macOS 沙箱不允许 Chrome 注册
// MachPortRendezvous 服务，也不允许打开 IOSurface 和 GPU 设备，桌面 Chrome 和多进程模式
// 会崩溃，GPU 合成下拿不到 WebGL。Playwright 的 Chromium Headless Shell 用下面的参数
// 能在沙箱内运行，WebGL2 走 SwiftShader 软件渲染。两轮制作都用它试玩。
export const sandboxArgs = ['--single-process', '--enable-unsafe-swiftshader', '--disable-gpu']
export const sandboxNote = '沙箱内试玩只能用 Chromium Headless Shell：Playwright 启动时 executablePath 取环境变量 PLAYWRIGHT_HEADLESS_SHELL，args 加 '+
  sandboxArgs.join(' ')+'，WebGL 走软件渲染。桌面 Chrome 和多进程模式会因系统权限崩溃，不提供提权或桌面控制。npm 和 pnpm 缓存已设在当前目录的 .npm 和 .pnpm-store，请沿用。'

const missing = '找不到 Playwright 的 Chromium Headless Shell，制作会话需要它在沙箱内试玩。请在仓库根目录运行 npx playwright install chromium-headless-shell，或用 CONTENT_RSI_V4_HEADLESS_SHELL 指定其绝对路径。'
export function headlessShell() {
  const override = process.env.CONTENT_RSI_V4_HEADLESS_SHELL
  if (override !== undefined && !isAbsolute(override)) throw new SetupError(missing)
  try {
    const file:string = override || createRequire(import.meta.url)('playwright-core/lib/server/registry/index')
      .registry.findExecutable('chromium-headless-shell').executablePath()
    const path = realpathSync(file)
    if (!statSync(path).isFile()) throw Error()
    accessSync(path, constants.X_OK)
    return path
  } catch { throw new SetupError(missing) }
}

// 缓存目录名在源码排除名单里，不进封存和摘要，随工作区一起删除。
export const packageCache = (dir:string) => ({npm_config_cache:join(dir,'.npm'), npm_config_store_dir:join(dir,'.pnpm-store')})

export function sessionEnv(cwd:string) {
  return {...packageCache(realpathSync(cwd)), PLAYWRIGHT_HEADLESS_SHELL:headlessShell()}
}
