import { useState } from 'react'
import { baseText } from './baseCopy'
import { coinIcon, outcomeText, type Commerce, type Outcome } from './commerce'
import { t } from './copy'

// 可运行的商店起步样式，归本作所有。按本作画风重做，保留 data-lp-shop、data-lp-buy 和 data-lp-state 供自测识别。
// 商品名和说明写在 src/copy/en.json 的 item.<商品编号>.title 和 item.<商品编号>.about，其他语言自动翻译。没写时显示 commerce.json 里的英文。

export function Shop({ commerce }: { commerce: Commerce }) {
  const { status, canBuy, products, open, buy } = commerce
  const [shown, setShown] = useState(false)
  const [outcome, setOutcome] = useState<Outcome>()
  if (!shown) return (
    <button type="button" data-lp-shop className="absolute bottom-0 right-0 rounded-full bg-black/70 px-4 py-2 text-sm text-white"
      onClick={() => { setShown(true); setOutcome(undefined); void open() }}>{baseText('shop.shop')}</button>
  )
  // 层级高于昵称层，面板打开时昵称不会盖在商品上。
  return (
    <section data-lp-shop-panel className="absolute inset-0 z-50 flex flex-col gap-2 rounded-2xl bg-black/90 p-3 text-sm text-white">
      <header className="flex items-center justify-between">
        <strong>{baseText('shop.shop')}</strong>
        <button type="button" data-lp-shop-close className="rounded-full bg-white/15 px-3 py-1" onClick={() => setShown(false)}>{baseText('close')}</button>
      </header>
      {outcome && <p role="status" data-lp-outcome={outcome}>{outcomeText(outcome)}</p>}
      <div className="grid min-h-0 flex-1 content-start gap-2 overflow-y-auto">
        {!products.length && (status === 'error' ? <button type="button" onClick={() => void open()}>{baseText('shop.error')}</button>
          : <p>{status === 'loading' || status === 'idle' ? baseText('shop.loading') : baseText('shop.empty')}</p>)}
        {products.map(product => (
          <article key={product.id} className="flex items-center gap-3 rounded-xl bg-white/10 p-2">
            {product.icon && <img src={product.icon} alt="" className="h-12 w-12 rounded-lg object-cover" />}
            <div className="min-w-0 flex-1">
              <div>{t.maybe('item.' + product.id + '.title') ?? product.title}</div>
              <div className="text-xs opacity-75">{t.maybe('item.' + product.id + '.about') ?? product.description}</div>
            </div>
            <button type="button" data-lp-buy={product.id} data-lp-state={product.state}
              disabled={!canBuy || product.state !== 'available'}
              className="shrink-0 rounded-lg bg-amber-300 px-3 py-2 text-black disabled:opacity-60"
              onClick={async () => setOutcome(await buy(product.id))}>
              {product.state === 'available' ? <span aria-label={product.price + ' Loopit Coins'} className="flex items-center gap-1"><img src={coinIcon} alt="" className="h-[1.2em] w-[1.2em]" />{product.price}</span> : baseText(`shop.${product.state}`)}
            </button>
          </article>
        ))}
      </div>
    </section>
  )
}
