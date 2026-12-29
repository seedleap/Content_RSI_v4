#!/usr/bin/env node
// 对比底座里的平台原版文件与官方 Creator 工具包，--write 整套换成官方版。在开发目录的根目录运行。
import { copyFileSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const {values} = parseArgs({options:{kit:{type:'string'},write:{type:'boolean'}}})
const kit = values.kit ?? join(homedir(),'.codex/plugins/loopit-creator'), base = 'method/foundation/1214'
const game = 'skills/loopit-game-colyseus/assets/'
const sources = {
  'src/room':[game+'room-kit/client',game+'client'],
  'server/room':[game+'room-kit/server'],
  'src/dock':['skills/carmack-dock-function/client'],
}
const read = file => { try { return readFileSync(file) } catch { return } }
const changed = [], missing = []
for (const [dir,from] of Object.entries(sources)) for (const name of readdirSync(join(base,dir))) {
  const file = join(base,dir,name), source = from.map(at => join(kit,at,name)).find(read)
  if (!source) missing.push(file)
  else if (!read(source).equals(read(file))) {
    changed.push(file)
    if (values.write) copyFileSync(source,file)
  }
}
const version = JSON.parse(read(join(kit,'build-info.json'))).version
const pinned = JSON.parse(read(join(base,'package.json'))).dependencies['@seedleap/loopit-runtime'].split('@').at(-1)
const manifest = 'https://cdn-cf.loopit.me/loopit/hot-update/manifest/api-level-1/manifest.json'
const online = await fetch(manifest,{signal:AbortSignal.timeout(15000)}).then(r => r.json()).then(m => m.channels.stable,() => '没有查到')
console.log(JSON.stringify({creator:version,[values.write ? 'written' : 'changed']:changed,missing,lego:{base:pinned,online}},null,2))
