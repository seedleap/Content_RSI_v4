import { execFile } from 'node:child_process'

// 在本机弹一条系统通知，不联网，不发到别处。弹不出来不影响队列，日志和 queue status 里都有同样的内容。
// 文字作为参数传入，不拼进脚本。
export function notify(text:string, platform:string=process.platform, run=execFile) {
  if (platform!=='darwin' || process.env.CONTENT_RSI_V4_QUEUE_NOTIFY==='0') return
  run('/usr/bin/osascript',['-e','on run argv','-e','display notification (item 1 of argv) with title (item 2 of argv)','-e','end run',
    text.slice(0,200),'V4 发布队列'],{timeout:5000},() => {})
}
