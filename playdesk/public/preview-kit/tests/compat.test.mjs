import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { compatibleShader } from '../compat.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('unknown, binary and same-length inputs retain the original Buffer', () => {
  for (const source of [Buffer.alloc(0), Buffer.from('uniform sampler2DShadow uShadow;\n'), Buffer.alloc(30505, 0xff)]) {
    const before = sha256(source)
    assert.ok(compatibleShader(source) === source)
    assert.equal(sha256(source), before)
  }
})

// Only the explicit local verification run may read the original game file.
test('0039 v1 matches both hashes and changes only the three specified hunks', {
  skip: process.env.PLAYDESK_TEST_0039 !== '1',
}, async () => {
  const path = join(homedir(), 'Downloads/newgame/0039/js/shaders.js')
  const noLinks = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
  const file = await open(path, constants.O_RDONLY | noLinks)
  let source
  try {
    source = await file.readFile()
  } finally {
    await file.close()
  }
  const digest = sha256(source)
  assert.equal(digest, '8b7a731fd541950f4615c5da27a8cfe8446273e736f165c9ad6edf6f37cded39')
  const result = compatibleShader(source)
  assert.ok(Buffer.isBuffer(result))
  assert.equal(sha256(result), 'a65556fc21d865a52de26a63ac7eb8937d02ac7d5458962188ba587ddbdc0599')
  assert.equal(sha256(source), digest)
  assert.ok(compatibleShader(result) === result)
  const before = source.toString().split('\n')
  const after = result.toString().split('\n')
  assert.equal(after.length, before.length)
  assert.equal(after.at(-1), '')
  assert.equal(after[88], '')
  assert.ok(after[102].endsWith('vShade = vec2(r,iB.x);'))
  assert.equal(after[110].split('texture(uShadow,').length - 1, 4)
  assert.ok(after[111].endsWith('sh=mix(1.,localShadow,uSun.w);'))
  assert.ok(before.slice(0, 88).every((line, i) => line === after[i]))
  assert.ok(before.slice(89, 102).every((line, i) => line === after[89 + i]))
  assert.ok(before.slice(105, 111).every((line, i) => line === after[103 + i]))
  assert.ok(before.slice(112).every((line, i) => line === after[112 + i]))

  const changed = Buffer.from(source)
  changed[0] ^= 1
  const crlf = Buffer.from(source.toString().replaceAll('\n', '\r\n'))
  for (const variant of [changed, crlf, source.subarray(0, -1)]) {
    assert.ok(compatibleShader(variant) === variant)
  }
})
