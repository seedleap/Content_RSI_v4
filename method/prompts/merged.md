Review link: {{review_url}}

Using this video as a reference, make a game that can keep me playing for an hour, with a fast and satisfying pace throughout; do not rely on padding or on dragging out the numbers, and keep the surprises coming. Keep the visuals clean and immersive, with a basic HUD that matches the art style and suits the gameplay, and make the visuals adapt to different phone aspect ratios. Also keep light cues that let people see clearly at any moment who is who, who did what to whom, and what just happened in the scene. At the same time, turn this single-player game into a networked multiplayer game, keeping the parts of it that were originally the most fun. There is no need to create rooms or wait for other people: players each play their own game in the same world; each player can have a space of their own, or they can share one track or one area. Everyone's progress is independent, and there is light interaction between connected players. It is a LAN multiplayer game with no splash screen and no start screen: opening the same link goes straight into the game to play. Add monetization entry points; the form of the items is not limited, so design them around the game's content. They take effect as soon as they are tapped and are full of surprise, and everyone on the same screen can see the change at a glance.

Build it all in one go directly on the 1214 version of the Loopit foundation in loopit/, without making a separate prototype. Watch the video first and settle the core gameplay, control feel, visuals, and sound, then read loopit/INTEGRATION.md and get to work, changing only loopit/. Deliver a game that can run on its own; do not make a cover or carry out a release.

- The gameplay, visuals, and sound follow the video and your own creative ideas. The sample scene that comes with the foundation is only a reference for the wiring; remove it when you are done, and do not carry over its look.
- Use the foundation's rooms directly for multiplayer, and do not write your own networking service. Complete connection, synchronization, touch controls, languages, and verification according to INTEGRATION.md. This game has no multiplayer version made beforehand, so for checks that call for comparison with screenshots of the old version, compare with the visuals and feel you settled on instead.
- Build the items and effects of the monetization entry points into the gameplay. Unless it is separately stated that in-app purchases are enabled, a tap takes effect directly in the game; do not connect a real shop, and do not create public/commerce.json.
- **First-release experiment (optional)**: When no specific plan is provided with the task, integrate directly with the original experience; do not split into groups and do not ask. Only when you receive both an explicit plan and an injected `src/experiment.ts` should you integrate the grouping as this game requires and verify each group, the not-triggered case, and the fallback during playtesting. Do not connect any other data platform.

# Delivery

Run pnpm build and the browser checks. While playtesting, also verify readiness, the first valid action, key progress, and business events. Submit only content that is original or that you are authorized to use.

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
