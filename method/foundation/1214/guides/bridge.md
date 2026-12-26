# App 能力

只在玩法用得上时接入。除分享外都直接从 `@seedleap/loopit-runtime` 引用，没有引用就不会调用 App，也不会弹授权。不要直接用 `window.LeapBridge`、`navigator.vibrate`、`navigator.mediaDevices`、`navigator.clipboard` 或 `DeviceMotionEvent`。

| 想做什么 | 用什么 | 说明 |
| --- | --- | --- |
| 分享作品 | `src/bridge.ts` 的 `shareGame()` | 打开 App 分享面板，不支持时改为复制作品链接，打开的人随机匹配 |
| 邀请同房 | `shareGame(game.shareUrl)` | 同上，但复制的链接带当前房间，打开的人直接同房 |
| 复制文字 | `copyText(文字)` | 自带确认和“已复制”提示，返回是否成功，不抛错 |
| 作品链接 | `getCurrentProjectShareUrl()` | 本机预览没有作品编号，返回 `null` |
| 震动 | `useVibration()` 的 `vibrate('light')` | 失败不提示 |
| 存图到相册 | `useSaveToAlbum()` 的 `saveToAlbum({ base64, mimeType })` | `base64` 去掉 `data:…;base64,` 前缀。看返回的 `data.saved`，浏览器里会变成下载 |
| 从相册选图 | `usePickImage()` 的 `pickImage({ base64: true })` | 取消或拒绝授权返回 `null`。`isSupported` 为 false 时改用 `<input type="file">` |
| 拍一张照片 | `useTakePhoto()` 的 `takePhoto({ base64: true })` | 取消返回 `null` |
| 实时相机画面 | `useCamera()` | 默认不开，点击后调用 `startCamera()`，用 `videoRef` 或 `drawToCanvas` 显示，离开时 `stopCamera()` |
| 录音 | `useMicrophone()` 的 `startRecording`、`stopRecording({ base64: true })` | 不传 `base64` 拿不到声音，没录到时也没有 `base64` |
| 倾斜手机操作 | `useGyroscope({ autoStart: true })` | 每帧读 `latestRef.current`，没有数据时为 `null` |
| 打开别的 Loopit 作品或创作页 | `useNavigation()` 的 `openGamePage(作品编号)`、`openCreatePage()` | 会离开本作。不打开外部网页 |

## 规则

- **由玩家点击触发**，不在开局、结算或定时器里自动弹出。只有倾斜操作随玩法开始。
- **保留不用授权的玩法。** 玩家可能拒绝授权，App 可能太旧，浏览器里也可能没有这项能力。相机、录音和倾斜都要有触屏替代，不能挡住核心操作。
- **提示不用重做。** 复制和存图前的确认、结果、旧 App 的升级引导和去系统设置都由 Runtime 显示。这些提示目前只有中、英、葡、西、印尼五种语言，其他语言的玩家看到英文。作品只处理返回 `null`、`error` 和 `isSupported`。游客首次使用会多等几秒，等待时按钮要有反馈。
- **图片和声音用 `base64`**，拼成 `data:${mimeType};base64,${base64}` 再显示。返回的 `uri` 是手机本地路径，网页打不开。
- **不能当作凭据。** 面板已打开、已复制、已存图都由玩家手机报告，不据此发奖或写正式进度。
- 打开系统相册、相机或分享面板时，本作可能退到后台，回来后按底座的断线恢复继续。

倾斜操作要在玩家首次触碰时申请授权。用到时才改 `src/App.tsx` 的 `config`，并引入类型 `GameInitConfig`：

```ts
const config: GameInitConfig = { autoStart: true, maxPixelRatio: MAX_RENDER_SCALE, requestOnInteraction: ['motion', 'orientation'] }
```

开局就要相机或录音的玩法，再加 `'camera'` 或 `'microphone'`。由按钮启动的不用加。

分享页没有给游戏剪贴板权限，网页自己复制不了，Runtime 会弹出文本框让玩家手动复制。底座的邀请按钮已处理这种情况，App 里由官方胶囊邀请，作品通常不用再做一个。不要把 `game.shareUrl` 直接给玩家，在浏览器里它是游戏文件的地址，不是分享页，要用时经 `shareLink(game.shareUrl)` 换成分享页链接。

分享按钮：

```tsx
import { shareGame } from './bridge'
<button type="button" onClick={() => void shareGame()}>{t('share')}</button>
```

## 核对范围

本机浏览器没有 App，只能看到替代做法：分享因为没有作品编号不会有反应，选图走文件选择，跳转只提示不可用。App 里的面板、授权和存图写进 README 的未验证项。

推送通知、激励广告、给作者发私信和查看同房玩家的资料页不在底座支持范围内。全屏入口底座已放进 App 菜单，不用再接。
