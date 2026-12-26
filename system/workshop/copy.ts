// 签收前补齐作品缺的译文。平时由制作会话自己运行 pnpm -s translate，这里只兜底，已经齐全时不调用模型。
// 只写 src/copy/generated.json 这一个机器维护的文件，其他内容不动。用工坊自己的脚本，不用副本里的。
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { base } from './foundation.ts'
import { safeLine, type Report } from './runtime.ts'

const limit = 4*60*1000
/** 没补上不拦签收：缺的语言在游戏里显示英文。 */
export async function fillCopy(cwd:string, signal:AbortSignal, log:Report) {
  // 旧底座和没有用文案表的作品没有这个文件。
  if (!lstatSync(join(cwd,'src/copy/en.json'),{throwIfNoEntry:false})?.isFile()) return
  try {
    const {fill,report} = await import(pathToFileURL(join(base,'scripts/translate.mjs')).href)
    // 到点只停止请求，已经拿到的译文照样保留。
    const done = await fill(cwd,{signal:AbortSignal.any([signal,AbortSignal.timeout(limit)]),log})
    signal.throwIfAborted()
    if (done.added || done.missing.length || done.errors.length) log(safeLine(report({...done,reminders:[]}).join(' ')))
  } catch (e) {
    signal.throwIfAborted()
    log('译文没有补齐，缺的语言显示英文：'+safeLine(String((e as Error)?.message ?? e)))
  }
}
