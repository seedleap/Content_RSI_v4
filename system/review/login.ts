// The one step a person does by hand: log in to review sites in a visible window of the
// workshop's own browser profile. Productions then reuse that login headless, apart from
// the user's everyday Chrome, until the site itself ends it.
import { setTimeout as sleep } from 'node:timers/promises'
import { Chrome, reviewProfile } from './cdp.ts'
import { reviewSocket, stopBroker } from './client.ts'
import { checkReviewUrl } from './viewer.ts'

export const loginPage = 'https://passport.bilibili.com/login'
type Cookie = {name:string, value:string, domain:string}

// The Bilibili account the profile holds, judged by its login cookies.
async function bilibili(chrome:Chrome) {
  const {cookies} = await chrome.send<{cookies:Cookie[]}>('Storage.getCookies')
  const has = (name:string) => cookies.find(c => c.name === name && c.value && /(^|\.)bilibili\.com$/i.test(c.domain.replace(/^\./, '')))
  return has('SESSDATA') ? has('DedeUserID')?.value || 'unknown' : undefined
}

// Ends when a new Bilibili login appears, when every window is closed, or on Ctrl+C.
// Chrome then shuts down cleanly, so cookies and site storage are saved in the profile.
export async function login(target:string, signal:AbortSignal, log:(text:string)=>void, profile = reviewProfile()) {
  const url = checkReviewUrl(target)
  if (await stopBroker(reviewSocket(profile))) log('已关闭空闲的工坊浏览器')
  const chrome = await Chrome.launch(profile, {headless: false, url})
  let user:string|undefined
  try {
    const before = user = await bilibili(chrome)
    log(before ? 'B 站已登录。需要换号时在窗口里退出后重新登录，完成后关闭窗口'
      : '请在打开的工坊浏览器窗口中登录。B 站登录成功后窗口自动关闭，其他网站登录后关闭窗口即可')
    while (chrome.open && !signal.aborted) {
      await sleep(1000, undefined, {signal}).catch(() => {})
      const pages = await chrome.send<{targetInfos:{type:string}[]}>('Target.getTargets')
        .then(r => r.targetInfos.filter(t => t.type === 'page').length, () => 0)
      if (!pages) break
      user = await bilibili(chrome).catch(() => user)
      // Give the site a moment to finish storing the rest of the new login.
      if (user && user !== before) { log('B 站登录成功'); await sleep(3000); break }
    }
  } finally { await chrome.close() }
  return {profile, bilibili: Boolean(user)}
}
