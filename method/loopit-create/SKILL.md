---
name: loopit-create
description: Build a Loopit game directly in this session from a prompt or reference video, or adapt a finished web game to Loopit, with shared-room multiplayer, performance work, and preview or release through Creator MCP. Also use to update the starter under a game made this way. Games with a workshop number stay in the workshop workflow.
---

# Build on Loopit

The user's brief decides the game: mechanics, look, tone, and how players affect each other. Where it is silent, choose what fits and mention the choices that matter at the end. Carry the work through to a playable game, and to a release if the user asked for one.

Commands below use `run`, short for `node --experimental-strip-types "$HOME/.claude/skills/loopit-create/run.ts"`.

## Start

`$GAME` is an absolute path to a new or empty directory outside any repository. Pass the user's words unchanged as one safely quoted argument.

- **New game:** `run make "$GAME" "$BRIEF"`. With a reference video add `--video "$VIDEO"` and look at the returned frames. `run frames "$VIDEO" --at 6 --step 0.2` samples a moment more closely.
- **Finished game or prototype:** add `--from "$SOURCE"`. This records the source path and carries over an existing Loopit project binding, so a release updates that project. It does not copy code. Leave the source untouched and port from it.
- **2D canvas game:** `--canvas` adds a small working example of dragging, shared positions and server-confirmed actions.
- **Game already on this starter:** `run sync "$GAME"`. Files in `merge` changed on both sides and were left alone. Merge each with its counterpart in the returned `foundation`, then run `run sync "$GAME" --accept <file>`. Check whether the game still uses anything in `retired`.

`make` only lays down the starter. The game is yours to write, mainly in:

- `src/Game.tsx`: scene, controls, sound
- `server/shared/protocol.ts`: input types
- `server/rules.ts`: validation and outcomes
- `src/view.ts`: each player's own view of room state

`INTEGRATION.md` in the game directory documents the APIs. Read the sections you need, including `guides/bridge.md` for optional app integrations. Its workshop sign-off steps do not apply here. It also lists the files that must stay identical to the starter, including the session, room and presence code. Build around those.

## Adapt a finished game

The result should play like the original. Play or read the source first, then bring over its actual rules, tuning, assets, rendering and audio, and keep its engine if it has one. Replace only what the starter owns: page entry, networking, player identity, saves and pixel ratio. Change layout or input only where touch, portrait or the Loopit safe areas require it, and compare against the original as you go.

## Multiplayer

- Players start in local practice and move into a live room without the scene being rebuilt. Never key `Game` or its canvas on preview, room or session. On going live, swap practice scores and items for the player's real state, and keep position, camera and held input.
- `game.canMove` allows local movement and `game.canAct` allows actions that count. Respond to touch immediately, send actions with `game.send`, and let `rules.ts` decide the outcome. Practice never earns, spends or saves anything.
- Send display positions with `game.publishPose`. Each frame, read others from `game.latest(now)` and draw them as given, because they are already smoothed. Draw names with `game.presence.draw`.
- Published positions are for display only. The starter covers shared presence and independent actions. If the brief involves combat, stealing, shared objects, turns or winners, write that arbitration in `rules.ts`.
- Set `maxPlayers` to suit the game, and make sure it works for one player.
- Put private data in `state.personal(id)` and write it only when it changes. `toView` also runs before the first snapshot, so guard with `room?.details?.get(sessionId)`.
- People open shared links in a browser without signing in. They have no `player.uid`: give them a fresh game right away, keep their progress in the room only, and never wait for a save or ask them to log in.
- If progress should persist, use `createSaver` and `createDockSaveAdapter` from `server/cloudSave.ts`. Report `loading` until the save has been read, never treat a failed read as an empty save, and `flush()` when a player leaves or the room closes.
- Call `game.firstAction` and `game.milestone` only after the server confirms the action.

