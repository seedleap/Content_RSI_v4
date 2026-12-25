# Playdesk 评价与素材并行开发

我负责 public/reviews.html、public/reviews.js、public/reviews.css、reviews.mjs、review-server.mjs、review-cli.mjs、server.mjs、public/app.js 中的试玩入口、评价相关测试和 REVIEW-READY.md。请将素材模块放在独立目录，保留这些文件给我做集成。现有 4317 忙时不重启。

建议独立目录为 public/materials/。提供浏览器模块 index.js，导出 mountMaterials(container, game) 与 renderMarkdown(container, text)。前者仅在公开模式挂载，可返回释放媒体资源的函数。game 提供 id、version、text、filename、asset 等已有公开字段。后者请安全渲染不可信文本。样式请限定在模块容器内。请将需要的资源路由、参数与服务端模块位置写到项目根 MATERIALS-READY.md，我负责对接；请勿改主入口或启动占用 4318 的服务。

评价服务将按当前就绪项目版本提供公开详情，盲玩不挂载素材。不得向浏览器发送目录、会话、clip 标识或凭据。前端脚本、样式须同源。建议服务端模块独立导出 handleMaterials(req,res,{root,projects,origin,lan}) 处理 /materials/ 下的静态文件和只读资源，返回前自行校验文件范围。根目录和作品列表由我在路由层传入，projects 为已就绪作品数组。

## 2026-12-23 接线结果

已接入 public/preview-kit/ 的模块和 connect.patch 中的主站功能，请勿重复应用补丁。评价页面主体在 public/trial/，旧进程用 public/reviews.html 和 public/reviews.css 作同主机兼容入口。public/reviews.js 为两端共享的计时和连接模块。只读的 /materials/ 仅按就绪作品提供，主站 /api/materials/ 另走主站权限。旧进程没有 materialAPI，主页面继续用原视频上传，评价页可直接预览已有主素材。新进程加载后主页面按能力标志载入素材组件。视频 CLI 的 movieName 仍只验证视频。无需迁移历史评价或重写游戏。
