Unless the game cannot start with a single player, there must be no simulated players such as NPC, BOT, or COMPUTER in the game.

Add a global leaderboard in a suitable place.

Improve the play experience from the moment a player first picks up the game. Provide good, non-mandatory onboarding guidance.

Within this same session, integrate the current networked multiplayer game into the 1214 version of the Loopit foundation. Read loopit/INTEGRATION.md first, and change only loopit/. Deliver a game that can run on its own; do not make a cover or carry out a release.

Keep the existing gameplay, multiplayer interaction, control feel, and visuals. Replace the self-written networking service with the foundation's rooms. Players mainly play on a small 400×600 screen. Complete connection, synchronization, touch controls, languages, and verification according to INTEGRATION.md.

Give this game's sound design careful attention. In loopit/, you can use `pnpm -s audio` to have Codex generate higher-quality sound effects and background music to replace the existing audio. If `pnpm -s audio` reports that the tool is unavailable (for example, quota exhausted, login expired, network failure, or Sound unavailable), stop retrying it, fall back to keeping the existing audio or synthesizing sound effects with Web Audio via `game.audioContext()`, and note the fallback in `loopit/README.md` before delivering normally.

- **First-release experiment (optional)**: When no specific plan is provided with the task, integrate directly with the original experience; do not split into groups and do not ask. Only when you receive both an explicit plan and an injected `src/experiment.ts` should you integrate the grouping as this game requires and verify each group, the not-triggered case, and the fallback during playtesting. Do not connect any other data platform.

# Delivery

Run pnpm build and the browser checks. While playtesting, also verify readiness, the first valid action, key progress, and business events. Submit only content that is original or that you are authorized to use.

Your work counts as delivered as soon as your reply ends; checks still running in the background will not be waited for. After the last change, run one complete round of self-testing, and wrap up only when all the results are in.

Write the gameplay, the integration approach, what was actually tested, and what remains unverified into loopit/README.md, distinguishing simulation from real devices. At the beginning, explain the core loop, controls, visual style, theme, and main characters or objects in language players can understand. Use UTF-8 and keep it within 64 KiB.

Write two string fields, title and description, into loopit/release.en.json. For title, use the English name that matches the game's en-US interface. For description, use one or two sentences of natural English to introduce the actual gameplay and goal to players, as single-line plain text of at most 2000 characters. Do not include test records, project numbers, or placeholder copy.

# First-release instrumentation

Record players' actions and outcomes from this game's real callbacks. When no experiment is specified, keep the original experience.

## Who is responsible for which records

- The host records exposure, first interaction, exit, and duration. Keep the foundation's events for entering the game, entering a room, connection, and operability state. Keep only one call site for `useGameReady`, and report readiness only when the scene, business state, and controls are usable. Resources having finished downloading, a room receipt having arrived, or some time having passed is not enough to show that the game is playable.
- Integration and repairs of the same game keep the already defined first valid action, identifiers, and success conditions. For a new game, choose a first success that reflects the core gameplay. Count actual displacement only when movement itself is the gameplay goal. When the goal is to hit something, neither approaching nor aiming counts as a hit. Call `game.firstAction` only after the official rules confirm the player's own success; the foundation records only the first one. Merely turning the camera, accidental touches, teammates' actions, practice, and restoring an old save do not count as the player's own new progress.
- Use `game.milestone` for key progress. To analyze every success, failure, opportunity, or retry, record the business facts with `game.track`. When existing milestones and business events point to the same outcome, count it only once. Choose one or more paths according to the gameplay; toys and tools do not need made-up wins and losses.

## Use the same definitions for the same kind of behavior

Choose only the paths that apply to this game. Use fixed literals for event names and element names, and state the meaning of fields and enums clearly.

