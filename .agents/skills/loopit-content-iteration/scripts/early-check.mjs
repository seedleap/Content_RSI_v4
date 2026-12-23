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

// For one opportunity in a local probe. Read the real sender calls and their synchronous
// acknowledgements. A local acceptance does not prove collection or visual presentation.
export function checkExposure({ calls, opportunity, painted, confirmed, interrupted = false }) {
  assert.ok(Array.isArray(calls) && typeof opportunity === 'string' && opportunity.trim(), 'opportunity')
  const stages = ['delivery', 'render', 'exp_exposure']
  const events = calls.filter(e => e?.opportunity === opportunity && stages.includes(e.stage))
  const expect = interrupted ? stages.slice(0, 1) : stages
  assert.equal(typeof interrupted, 'boolean', 'interrupted')
  for (const [i, stage] of expect.entries()) {
    assert.ok(events[i]?.stage === stage, stage + '.missingOrOutOfOrder')
    assert.ok(events[i].accepted === true, stage + '.localAcceptanceUnknown')
  }
  assert.equal(events.length, expect.length, 'extraStageOrDuplicate')
  assert.equal(confirmed, !interrupted, 'confirmRender.result')
  if (!interrupted) {
    assert.equal(painted, true, 'visibleFrame')
    return 'confirmed'
  }
  // Only a frame captured before the interruption can establish prior visibility.
  if (painted === true) return 'visible_unconfirmed'
  if (painted === false) return 'not_yet_visible'
  return 'unknown'
}