Add in-app purchases only when asked. Follow `guides/commerce.md`. When players lack a currency you sell, keep the spend button actionable and open the matching top-up through `commerce.buy`. Test both direct purchases and shortfalls with `pnpm -s qa shop`. Releasing puts the items on sale, so tell the user what is sold and at what price first.

## Text

Players see the game in 15 languages, and you write only English. Put every on-screen string in `src/copy/en.json`, read it with `t('btn.feed')` from `src/copy`, and run `pnpm -s translate` to fill in the other 14. It uses the local Codex CLI and takes a minute or two. Anything it could not translate shows in English. When the user wants specific wording in a language, put it in `src/copy/fixed.json`. The server sends short reject codes, never sentences. Do not detect the language yourself. See 文案与语言 in `INTEGRATION.md`.

## Performance

- Loopit preloads games in the background, when `game.preview` and `game.paused` are both true. Draw one complete opening frame then, with its real models, textures and shadows, and stop. This moves shader and texture work out of the moment the player arrives. Call `useGameReady` once the game is in the foreground and playable.
- Run one render loop, stop it while paused, and keep per-frame values out of React state.
- Resolution is fixed by `src/renderQuality.ts`. Gain speed from fewer draw calls, instancing, pooled objects, simpler geometry, and cheaper shadows and effects.
- Load what the first screen needs first, and size textures and audio for phones.
- `pnpm -s qa perf` reports startup, frame times and WebGL load, alone and with simulated players. Run it before and after optimizing. The numbers come from a local dev server, so do not present them as phone results.

## Check

In `$GAME`, run `pnpm install`, `pnpm --dir server install`, then `pnpm dev`, and open the address it prints. Restart it after server changes and use the new address. On a shared computer use a muted headless browser.

Play the game with touch input and look at the screenshots. Controls must stay clear of the safe areas.

- Mark the next thing a new player should touch with `data-lp-core`, and any start button with `data-lp-enter`. The checks use these to play.
- Describe one real interaction between two players in the `together` hook of `qa/game.mjs`.
- `pnpm -s qa core room share offline layout pace perf` covers first action, two players, signed-out players on the share page, disconnection, languages and screen sizes, even movement at 30–120 Hz, and speed. Fix every `pace` reminder (提醒). A good frame rate does not rule out uneven movement.
- `run room "$GAME"` runs Creator's own two-player check locally, without login or upload.
- `pnpm build` runs type checks, tests and lint.

Fix what fails and rerun the affected check.

## Publish

Upload only when the user asks. "Preview" means `preview`. "Publish" or "release" means `publish`, which makes the game public. Otherwise stop at the local game.

Put these in the game root, and keep reference videos and scratch files elsewhere:

- `README.md`: what the game is and how to play, written for players
- `release.en.json`: English `title` and `description`
- `cover.png`: an image from the game, or pass `--cover "$IMAGE"`

`publish` first opens the game as two signed-out players on a local copy of the share page. They must get in, meet in one room through a room link, see each other, complete the `together` interaction, and a new player must complete the first action. Nothing is released until this passes, and there is no way to skip it. Run `pnpm -s qa share` to see the same check.

Then use one command:

- `run preview "$GAME"` uploads a preview.
- `run publish "$GAME"` uploads if needed and releases publicly.
- `run status "$GAME"` checks the existing project.

These drive Creator MCP through project setup, deployment, upload and release under the current login. Do not also call the Creator tools yourself, which can create duplicates. Check that the current login matches the requested publisher. If it is missing or does not match, ask the user to sign in with the requested account. Keep the original project binding.

Keep `.loopit/local`: it ties the game to its Loopit project and lets an interrupted delivery resume. After a build or deployment error, fix the cause and rerun the same command. If the outcome is unknown, run `status` and inspect the delivery named in the error before trying again.

Only `live` means public. `in_review` is submitted and waiting, and `preview` is uploaded but not released.

## Report

Give the game's path, how it plays, which checks ran and what they showed, anything left untested (the live share page and in-app browsers always are), and the publish status with its link if there is one.
