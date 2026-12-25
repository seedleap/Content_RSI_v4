# Playdesk 原项目续接

在 Mac 的 ~/Playdesk 执行。先用 `node cli.mjs status 0025` 核对 status、ready、version、model、effort，再运行 `node cli.mjs uuid` 取一次性 UUID。将下方示例的占位值替换为实际值，保存为 UTF-8 chat.json。示例本身不能发送。

```json
{"token":"替换为新 UUID","expectedVersion":1,"model":"原 model 完整 ID","effort":"原 effort","text":"第一行\n第二行"}
```

```sh
node --disable-warning=ExperimentalWarning cli.mjs chat 0025 --dry-run < chat.json
node --disable-warning=ExperimentalWarning cli.mjs chat 0025 --send < chat.json
```

Windows cmd.exe 可用以下命令，替换 MAC_ALIAS。只在确认提交时将 --dry-run 换成 --send。

```bat
ssh -T MAC_ALIAS "cd ~/Playdesk && ~/.local/bin/node --disable-warning=ExperimentalWarning cli.mjs chat 0025 --dry-run" < chat.json
```

- 单次只允许一款、一个文本，保留内部换行，工作台会去掉首尾空白。要求 ready 且版本、模型和档位完全匹配，并以工作台 canFork 确认原会话已建立。不会执行 Fork。沿用本机官方 /api/编号/chat 及其模型校验。dry-run 只读，不能证明模型端一定可用。
- 输出含 id、expectedVersion、version、model、effort、chars、status、posted、replay。accepted 仅指工作台已回显追加的用户消息，最终状态看 status。相同回执返回 replay=true，不会再发。正式发送前在 .playdesk/chat.sqlite 记录 UUID 和摘要，不存正文。每个编号与源版本仅允许一次尝试。超时、进程中断或回执异常一律保留登记，禁止换键重发。请回读工作台；原输入加 --dry-run 可检查登记。
- 当前旧服务的 serverVersionGuard=false，CLI 会在 POST 前复查详情，无法原子阻止同时从网页发送。请避免同时编辑同一作品。主站自然加载新版后会在同一次请求内校验版本。此登记只防同库 CLI 重复，不跨网页或其他客户端。
- 原编号和目录继续使用，原聊天追加保存。成功返回的回合版本加一，即使没有网页入口也可能加一。失败或中断不保证文件未变。续接没有自动文件快照，封面也可能更新。如需留底，发送前可用 `node cli.mjs export 0025` 导出可玩静态文件，不含完整项目、参考素材或会话。评论和时长按编号与版本保存，历史可用 `node cli.mjs reviews get 0025 --version 1` 查看。
- 重启不会自动创建新版本。旧服务会重新调度 queued、尝试接回满足条件的已发送 Claude 任务，其他未完成任务可能转为 halted。恢复成功仍可推进版本，勿通过重启处理重复或不确定结果。