- **First valid action**: On every path that may trigger the first action, use `action_result` to record the action and `duration_ms` in the same callback where `game.firstAction` returns true. If an outcome event already exists, add the fields to it and do not send a duplicate. Timing runs from the first moment the player can act in the official session to the room's confirmation of the player's own first success, minus pauses, disconnections, and practice.
- **Repeated challenges**: Taking one level or one match as the unit, use `challenge_start` for the start and `cycle_complete` for the official settlement. The start and the settlement use the same element name and a `loop_no` that counts from 1; a retry opens a new round. Where applicable, include `level`, `attempt_no_game` (cumulative number of attempts in this play session), `duration_ms` (effective time spent in this round), and `outcome` (such as `won`, `lost`). A start alone must not be judged a loss. Record the first unlock of a mechanic or an active choice of a branch with `progress_apply_result`.
- **Multiplayer interaction**: Use `human_visibility` the first time a real person is seen, and `interaction_opportunity` when there is an actual opportunity to interact. Use `action_attempt` for initiating, and `action_result` when it actually takes effect on the other side. Use `peer` to distinguish `human`, `bot`, and `unknown`, and `side` to distinguish `sender` and `receiver`. Do not double-count the receipts from the two ends.
- **In-app purchases**: Follow `guides/commerce.md` to register the foundation's events for opening the shop, starting a purchase, and the purchase result, and do not send them again. When resources are insufficient, record one `gameplay_shortfall` each time the entry point actually appears, use `action_attempt` when it is tapped, and use `gameplay_spend_result` after the original spend has truly taken effect. The same entry point keeps the same element name; attach `product`, `gap`, and `entry` (`direct` or `topup`) as needed. A return from the checkout does not equal a spend. Do not spend automatically, delay actions for the sake of reporting, or send events retroactively. For revenue, look at platform orders.

## Example

The following uses placement as the example. Execute it only for the player's own official settlements, after deduplicating by settlement ID. A rejection or timeout does not trigger success; leave anything undecided as unknown.

```ts
if (game.firstAction('place')) {
  game.track('action_result', 'first_placement', { loop_no: roundNo, duration_ms: placementMs })
}
```

Register it in `telemetry.json` in the game's root directory, matching the call above.

```json
{"schemaVersion":1,"events":[{"eventType":"action_result","elementId":"first_placement","when":"first_action","fields":["loop_no","duration_ms"],"meaning":"The player's own first official placement succeeded. loop_no is the round number, and duration_ms is the effective milliseconds from the first moment the player can act in the official session to the room's confirmation that the first placement succeeded"}]}
```

If actions such as movement can also trigger the first action earlier, or if every placement needs to be analyzed, record placement results independently, and do not use the return value of `firstAction` as the condition for each report.

Choose milestones according to state changes that actually exist. The argument is a stable identifier, and the second argument is used only for deduplication within the same mount.

| Business fact | When to call, with examples |
| --- | --- |
| Reaching a key level | Call `game.milestone('level_5')` after confirming a rise from below level 5 to at least level 5; reading a level-5 save for the first time does not trigger it |
| Obtaining important gear | Call `game.milestone('first_glider')` when the inventory confirms a change from never owned to owned. Previews and duplicate gear do not trigger it |
| Entering a new scene | Call `game.milestone('entered_harbor')` after the player has truly entered and can act. Background preloading does not trigger it |
| Completing a repeatable stage | Call `game.milestone('round_end', 'round_' + roundNo)` at the settlement of each round. When analysis by round is needed, also record the round number in the business event |
| Toys or creative tools | Confirmation of the first sound produced, a completed preview, or the player's own successful export can each be chosen according to the goal. Tapping export does not equal the file being generated |

Aggregate continuous actions by segment, and end the current segment on a pause or disconnection. Use the same monotonic clock to record when things actually happened, excluding retransmissions and teammates' results. Fields use flat scalars and must not contain accounts, chat, credentials, raw input streams, or save data.

Register every game event as in the example above. `fields` is an array of strings that matches the business keys actually sent; use `[]` when there are no fields, and do not list the version fields that are attached automatically. `when` uses `first_action`, `milestone`, or `conditional`; for conditional events, state the trigger condition. Reuse the existing playtests to verify events, elements, fields, and repeat counts, and at delivery distinguish the paths that were actually tested, those not triggered, and those that may have gone unreported. Do not open a separate round for instrumentation.
