# Playdesk 视频 CLI 已可用

Mac 命令为 `~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/video-cli.mjs`。只连接本机 4317。无需重启。upload 只保存一份素材，batch 带 --dry-run 时只预检。**只有 batch 去掉 --dry-run 才会提交制作并可能消耗额度。**

## Windows 通过 SSH 上传一次

在 **cmd.exe** 中执行，替换 MAC_ALIAS、路径和文件名。使用 -T 和文件重定向传输原始字节。请勿通过文本管道传视频。远端 --filename 只需文件名，不要传路径，可使用同扩展名的简短英文别名。

```bat
set "VIDEO=~/.local/bin/node --disable-warning=ExperimentalWarning ~/Playdesk/video-cli.mjs"
ssh -T MAC_ALIAS "%VIDEO% models"
ssh -T MAC_ALIAS "%VIDEO% uuid"
ssh -T MAC_ALIAS "%VIDEO% upload --filename reference.mp4" < "D:\videos\reference.mp4" > upload.json
type upload.json
```

也可使用 `upload reference.mp4`。可追加 `--bytes 实际字节数` 和 `--sha256 64位十六进制摘要` 核对输入。成功时 stdout 是一行 JSON，含 clip、filename、bytes、sha256。摘要基于 Mac 收到的二进制流。保存回执，四行共用其中一个 clip。每次重复上传都会新建素材，批次重试不用再传。不要分享 clip 标识。

## 四条指令

创建 UTF-8 的 batch.json，把 token 换成本批新 UUID，把 clip 和 filename 换成上传回执里的值，再按 models 的结果指定模型和档位。示例里的指令需要替换。JSON 字符串用 \n 表示换行，一个 rows 元素对应一款作品。

```json
{
  "token": "替换为 uuid 返回的 token",
  "clip": "替换为 upload 返回的完整 clip，包含 .mp4",
  "filename": "reference.mp4",
  "tags": ["批次:视频对照"],
  "rows": [
    {"model":"claude-opus-5-6","effort":"max","text":"长指令第一段\n\n长指令第二段","tags":["策略:长"]},
    {"model":"claude-opus-5-6","effort":"max","text":"短指令","tags":["策略:短"]},
    {"model":"gpt-6.3-astra","effort":"xhigh","text":"长指令第一段\n\n长指令第二段","tags":["策略:长"]},
    {"model":"gpt-6.3-astra","effort":"xhigh","text":"短指令","tags":["策略:短"]}
  ]
}
```

先预检，核对 dryRun、token、count、clip、asset 及每行的 row、model、effort、chars、tags。预检不上传、不派发、不占用 UUID。4317 没有只读的素材存在性接口，预检能验证 clip 格式和扩展名，文件存在性由正式批次接口检查。

```bat
ssh -T MAC_ALIAS "%VIDEO% batch --dry-run --expect 4" < batch.json
```

确认后由提交人执行以下正式命令。将 UUID_HERE 换成本批实际 token。

```bat
ssh -T MAC_ALIAS "%VIDEO% batch --expect 4" < batch.json
ssh -T MAC_ALIAS "%VIDEO% list --batch UUID_HERE"
ssh -T MAC_ALIAS "%VIDEO% list --batch UUID_HERE --tag '策略:长'"
```

## Mac 本机与回执

```sh
cd ~/Playdesk
node --disable-warning=ExperimentalWarning video-cli.mjs upload --filename reference.mp4 < reference.mp4
node --disable-warning=ExperimentalWarning video-cli.mjs batch --dry-run --expect 4 < batch.json
node --disable-warning=ExperimentalWarning video-cli.mjs batch --expect 4 < batch.json
node --disable-warning=ExperimentalWarning cli.mjs list --batch UUID_HERE --tag '策略:短'
```

- batch 强制显式 UUID 和 --expect 正整数。每行都应有非空 text。也支持在每行传入相同的 clip 和 filename。MP4 会在每个新项目下各生成独立的 reference.mp4。其他受支持格式保留对应扩展名，不转码。工作台仅发送 text，会去掉整段首尾空白，保留内部换行与缩进。视频、文件名和标签不会自动拼入提示。模型能否解析视频取决于原工作台与模型能力。
- 正式成功返回 dryRun 为 false，ids 和 rows[].id 按输入排序，编号保留前导零，row 从 1 开始。replay 为 true 时命中已确认回执。超时或中断后**只能使用相同 UUID、相同 clip 和原 JSON 重试**。不同批次另取 UUID。旧文字 CLI 与视频 CLI 共用标签和查重记录，同一 UUID 换视频、文字、标签或模型会被拒绝。
- 失败时退出码非零，stderr 输出 JSON 的 error 字段。list、status、models、uuid 沿用原 CLI 格式。评价与标签管理继续使用 cli.mjs，详见 [CLI-READY.md](CLI-READY.md) 和 [REVIEW-READY.md](REVIEW-READY.md)。
