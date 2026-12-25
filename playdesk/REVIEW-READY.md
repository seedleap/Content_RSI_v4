# Playdesk 试玩时长和评论

[工作台试玩评价](http://127.0.0.1:4317/reviews) · [从 0022 批次开始](http://127.0.0.1:4317/reviews?batch=0022) · [全部作品](http://127.0.0.1:4317/reviews?batch=) · [辅助端入口](http://127.0.0.1:4318/reviews)

2026-12-23 06:20 美东时间，4317 仍有在途任务，保留原进程。新开的 4317 页面会自动接到同一主机的 4318。原 4318 预计于 12 月 24 日 06:20 美东时间自然退出。若届时仍为旧版工作台，兼容进程会在端口释放后自动续接，入口保持为 4317/reviews。未配置开机启动。已打开的旧页面请在完成当前操作、保存草稿后再刷新。

## 0039 v1 Windows 渲染兼容

2026-12-23 07:38:36 美东时间起，新开的[0039 试玩页](http://127.0.0.1:4317/reviews?id=0039)、分组切换和首页试玩按钮使用同一只读预览逻辑。适用于所有浏览器。只有已就绪的 0039 v1 的 `/js/shaders.js` 命中下列 SHA-256 校验时才替换响应。游戏目录、模型输入、导出、截图和其他版本都不经过此转换。

- 原始文件为 `8b7a731fd541950f4615c5da27a8cfe8446273e736f165c9ad6edf6f37cded39`
- 兼容响应为 `a65556fc21d865a52de26a63ac7eb8937d02ac7d5458962188ba587ddbdc0599`

旧主站通过 4318 核验版本，临时 4320 只提供本作品的页面和 12 个脚本。评价、计时仍使用原有接口和身份。原生主站加载新版后由内置预览直接处理，4320 检测到切换后保留 30 分钟再退出。旧主站持续不可达约 5 分钟也会退出。未配置自启动。已打开的旧页面不会被强制切换。

0039 v1 的「已玩」沿用首页原有标记。用户主动点击卡片封面或「试玩」后，页面等待兼容预览加载和实例握手，确认仍在前台、作品就绪且版本一致，再调用主站原有的 `/api/0039/play`。返回的普通预览地址不会替换兼容画面。打开聊天、从评价页试玩、自动切换或握手失败均不写该标记。「已玩」不代表「已评」，不会产生评论或自动计时。计时仍从游戏内实际输入开始。

## 试玩

- 首页可按编号打开评价页，播放器内的「评价 ↗」也能进入对应作品。无筛选时默认展示全部作品。支持 `?batch=0022`、`?id=0041`、`?ids=0025,0028,0039,0041,0023,0027,0029&id=0025`、`?tag=标签`。批次按工作台持久化的首编号识别。「按编号定位与查看进度」可跨筛选定位，或切回全部作品、原合集。
- 点编号查看制作进度或进入试玩。上一个、下一个只切换可玩作品。指定未就绪编号会停在该作品，前台约每 8 秒检查状态，就绪后自动打开。已在玩的画面不会被自动替换。若版本变化，旧版暂停计时和发送评论，按提示切到新版。旧版辅助端直达时会保留查询参数转入同主机 4317 入口。
- 默认公开型号、推理档、原始指令、标签及评价。可勾选盲玩，隐藏详情、分组控件、素材和他人记录。盲玩只影响显示。默认自适应，手机竖屏和放大沿用原游戏实例。自选对比支持勾选多款，按上一个、下一个切换。
- **身份自选，未经认证。称呼、评论和时长在同局域网可见。** 内部 ID 分别为杰宇 `jieyu`、坛辉 `tanhui`、庆彬 `member3`。未选择内部成员时按浏览器匿名 ID 归到「其他试玩」，称呼可选。请勿填写敏感信息。清除浏览器存储、无痕浏览、换主机名可能改变匿名身份。
- 每点一次「发送评论」追加一条。看到「已发送，已保存」后可继续发。输入框的草稿按作品、版本和身份在本页面内暂存，刷新或关闭前请先处理。只看未评按当前身份、当前版本的评论或历史评价过滤，单纯试玩仍可评价。历史分数留在旧表。
- 进入游戏后首次按键、按下指针或滚轮操作开始计时。悬停、脚本分发的事件、只打开游戏均不计。按住和拖动持续计时，放开后满 5 秒没有操作，截到最后动作。切换、返回、重载、失焦离开、隐藏或关闭会结束当前段，恢复后下次输入另起。单次轻触可能接近 0 秒。点「逐段查看」查人名、时间、版本、时长和退出原因。
- 计时仅在预览响应和容器中运行，不写游戏文件。跨源帧按来源、窗口、随机实例和独立消息端口验证。仅上传时段摘要。同一条记录重传不会重复累加。待发送时段保存在对应来源的浏览器存储中，联网或下次打开时重试。浏览器崩溃、强退、清除存储、禁用脚本或阻断独立预览端口可能导致记录缺失。单独打开游戏文件没有计时。

## CLI 与导出

Windows 在 cmd.exe 里将 MAC_ALIAS 换成既有 SSH 别名。重定向保存在 Windows 端。

```bat
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs reviews list --batch 0022 --reviewer jieyu --current"
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs reviews get 0022 --version 1"
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs reviews export --batch 0022" > feedback.json
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs reviews export --batch 0022 --format csv" > feedback.csv
```

Mac 在项目根目录执行 `node --disable-warning=ExperimentalWarning cli.mjs reviews list`。list、get、export 可按 `--batch`（首编号或 UUID）、`--version`、`--reviewer`、`--tag`（可重复）、`--current` 筛选。list 和 export 可加 `--id`。JSON 保留原文，CSV 对可能触发表格公式的内容加保护前缀。

- `reviews[]` 每条带 id、version、reviewer、name、updated。kind 为 comment 时读 comment，为 play 时读 started、durationMs、reason。时间戳与时长均为毫秒。旧记录带 legacy，纯历史评分的 kind 为 legacy。
- `games[].stats` 按作品版本汇总，people 按人列出，internal 与 other 分开统计。comments 为评论条数，segments 为段数，durationMs 为总时长，longestMs 为最长一段。按 reviewer 筛选只限制明细，汇总仍展示全组，reviewed 表示所选人是否已评。
- 本人确认后可通过 `cli.mjs reviews save` 输入 UTF-8 JSON，包含 id、version、reviewer、comment，可选 nickname 和 token。token 为 32 位小写十六进制，重试用原值，不同评论换新值。省略时 CLI 自动生成。历史评分不支持写入。

## 连接与数据

同源 GET /api/reviews 的 games 只列就绪作品，每款含 reviews、history、stats。新版进程另返回 catalog 状态列表。现有 4318 缺少 catalog 时，由 4317 外层页面补充作品状态。POST /api/reviews/play 接收 id 和 version，返回独立预览来源。POST /api/reviews 需要同源 Origin、X-Playdesk 值为 1，使用 kind、token 和相应记录字段。旧进程的 4317 API 仍属旧版，自动化查询优先使用 CLI。

两端共用项目私有的 .playdesk/reviews.sqlite。首次追加时新建 review_events 表，保留 reviews、reviewers。主进程将来安全加载新版后，/api/state 的 activityAPI 为 true，4317 原生提供页面、记录和预览，无需迁移。切勿为更新页面中断在途任务。兼容进程只接管空闲端口，不停止原有进程，见 [素材及兼容入口](MATERIALS-READY.md)。
