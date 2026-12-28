import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const usage = `node source.mjs <仓库名> [--ref 分支或标签或提交] --find 路径片段
node source.mjs <仓库名> [--ref 分支或标签或提交] --file 文件路径 [--lines 起行-止行]`

function get(endpoint, ...args) {
  return execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint, ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
  })
}

function main() {
  const { positionals, values: { ref, find, file, lines, help } } = parseArgs({
    allowPositionals: true,
    options: {
      ref: { type: 'string', default: 'HEAD' }, find: { type: 'string' },
      file: { type: 'string' }, lines: { type: 'string' }, help: { type: 'boolean' },
    },
  })
  if (help) return console.log(usage)
  const [repo] = positionals
  if (positionals.length !== 1 || !/^[\w-][\w.-]*$/.test(repo) ||
      !ref || ref === '.' || ref === '..' || Boolean(find) === Boolean(file)) throw Error(usage)
  if (file && file.split('/').some(p => !p || p === '.' || p === '..')) throw Error('请用仓库内的相对文件路径')
  if (lines !== undefined && (!file || !/^[1-9]\d*-[1-9]\d*$/.test(lines))) throw Error(usage)
  const [start, end] = lines ? lines.split('-').map(Number) : [1, Infinity]
  if (start > end) throw Error('起行不能大于止行')

  const api = 'repos/seedleap/' + repo
  const url = 'https://github.com/seedleap/' + repo
  const sha = /^[0-9a-f]{40}$/i.test(ref) ? ref :
    get(api + '/commits/' + encodeURIComponent(ref), '-H', 'Accept: application/vnd.github.sha').trim()
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw Error('未取得完整提交号')

  if (find) {
    const { tree, truncated } = JSON.parse(get(api + '/git/trees/' + sha + '?recursive=1'))
    console.log(url + '/tree/' + sha)
    const key = find.toLowerCase()
    const hits = tree.filter(t => t.type === 'blob' && t.path.toLowerCase().includes(key))
    console.log(hits.length ? hits.map(t => t.path).join('\n') : '返回的文件路径中未找到匹配项')
    if (truncated) throw Error('GitHub 截断了目录树，结果不完整。请按子目录继续查。')
    return
  }

  const path = file.split('/').map(encodeURIComponent).join('/')
  const entry = JSON.parse(get(api + '/contents/' + path + '?ref=' + sha))
  if (entry.type !== 'file' || entry.encoding !== 'base64') throw Error('请指定普通文本文件，大文件需另用 raw 接口')
  const data = Buffer.from(entry.content, 'base64')
  if (data.includes(0)) throw Error('文件包含二进制数据')
  const rows = data.toString('utf8').split(/\r?\n/)
  if (rows.at(-1) === '') rows.pop()
  if (lines && start > rows.length) throw Error('起行超过文件长度，共 ' + rows.length + ' 行')
  const stop = Math.min(end, rows.length)
  const anchor = lines ? '#L' + start + (stop === start ? '' : '-L' + stop) : ''
  console.log(url + '/blob/' + sha + '/' + path + anchor)
  if (rows.length) console.log(rows.slice(start - 1, stop).map((row, i) => (start + i) + '\t' + row).join('\n'))
}

try { main() } catch (err) {
  console.error(err.message)
  process.exitCode = 1
}
