// Optional assertions for a two-arm cue before a player action and one cancel/reconnect case.
// The caller drives the real candidate. No simulated success, retries, files or network here.
import assert from 'node:assert/strict'

export function checkPair(pair, unit = 'user') {
  assert.ok(unit === 'user' || unit === 'room', 'unit')
  const keys = ['member', 'arm', 'epoch', 'publication']
  if (unit === 'room') keys.push('room', 'instance')
  for (const arm of ['A', 'B']) {
    const row = pair?.[arm]
    assert.ok(row?.assigned?.arm === arm, arm + '.assigned.arm')
    for (const key of keys) {
      const id = row.assigned[key]
      assert.ok(typeof id === 'string' && id.trim(), arm + '.assigned.' + key)
      if (key === 'epoch' || key === 'publication') assert.ok(pair.A.assigned[key] === id, arm + '.pair.' + key)
      assert.ok(row.result?.[key] === id, arm + '.result.' + key)
    }
    for (const key of ['paintedAt', 'actionAt']) {
      assert.ok(Number.isFinite(row[key]) && row[key] >= 0, arm + '.' + key)
    }
    assert.ok(row.paintedAt < row.actionAt, arm + '.paintedBeforeAction')
    assert.equal(typeof row.success, 'boolean', arm + '.success')
  }
}

// From one assignment and exposure, with no prior commit. Each step waits for its own evidence.
export async function checkReconnect(step) {
  for (const name of ['disconnect', 'lateSuccess', 'cancel', 'recover']) {
    const row = await step(name)
    const expected = {live:name === 'recover', commits:0, assignments:1, exposures:1}
    for (const [field, value] of Object.entries(expected)) {
      const actual = row?.[field]
      const safe = typeof actual === 'boolean' || Number.isSafeInteger(actual) ? actual : 'unknown'
      assert.equal(safe, value, name + '.' + field + ' expected=' + value + ' actual=' + safe)
    }
  }
}
