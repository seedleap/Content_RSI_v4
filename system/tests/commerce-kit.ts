// 在 Node 里直接加载底座的内购源码：补上 .js 到 .ts 的解析，用本机模拟平台替代宿主注入的 SDK，不需要安装依赖。
import { readFileSync, existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { repo } from '../workshop/files.ts'

export const base = join(repo, 'method/foundation/1214')
const root = pathToFileURL(base).href + '/'
const react = 'data:text/javascript,' + encodeURIComponent(
  ['useEffect', 'useMemo', 'useState', 'useSyncExternalStore'].map(name => `export const ${name}=()=>{throw Error('no react')}`).join(';'))
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react') return {url:react, shortCircuit:true}
    if (specifier.endsWith('/_shared/project_runtime.ts')) return {url:root + 'server/localDock.mjs', format:'module', shortCircuit:true}
    if (context.parentURL?.startsWith(root) && /^\.\.?\//.test(specifier)) {
      const url = new URL(specifier, context.parentURL).href
      for (const at of [url.replace(/\.js$/, '.ts'), url + '.ts', url + '/index.ts'])
        if (at.endsWith('.ts') && existsSync(fileURLToPath(at))) return {url:at, format:'module', shortCircuit:true}
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.startsWith(root) || !url.endsWith('.ts')) return next(url, context)
    const {outputText} = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {compilerOptions:{
      target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ESNext, experimentalDecorators:true, useDefineForClassFields:false}})
    return {format:'module', source:outputText, shortCircuit:true}
  },
})
export const load = (file:string) => import(root + file)
