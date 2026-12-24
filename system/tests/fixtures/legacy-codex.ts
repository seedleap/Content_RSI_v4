// Run the existing Codex CLI and interruption fixtures against its archived actor.
// Only these fixture processes import this file. The workflow tests use the real default.
import { defaultActor, productionActor } from '../../workshop/codex.ts'
Object.assign(productionActor,defaultActor)
