import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 已上架商品的标价，供 status 报告。口径与底座 scripts/commerce.mjs 的 prices 相同，测试会核对。 */
export function shopPrices(dir:string) {
  const file = join(dir,'public/commerce.json')
  if (!existsSync(file)) return
  let list:number[]
  try {
    const {products} = JSON.parse(readFileSync(file,'utf8')) as {products:{enabled:boolean,price_platform_coins:number}[]}
    list = products.filter(p => p.enabled).map(p => p.price_platform_coins).sort((a,b) => a-b)
  } catch { return }
  if (!list.length) return
  return {products:list.length,lowest:list[0],median:list[Math.floor((list.length-1)/2)],highest:list.at(-1)!,total:list.reduce((sum,price) => sum+price,0)}
}
