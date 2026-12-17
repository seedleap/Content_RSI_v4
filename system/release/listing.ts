import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, regular } from './loopit.ts'

export type Listing = { title:string; description:string }

// 双账号发布默认共用英文标题和简介，本地游戏名可保留中文。
export function readListing(source:string):Listing {
  const file=join(source,'release.en.json')
  regular(file,'英文发布文案 release.en.json（需含 title 和 description）',16384)
  let data:Partial<Listing>
  try {
    data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file)))
  } catch { throw new Error('release.en.json 需要 UTF-8 JSON') }

  function english(value:unknown,label:string) {
    check(typeof value==='string','release.en.json 缺少英文'+label)
    const text=value.trim()
    check(/[a-z]/i.test(text) && !/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(text)
      && !text.startsWith('--') && !/[\p{Cc}]/u.test(text),'release.en.json 请提供单行英文'+label)
    return text
  }
  const title=english(data?.title,'标题')
  const description=english(data?.description,'简介')
  check([...description].length<=2000,'英文简介不能超过 2000 个字符')
  return {title,description}
}
