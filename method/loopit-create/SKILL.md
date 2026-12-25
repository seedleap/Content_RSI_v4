---
name: loopit-create
description: Create or adapt Loopit games and publish through Creator MCP. Numbered games stay in the workshop.
---

Follow the user's brief. `run` means `node --experimental-strip-types "$HOME/.claude/skills/loopit-create/run.ts"`.

Use `run make "$GAME" "$BRIEF"` with an absolute path to a new or empty directory and the unchanged brief. Add `--video "$VIDEO"` for local footage or `--from "$SOURCE"` to port a finished game. Preserve the original when porting.

Build in the returned workspace using its multiplayer, saves and rendering optimizations. Use the app integrations in the returned guide as needed. Test with two players. `run room "$GAME"` checks the local room. Use muted headless browsers on shared machines.

For in-app purchases, follow `guides/commerce.md`. When players lack a currency you sell, keep the spend button actionable and open the matching top-up through `commerce.buy`. Test both direct purchases and shortfalls with `pnpm -s qa shop`.

For delivery include `README.md`, `release.en.json` (English title and description) and `cover.png`. Only when requested, use `run preview "$GAME"` for a draft or `run publish "$GAME"` for public release. Match the requested publisher and keep the original binding. Check uncertain results with `run status "$GAME"`.
