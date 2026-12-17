# Content_RSI_v4

一条公开测评链接做一款原创游戏，多条链接按顺序做。每款由同一个 Codex 会话制作原型、接入 Loopit 和返修。**默认验收通过后公开发布到测试号和一个正式号。只想在本机试玩时加 `--local-only`。**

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

## 批量制作与公开发布

- 把链接写进 `links.txt`，每行一条。空行和以 `#` 开头的行会跳过。运行 `npm run -s v4 -- make links.txt --local-only`。去掉 `--local-only` 后逐款自动公开发布。同一游戏库一次只运行一份制作清单，避免两个终端重复派发。
- 默认按链接去重，包括已经建档的作品。重复执行清单会跳过已有编号。确实要重做一款时，在单条链接后指定未用过的 `--id game_MMDD_NNNN`。验收失败最多返修一次，仍失败就记录原因，继续下一款。
- 要将本地成品公开上线，或核对并续办中断的发布，运行 `npm run -s v4 -- publish game_1217_0001`。先核对测试号已公开，再发正式号。自动截取英文首屏做封面，续发复用原图和项目绑定。
- `status` 只读取本机记录。`ready` 表示制作通过，`live` 表示已收到当前成品的双号公开回执。`incomplete` 时保留成品，用 `publish` 核对原任务。若无法确认提交结果，保留回执并人工核实，勿删除记录重发。
- 终端逐款输出结果。重定向标准输出时，每款一行 JSON，进度走标准错误。任何一款失败，整条清单处理完后以非零状态退出。

## 文件与账号

`method/prompts/` 存两轮提示词，`method/foundation/1214/` 是完整底座。每款作品都在 `games/<编号>/`，原型在 `prototype/`，工作副本在 `work/`，签收源码在 `current/`，回执在 `releases/`。游戏库不进 Git，请单独备份。

默认使用本机 Loopit 工具包、`~/.loopit-profiles/staging` 和 `~/.loopit-publisher-private/official-accounts.json` 中的启用账号。首次随机选正式号并绑定。自定义 `CONTENT_RSI_V4_GAMES_DIR` 时，发布还需显式提供 `CONTENT_RSI_V4_STAGING_HOME` 与 `CONTENT_RSI_V4_PROD_HOME` 两个独立目录，可用 `CONTENT_RSI_V4_LOOPIT_BIN` 指定可执行文件绝对路径。不要把登录文件放进仓库。

## 开发验证

代码基于 [71ede4e](https://github.com/seedleap/Content_RSI_v3/commit/71ede4e4c923e4f1922b84c209b5a205077476c0) 独立整理。检出本仓库即可安装，运行时无需原仓库或旧游戏库。

```sh
npm run build
npm test
npm run test:workflow
```

最后一项使用临时游戏库、真实底座、Chrome 和本机联机房间。模型与双号发布使用测试替身，不会公开游戏。
