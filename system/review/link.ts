// 从分享文案里找链接，并把同一条视频的不同写法统一成一个地址，供去重和观看时认出同一条。

// 四个网站的视频地址去掉追踪参数后的标准写法。短链要联网才知道是哪条视频，只统一它自己的写法。
export function videoLink(link:URL):string|undefined {
  const host = link.hostname.toLowerCase().replace(/^(?:www|m)\./,''), path = link.pathname
  const query = (name:string, id:RegExp) => link.searchParams.get(name)?.match(id)?.[0]
  if (host==='b23.tv' || /(^|\.)bilibili\.com$/.test(host)) {
    const bv = path.match(host==='b23.tv' ? /^\/(BV[0-9a-z]{10})(?![0-9a-z])/i : /\/video\/(BV[0-9a-z]{10})(?![0-9a-z])/i)?.[1]
    const page = query('p',/^[1-9]\d*$/)
    if (bv) return 'https://www.bilibili.com/video/'+bv+'/'+(page && page!=='1' ? '?p='+page : '')
  }
  if (host==='youtu.be' || host==='youtube.com' || host==='music.youtube.com') {
    const id = host==='youtu.be' ? path.match(/^\/([\w-]{11})(?![\w-])/)?.[1]
      : path==='/watch' ? query('v',/^[\w-]{11}(?![\w-])/) : path.match(/^\/(?:shorts|live|embed)\/([\w-]{11})(?![\w-])/)?.[1]
    if (id) return 'https://www.youtube.com/watch?v='+id
  }
  if (host==='douyin.com' || host==='iesdouyin.com') {
    const id = path.match(/^\/(?:share\/)?video\/(\d{10,})/)?.[1] ?? query('modal_id',/^\d{10,}/)
    if (id) return 'https://www.douyin.com/video/'+id
  }
  if (host==='tiktok.com') {
    const video = path.match(/^\/(?:@[\w.-]*\/video\/\d+|t\/[\w-]+)/)?.[0]
    if (video) return 'https://www.tiktok.com'+video+(video.startsWith('/t/') ? '/' : '')
  }
  const code = ['v.douyin.com','vm.tiktok.com','vt.tiktok.com','b23.tv'].includes(host) && path.match(/^\/[\w-]+/)?.[0]
  if (code) return 'https://'+host+code+(host==='b23.tv' ? '' : '/')
}

// 同一条视频的编号，如 douyin-7687137164085206122。短链和其他网站没有。
export function videoKey(raw:string) {
  const link = URL.parse(raw), clean = link && videoLink(link)
  if (!clean) return
  const {hostname,pathname,searchParams} = new URL(clean), site = hostname.split('.').at(-2)
  const id = site==='youtube' ? searchParams.get('v') : pathname.match(/\/video\/(BV\w+|\d+)/i)?.[1]
  return id ? [site,id,searchParams.get('p') ? 'p'+searchParams.get('p') : ''].filter(Boolean).join('-') : undefined
}

// 文案、Markdown 和几条连写的链接都行。只有一条完整链接时原样返回，不受下面的断句影响。
export function findLinks(text:string) {
  const value = text.trim()
  if (/^https:\/\/(?!.*https?:\/\/)[\x21-\x7e]+$/i.test(value)) return [value]
  return (value.match(/https?:\/\/(?:(?!https?:\/\/)[^\s<>"'`[\](){}|\\（）【】「」『』《》“”，。！？；：、…])+/gi) ?? [])
    .map(link => link.replace(/[.,;:!?*]+$/,''))
}
