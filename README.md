# Content_RSI_v4

一次输入一条公开测评链接，由同一个 Codex 会话制作游戏原型、接入 Loopit 和返修。**默认验收通过后公开发布到测试号和一个正式号。只想在本机试玩时加 `--local-only`。**

## 从本机试玩开始

准备 Node.js 22.16 或更高版本、pnpm 10、Chrome，以及能使用浏览器的已登录 Codex CLI。在仓库根目录安装依赖。

```sh
npm ci
npm run -s v4 -- --help
```

将下面的地址换成真实的公开测评。命令会调用 Codex 并消耗模型额度。后续命令使用制作结果返回的游戏编号。

```sh
npm run -s v4 -- make 'https://example.org/review' --local-only
npm run -s v4 -- status game_1217_0001
npm run -s v4 -- play game_1217_0001
```

`play` 输出本机地址。按 Ctrl+C 停止试玩。它在临时副本里运行，保留验收过的成品。

## 制作与公开发布

- 每次执行 `make` 都会新建一款游戏。再次提交相同链接会生成新编号并重新制作。也可用 `--id game_MMDD_NNNN` 指定未使用的编号。验收失败时由原会话返修一次，仍失败就记录原因并退出。
- 要将本地成品公开上线，或核对并续办中断的发布，运行 `npm run -s v4 -- publish game_1217_0001`。先核对测试号已公开，再发正式号。自动截取英文首屏做封面，续发复用原图和项目绑定。
- 自动发布和手动发布都调用 **Loopit Creator 0.2.19** 随附的 CLI（Node.js 22.19 或更高版本）。每个账号在同一项目、同一交付任务中部署联机房间、部署 Dock 并上传客户端。旧作品没有 `backend/src/handler.ts` 时跳过 Dock。无需单独部署。回执中的 `dock: "bound"` 表示已核对本次上传的云存档绑定，玩家读写进度仍需在游戏内验证。
- `status` 只读取本机记录。`ready` 表示制作通过，`live` 表示已收到当前成品的双号公开回执。`incomplete` 时保留成品，用 `publish` 核对原任务。若无法确认提交结果，保留回执并人工核实，勿删除记录重发。制作未完成且结果带 `resume` 字段时，按下节续作。
- 重定向标准输出时，结果为一个 JSON 对象，进度写入标准错误。

## 中断后续作

制作被中断后（Ctrl+C、关闭终端、断网、Codex 报错或超时），不要重新 `make`，用原编号续作：

```sh
npm run -s v4 -- resume game_1217_0001
```

- 沿用原 Codex 会话和原工作区，从最后一个已完成阶段继续。回合报告已落盘的不再派发。未确认完成的回合在原会话里接着做，提示词附上本轮原始要求。首轮工作区或会话记录不符时停止，不另开工作区或新会话。首轮中断后续作仍只带首轮说明和创作提示，原型封存前不放入底座。
- 原型封存、接入复制和验收在本机执行，中断后重跑。返修次数沿用原记录，全程最多一次：首次验收已失败的接着返修，不再加一次。返修后验收仍失败、测评无法观看或首轮结果未能封存的作品不再续作。
- 沿用 `make` 时的发布模式。`--local-only` 的作品续作到本地验收为止。默认模式验收后按回执核对或续发，已公开的版本不会重复提交。旧版本建档、没有记录模式的作品不自动发布，需要时运行 `publish`。
- 原进程仍在运行，或验收方法、1214 底座已与建档时不同，都会拒绝续作。`interrupted` 表示手动停止，可直接续作。

## 文件与账号

`method/prompts/` 存两轮提示词，`method/foundation/1214/` 是完整底座。每款作品都在 `games/<编号>/`，原型在 `prototype/`，工作副本在 `work/`，签收源码在 `current/`，回执在 `releases/`。游戏库不进 Git，请单独备份。

默认使用本机 Loopit 工具包、`~/.loopit-profiles/staging` 和 `~/.loopit-publisher-private/official-accounts.json` 中的启用账号。首次随机选正式号并绑定。自定义 `CONTENT_RSI_V4_GAMES_DIR` 时，发布还需显式提供 `CONTENT_RSI_V4_STAGING_HOME` 与 `CONTENT_RSI_V4_PROD_HOME` 两个独立目录，可用 `CONTENT_RSI_V4_LOOPIT_BIN` 指定可执行文件绝对路径。不要把登录文件放进仓库。

## 开发验证

产线和提示词基于 [71ede4e](https://github.com/seedleap/Content_RSI_v3/commit/71ede4e4c923e4f1922b84c209b5a205077476c0) 整理，1214 底座同步自 [923f88a](https://github.com/seedleap/Content_RSI_v3/tree/923f88a266ef4c0419889c773cf45281f9ccbd15/method/foundation)。检出本仓库即可安装，运行时无需原仓库或旧游戏库。

```sh
npm run build
npm test
npm run test:workflow
```

最后一项使用临时游戏库、真实底座、Chrome 和本机联机房间。模型与双号发布使用测试替身，不会公开游戏。
