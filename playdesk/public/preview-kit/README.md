# Playdesk 素材预览与 Markdown

交付目录为 `public/preview-kit/`。遵循 INTEGRATE-REVIEW.md 的浏览器接口与路由约定。仅交付模块，主线程合入。不要把整个目录设为静态根。

## 主线程接线

`connect.patch` 是相对于 Playdesk 根目录的工作台接线参考，未应用。新增工作台入口用 `/api/materials/`，保留评价线程已有的 `/materials/` 分发给 review-server.mjs。这两类请求不能共用仅就绪作品的过滤条件。

1. 在 server.mjs 导入 `import { handleMaterials } from './public/preview-kit/server.mjs'`。在已有同源、局域网检查之后，通用 GET/POST 路由之前接入下方代码。保留工作台现有 CSP，增加 `media-src 'self' blob:`，保留 `img-src 'self' blob:`。只读接口无需调用 play、batch、chat 或模型。
2. 在 index.html、公开评价页加入 `<link rel="stylesheet" href="/materials/style.css">`。app.js 改用 `<script type="module" src="/app.js"></script>` 加载并从 `/materials/index.js` 导入以下接口。不要给盲玩挂载素材或发送私有记录。
3. 在 desk.mjs 的 clipPath 和 server.mjs 的 /api/clip 中使用 `import { clipName } from './public/preview-kit/formats.js'` 校验上传编号。保留 desk.mjs 原有的 movieName 导出，video-cli.mjs 仍只接受视频。前端选择、粘贴、拖放统一用 acceptMedia、mediaFiles。保留 file、clip、source、filename、missingVideo、videos 等协议及草稿字段。不要将素材名拼入提示词。
4. 评价服务在 review-server.mjs 同源校验后按 /materials/ 调用，传入服务端可信 catalog() 的 root 和已授权、已就绪作品数组。若只给公开记录，主素材须保留 asset 或 filename，历史聊天附件需服务端消息记录，丢失项目副本时需私有 clip 和 data。严格限制返回给浏览器的详情字段。同源时也保留这两个独立前缀。

```js
if (req.url.startsWith('/api/materials/')) {
  return await handleMaterials(req, res, {
    root, data, projects: [...desk.records.values()], origin, lan: remote?.network,
  })
}
```

服务端文件可留在本目录，静态路由只允许 index.js、formats.js、markdown.js、style.css。移动 server.mjs 时同步调整相对导入和静态资源基址。

## 浏览器 API

从 `/materials/index.js` 导入。每个 mount 接口返回同步清理函数，在重绘、切换、关闭前调用以中止加载和释放弹窗、媒体及 blob URL。使用独立空容器。

- `mountMaterials(container, game)` 展示作品全部可预览附件。game 至少含 id 和 version。第三参数 `{ mainOnly: true }` 供再做一版的 source 草稿使用。
- `mountFiles(container, files)` 展示新建行的 [d.file] 或聊天待发 File 列表，直接使用本地文件，上传后仍可看。旧草稿缺文件时保留原来的重新添加提示。
- `mountMessages(container, game, messages, labelFor)` 在历史详情渲染 Markdown 和对应附件。messages 可含追加的 live/problem；labelFor(m) 返回纯文本角色或模型标签。每次 detail 刷新可复用同一容器。
- `renderMarkdown(container, text)` 用安全 DOM 替换内容。外链仅允许显式 HTTP(S)，无远程图片或 HTML 执行。
- `acceptMedia` 为文件选择器 accept 值，`mediaFiles(fileList)` 过滤、规范化粘贴文件扩展名。上传沿用原协议。

## 只读路由

工作台的 mountMessages 和再做一版使用 `/api/materials/`，下列两个数字路径替换前缀即可。公开评价的 mountMaterials 保持 `/materials/`。静态资源统一由现有评价路由分发。

- GET/HEAD `/materials/<id>/<version>/manifest` 返回 `{items:[{slot,kind,ext,message,rev}]}`。message 为从零起的消息索引或 null。rev 是不含目录或 clip 的文件修订标记。
- GET/HEAD `/materials/<id>/<version>/<slot>` 返回单个媒体，支持单段 bytes Range。slot 为 main 或 m<消息序号>-<附件序号>。浏览器在 slot 后附加 `/r<rev>` 避免复用已更换的视频，过期时返回 404。不接收路径、文件名、clip、查询参数或客户端提供的作品列表。
- GET/HEAD `/materials/{index.js,formats.js,markdown.js,style.css}` 同源静态模块。服务端始终按当前授权作品和版本重新校验。

## 合入与边界

- 主线程在项目根按 `connect.patch` 的四个文件逐段合入。在已有服务仍运行时先保持原入口完整，新的模块入口依赖服务端静态路由已生效。保留并行的试玩统计、标签、版本和模型逻辑。评价线程的 trial/ui.js 已按公开模式调用这两个 API，并在切换时释放，无需再挂一次。
- 客户端使用相对同源地址。工作台路由的 projects 应为本次请求有权查看的服务端记录。评价路由保持现有 playable 过滤。盲玩隐藏是界面行为，若另有权限隔离需求，必须由上层按访问者裁剪 projects。请勿将私有记录序列化给浏览器。
- 主素材依据服务端 asset、clip 或 filename 的白名单扩展名定位作品根目录的 reference 文件。只有副本不存在且私有记录明确绑定同扩展名的 clip 时才回退 data/clips。不会枚举素材库。聊天仅匹配该作品顶层、消息序号和附件序号对应的 reference 文件，并核对用户消息和后缀。兼容切换模型时插入的系统消息。缺记录、分支重排后无法确认归属、候选重复或文件异常时不猜测，保留原消息文字。
- 处理程序只接受字面路由、授权作品与当前版本，拒绝跨源、隐藏文件、软链接和多硬链接。Mac Studio 使用系统的 O_NOFOLLOW_ANY，root 和 data 请提供真实绝对目录。文件头嗅探只做格式初筛。媒体保持原始字节，支持单段 Range 与 416，按流读取并在中断时关闭。浏览器原生支持的编码可播放，未实现转码。静音控件由用户决定是否播放及打开声音。
- Markdown 是常用子集，支持 ATX 标题、分隔线、列表、引用、强调、删除线、围栏代码、行内代码、管道表格和 HTTP(S) 链接。采用文本节点生成 DOM。超过 15 万字符或 3000 行时保留完整纯文本。无 CDN、无新增运行时依赖。

## 隔离验证

在本目录执行 `node --test tests/server.test.mjs tests/browser.test.mjs`。需要项目的 Node 22、playwright-core、本机 Chrome 和 PATH 中的 ffmpeg（libx264）。使用 tests 下的临时目录、随机回环端口、全新静音无头浏览器、生成的测试素材和模拟的工作台数据。接线补丁仅在内存套用，检查语法和界面，不启动正式后端。测试结束关闭浏览器和监听并移除临时目录。

已验证 11 组，包括 PNG/JPEG/WebP、WAV、横竖屏 H.264 MP4 播放与 seek、390×844 / 844×390 / 1366×768 视口、旧草稿、聊天选图、公开预览、资源释放、Markdown 注入防护、超过 4 GiB 的稀疏文件 Range、旧 clip、链接与权限拒绝、模拟局域网 Host 和子网校验。预览操作全程检查无 POST。未用真实手机、真实局域网、正式服务或真实作品联测，未进行模型调用。
