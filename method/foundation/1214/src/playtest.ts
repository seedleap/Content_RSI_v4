// Optional helper for user-level A/B tests. Never use a preview identity for
// room admission, real saves or analytics. Production always runs the caller's picker.
type Arm = 'control' | 'treatment'
type Trial = { uid:string, force?:{ experiment:string, arm:Arm } }

export function playArm(experiment:string, uid:string|undefined, pick:(uid:string)=>Arm) {
  const trial:Trial|undefined = import.meta.env?.DEV && typeof window !== 'undefined' && location.hostname === '127.0.0.1'
    ? Reflect.get(window,'__V3_LOCAL_PLAY__') : undefined
  const forced = trial?.force?.experiment === experiment ? trial.force.arm : undefined
  const subject = trial?.uid ?? uid
  const arm = forced ?? (subject ? pick(subject) : undefined)
  return {
    arm, internal:!!trial, forced:!!forced,
    // Spread onto the visible element for the actual variant, in both arms.
    marker:trial && arm ? {
      'data-play-experiment':experiment, 'data-play-arm':arm,
      'data-play-mode':forced ? 'forced' : 'natural',
    } : {},
  }
}
