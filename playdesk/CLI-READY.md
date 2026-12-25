# Playdesk CLI 已可用

Mac 上直接连接本机正式 4317。Windows 可用 SSH 传 UTF-8 JSON 标准输入。无需重启服务。`batch` 不带 `--dry-run` 和 `chat 编号 --send` 都可能发起制作并消耗额度。单款迭代见[原项目续接](./CHAT-READY.md)。

## 先检查 8 行

在 Windows 的 **cmd.exe** 中执行，替换 MAC_ALIAS 为已有 SSH 主机别名。用文件重定向保留原始 UTF-8 字节，避免终端转码。

```bat
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs models"
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs uuid"
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs batch --dry-run --expect 8" < batch.json
```

`batch.json` 格式示意，换成 uuid 命令返回的 token 和实际 8 项。每个对象一款游戏，JSON 字符串内用 \n 表示换行。顶层 tags 给整批，行内 tags 给单款，都可省略。

```json
{
  "token": "替换为本批新 UUID",
  "tags": ["批次:同题实验"],
  "rows": [
    {"model":"claude-opus-5-6","effort":"xhigh","text":"第一段\n\n第二段","tags":["策略:A"]},
    {"model":"gpt-6.3-astra","effort":"high","text":"第一段\n\n第二段","tags":["策略:B"]}
  ]
}
```

核对 dryRun、count、每行 row/model/effort/chars 后，由提交者自行执行正式命令。

```bat
ssh -T MAC_ALIAS "~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/cli.mjs batch --expect 8" < batch.json
```

成功时 stdout 为一条 JSON，ids 和 rows 按输入顺序，row 从 1 开始，id 保留前导零。失败退出非零并向 stderr 写 JSON。**超时或断线只用相同 UUID 和完全相同输入重试**，避免重复生成。replay 表示命中本机已确认回执。新批次另取 UUID。不要把提示词放进 SSH 命令行。

## Mac 本机

```sh
cd ~/Playdesk
node --disable-warning=ExperimentalWarning cli.mjs models
node --disable-warning=ExperimentalWarning cli.mjs uuid
node --disable-warning=ExperimentalWarning cli.mjs batch --dry-run --expect 8 < batch.json
node --disable-warning=ExperimentalWarning cli.mjs list
node --disable-warning=ExperimentalWarning cli.mjs list --batch UUID
node --disable-warning=ExperimentalWarning cli.mjs list --tag '批次:同题实验' --tag '策略:A' --status ready --model claude-opus-5-6 --effort xhigh
node --disable-warning=ExperimentalWarning cli.mjs status 0001 0002
node --disable-warning=ExperimentalWarning cli.mjs tags get 0001
node --disable-warning=ExperimentalWarning cli.mjs tags add 0001 '策略:A'
node --disable-warning=ExperimentalWarning cli.mjs tags remove 0001 '策略:A'
node --disable-warning=ExperimentalWarning cli.mjs tags set 0001 '批次:同题实验' '策略:B'
node --disable-warning=ExperimentalWarning cli.mjs locate 0001
node --disable-warning=ExperimentalWarning cli.mjs export 0001
```

- 正式提交使用同一 batch 命令去掉 --dry-run。--expect 可省略。单行最多 50000 个 UTF-16 单元，保留内部换行和缩进，工作台原有逻辑会去掉整段首尾空白。dry-run 只读，不保证模型容量。
- 列表各条件取交集，标签精确匹配。状态有 queued、working、stopping、ready、answered、error、halted。tags 为自定义，set 整体替换，省略标签即清空。autoTags 由当前模型、推理档、已记录设备和 Mac 当地创建日生成，不推断作者。单款最多 32 个自定义标签，每个 1–64 字。
- 旧版服务下批次查询覆盖 CLI 提交的 UUID。标签和回执持久保存在项目私有目录 .playdesk/tags.sqlite，不存提示原文。保留此文件。新版服务自动读取同一份数据，models 返回 tagAPI 表示服务是否已接入。接入后自定义标签会在共享工作台展示。
- locate / export 只接受 ready 作品。按 dist、build、根目录顺序识别入口。export 仅在 Mac 的 .playdesk/exports 下新建独立目录，复制常用静态资源，排除隐藏文件、参考视频和依赖目录，拒绝链接。不打开、不上传、不覆盖。检查 skipped 和导出的资源完整性，动态依赖或特殊扩展名可能需要另行处理。

## 游戏库接入

- 4317 直接读取网页静态文件。保留当前制作进程时，重新加载游戏库后可按模型、推理档、设备和日期分组，点过滤菜单可连续添加多个条件。旧版网页兼容模式按浏览器时区显示日期，CLI 和新版后端按 Mac 时区计算。
- 当 `models` 输出 `tagAPI: true` 时，网页会显示「本批标签」「管理标签」和批次分组。批次以首个编号标识。可点卡片标签筛选，或在「管理标签」中每行填一个自定义标签。自动标签只读。连续试玩遵循当前筛选和分组顺序。
- 旧服务运行时无需迁移、重复提交或另开服务。等所有排队、制作、停止中任务和其他写入都结束，正式工作台下次安全启动后会读取同一份标签和已有批次。已打开的网页重新加载即可。
