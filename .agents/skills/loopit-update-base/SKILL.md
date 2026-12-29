---
name: loopit-update-base
description: 检查并更新本机的 Loopit Creator、底座里的 RoomKit 和 Dock 客户端、Lego 运行库版本，以及 loopit-create 用的副本。用户说检查更新、升级 Creator、更新 SDK 或 Lego、底座跟进新版，或发布时提示 Creator 版本过旧时使用。不用于制作游戏、改玩法或查询上游源码。
---

# 更新 Creator 与底座

Creator 自动升级，底座改动开 PR 等用户确认，Lego 跟着 Creator 官方模板锁定的版本走。命令都在主目录根路径运行，改底座的在开发目录运行。

## 1. Creator

`npm run -s v4 -- creator` 列出工坊 `current`、Codex 插件 `plugin` 和官方最新 `latest`。三个一致就不用动。

队列运行时每 15 分钟自动升级一次，平时不用管。要马上升，或队列没在运行时，执行 `npm run -s v4 -- creator update`，按结果处理：

- `updated`　已切换。提醒用户重启 Codex 和 Claude 会话，插件里的技能才会换成新版。
- `ready`　新版已备好，队列会等在发的作品发完再切换。`queue status` 里有 `outdated` 时，运行中的队列还不会切换，先按它的提示重启队列。
- `problem`　没有装好，工坊仍用原来那一版。把原因告诉用户。预检没通过时先查原因，不要绕过预检手动换版本。

没有权限访问工坊工具包目录的会话不要绕道，请用户交给 Codex 执行。

## 2. 底座

按仓库约定建开发目录，在里面运行：

```sh
node .agents/skills/loopit-update-base/scripts/base.mjs
```

它拿底座与本机 Codex 插件里的官方文件比，先确认 `creator` 已是最新版。`--kit <目录>` 可指定另一份工具包。

- **`changed`**　RoomKit 和 Dock 客户端是平台原版。加 `--write` 整套换掉，不手改。再看这几个文件的差异，确认底座里调用它们的代码不用跟着改。同时更新 `system/tests/checks.test.ts` 里的摘要和 README「RoomKit 与昵称」里的版本。
- **`missing`**　官方已经移走或改名，先查清去向，不直接删。
- **`lego`**　`online` 是线上游戏自动加载的版本，不用我们更新。`base` 是本机自测用的公开包，只在 Creator 官方模板换了版本时跟着换，连同锁文件一起改。模板的版本这样查：

  ```sh
  node .agents/skills/seedleap-repos/scripts/source.mjs codex-agent --ref loopit-toolkit-v<版本> --file template/package.json
  ```

- **构建模板**　底座的 `vite.config.ts`、`loopit-bootstrap-loader.html` 和 `index.html` 有自家改动，不能整份覆盖。用 seedleap-repos 看官方两版之间改了什么，只把有用的几处合进来，在 PR 里写明取舍。

跑 `npm run build`、`npm test`、`npm run test:samples`、`npm run test:workflow` 和 `npm run test:commerce`，通过后提 PR，**等用户确认再合**。合入后只影响新作，在制作品不变。

## 3. 直接创作用的副本

`~/.claude/skills/loopit-create` 指向 `~/.local/share/loopit-create-v4`，它是本仓库的一个工作树，底座合入后才需要同步。工作区干净时执行，有改动就停下告诉用户：

```sh
copy="$HOME/.local/share/loopit-create-v4"
git -C "$copy" status --short
git fetch origin main && git -C "$copy" checkout --detach origin/main && npm --prefix "$copy" ci
```

## 报告

说明各处从哪一版到哪一版，哪些没动和原因，底座 PR 的链接，以及没有验证的部分。
