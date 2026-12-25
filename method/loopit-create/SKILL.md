---
name: loopit-create
description: Build a Loopit game from a prompt or video, adapt a finished web game, or preview and publish through Creator MCP. Numbered games stay in the workshop.
---

The user's brief decides the game. Commands below use `run`, short for `node --experimental-strip-types "$HOME/.claude/skills/loopit-create/run.ts"`.

- **New game** — `run make "$GAME" "$BRIEF"`. Use a new or empty absolute directory. Pass the user's words unchanged. With a local video add `--video "$VIDEO"` and look at the returned frames.
- **Finished game** — add `--from "$SOURCE"`. This carries over the project binding, not the code. Port the rules, tuning, assets, engine and audio. To update an existing starter use `run sync "$GAME"`.

Build in `$GAME`. Read the sections of `INTEGRATION.md` you need. Keep RoomKit networking and names, saves and render quality. Let `server/rules.ts` decide outcomes. Handle the empty first snapshot in `src/view.ts`. Preload one complete frame and pause when hidden. Add purchases only when requested, following `guides/commerce.md`.

Test play with touch and two players. Reuse `server/tests/kit.ts`, `run room "$GAME"` and `pnpm -s qa perf` as needed. On shared machines use a muted headless browser.

Upload only when asked. Prepare `README.md`, `release.en.json` (English title and description) and `cover.png`. Creator MCP uses the current login and project binding. Respect the requested publisher. Use `run preview "$GAME"` for a draft or `run publish "$GAME"` for public release. Keep `.loopit/local`. If uncertain, check `run status "$GAME"` before retrying. Only `live` means public.
