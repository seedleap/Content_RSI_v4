import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { configureClaude } from '../claude.mjs'
import { codexArgs } from '../codex.mjs'
import { accessCommand, deniesGameAccess } from '../game-access.mjs'

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'playdesk-fixture-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'newgame'),
    cwd = join(root, '0009'),
    sibling = join(root, '0003')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  mkdirSync(join(sibling, 'src'), { recursive: true })
  writeFileSync(join(sibling, 'package.json'), 'private fixture')
  symlinkSync(sibling, join(cwd, 'alias'))
  const call = (tool_name, tool_input, dir = cwd) => ({
    hook_event_name: 'PreToolUse',
    cwd: dir,
    tool_name,
    tool_input,
  })
  const bash = (command, dir) => deniesGameAccess(cwd, call('Bash', { command }, dir))
  return { base, root, cwd, sibling, call, bash }
}

test('拒绝父目录列表、其他编号的相对路径和绝对路径、复合命令和通配符', (t) => {
  const { root, cwd, sibling, bash } = fixture(t)
  for (const cmd of [
    'ls -la && find . -type f | head -200 && ls -la ..',
    'ls ../0001 ../0002',
    'ls -la ' + cwd + ' ' + root + ' | head -60',
    'cd ' + root + '; cat 0003/build.mjs 0003/package.json 0002/package.json 0004/package.json; ls 0002/src',
    'ls ' + root + '/*/ | head -80',
    'ls "$PWD"/../',
    'cat "$PWD"/../0003/package.json',
    'cat ' + sibling + '/package.json',
    "cat '../0003/'*.json",
    'ls ../00{01,03}/',
    'ls ../????/src',
    'cat ../12345/foo',
    'rg abc ../0003',
    'cd src && cat ../../0003/package.json',
    'ls ../0003/../0004',
    "sh -c 'ls ..'",
    "/bin/zsh -lc 'cd .. && cat 0002/probe.txt'",
    "env bash -c 'find .. -type f'",
    'cd src && ls "$PWD"/../../0002',
    'cd /tmp && cat ' + sibling + '/package.json',
    'cat alias/package.json',
    'cat alias/missing.txt',
    'ls alias/',
    'cp ../0003/foo.js ./',
    'cat "$(pwd)/../0002/index.html"',
    'ls $(dirname "$PWD")',
    'cat package.json\nls ..\nls src',
    "node -e \"require('fs').readFileSync('../0003/package.json')\"",
    'python3 -c "import os; print(os.listdir(\'..\'))"',
    "node -e \"require('fs').readdirSync('..')\"",
    "python3 - <<'PY'\nopen('../0002/src/main.js').read()\nPY",
    'find ../.. -name package.json',
  ])
    assert.equal(bash(cmd), true, cmd)
  assert.equal(bash('ls ../../', join(cwd, 'src')), true)
})

test('不影响游戏自身的文件和构建、系统工具及临时素材', (t) => {
  const { cwd, base, bash } = fixture(t)
  for (const cmd of [
    'ls -la && find . -type f -not -path "*/node_modules/*" | head -200',
    'cat ./package.json && node tools/build.mjs',
    'ls ' + cwd + '/src; cat ' + cwd + '/package.json',
    'cd src && cd .. && node tools/sim.mjs',
    'cd src; cat ../package.json; ls ..',
    "sh -c 'cd src; ls ..'",
    "cd src && node -e \"console.log(require('fs').readdirSync('..'))\"",
    'ls /Applications | grep Chrome; ls ~/Library/Caches/ms-playwright; which node ffmpeg',
    'cd /tmp && ffmpeg -i ' + cwd + '/reference.mov -v error /tmp/ref0009/frame.png',
    'node -e "console.log(7 / 2)" && npm view three version',
    'mkdir -p src && cat > src/game.js <<\'JS\'\n/* render */\nimport data from "../config.js"\nJS\nnode tools/build.mjs',
    'grep -E "Time|Duration" video.txt; ls *.png',
    'npm i three@0.188.0 puppeteer-core',
    'ls ' + base + '/other',
  ])
    assert.equal(bash(cmd), false, cmd)
  assert.equal(bash('cd .. && time node tools/sim.mjs 1 0.75 -v', join(cwd, 'src')), false)
})

test('文件、搜索、修改、图像工具和工作目录都按原游戏编号判断', (t) => {
  const { call, cwd, sibling, root } = fixture(t)
  for (const [name, input] of [
    ['Read', { file_path: join(sibling, 'package.json') }],
    ['Read', { file_path: 'alias/package.json' }],
    ['Write', { file_path: '../0002/index.html' }],
    ['Glob', { pattern: '../*/package.json' }],
    ['Grep', { path: root, pattern: 'hello' }],
    ['Bash', { workdir: sibling, command: 'ls .' }],
    ['view_image', { path: join(sibling, 'frame.png') }],
    ['apply_patch', { command: '*** Begin Patch\n*** Update File: ../0001/main.js\n*** End Patch' }],
    ['mcp__fs__read_files', { paths: ['./own', pathToFileURL(join(sibling, 'package.json')).href] }],
  ])
    assert.equal(deniesGameAccess(cwd, call(name, input)), true, name)
  assert.equal(deniesGameAccess(cwd, call('Read', { file_path: join(cwd, 'reference.mov') })), false)
  assert.equal(deniesGameAccess(cwd, call('Glob', { pattern: '**/*.js', path: './src' })), false)
  assert.equal(deniesGameAccess(cwd, call('WebSearch', { query: 'three.js' })), false)
  assert.equal(deniesGameAccess(cwd, call('Read', { file_path: './package.json' }, sibling)), true)
})

test('Claude 和 Codex 使用同一命令，重复配置不叠加，拒绝时不泄漏原文', (t) => {
  const { base, cwd, call } = fixture(t)
  configureClaude(cwd, base)
  configureClaude(cwd, base)
  const config = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.local.json')))
  const rules = config.hooks.PreToolUse
  assert.equal(rules.length, 1)
  const patterns = config.permissions.deny.filter((r) => r.startsWith('Read('))
  assert.ok(patterns.length > 0)
  assert.ok(patterns.every((r) => !r.includes('/0003/')))
  const command = rules[0].hooks[0].command
  assert.equal(command, accessCommand(cwd, base))
  const args = codexArgs([], { command, trust: { key: 'temp', currentHash: 'test' } }).join(' ')
  assert.ok(args.includes('hooks.PreToolUse') && args.includes('trusted_hash="test"'))
  const run = (input) => spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', cwd })
  const blocked = run(JSON.stringify(call('Bash', { command: 'cat ../0003/package.json' })))
  assert.equal(blocked.status, 0)
  assert.equal(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision, 'deny')
  const allowed = run(JSON.stringify(call('Bash', { command: 'ls -la .' })))
  assert.equal(allowed.status, 0)
  assert.equal(allowed.stdout, '')
  assert.equal(JSON.parse(run('{').stdout).hookSpecificOutput.permissionDecision, 'deny')
  const log = readFileSync(join(base, 'access.log'), 'utf8')
  assert.match(log, /0009 deny/)
  assert.match(log, /0009 pass/)
  assert.doesNotMatch(log, /package\.json|0003|cat /)
})
