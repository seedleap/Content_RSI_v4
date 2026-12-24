import { useState } from 'react'
import { outcomeText, type Commerce, type Outcome } from './commerce'

// 可运行的商店起步样式，归本作所有。按本作画风重做，保留 data-lp-shop、data-lp-buy 和 data-lp-state 供自测识别。
const strings = {
  shop: ['商店', 'Shop', 'Loja', 'Tienda', 'Toko'],
  close: ['关闭', 'Close', 'Fechar', 'Cerrar', 'Tutup'],
  loading: ['正在读取商品', 'Loading', 'Carregando', 'Cargando', 'Memuat'],
  empty: ['暂时没有商品', 'Nothing on sale yet', 'Nada à venda', 'Nada a la venta', 'Belum ada barang'],
  error: ['没有读到商品，点此重试', 'Could not load. Tap to retry', 'Falha ao carregar. Toque para tentar', 'No se pudo cargar. Toca para reintentar', 'Gagal memuat. Ketuk untuk coba lagi'],
  pending: ['处理中', 'Processing', 'Processando', 'Procesando', 'Diproses'],
  owned: ['正在生效', 'Applying', 'Aplicando', 'Aplicando', 'Menerapkan'],
  active: ['已拥有', 'Owned', 'Adquirido', 'Obtenido', 'Dimiliki'],
}
// 商品名和说明的本地化文字，按商品编号填写。没填时显示 commerce.json 里的英文。
const names: Record<string, { title: string[]; description?: string[] }> = {
  gold_crown: { title: ['金色皇冠', 'Gold Crown', 'Coroa dourada', 'Corona dorada', 'Mahkota emas'],
    description: ['同房玩家都能看到，永久拥有', 'Everyone in the room can see it. Yours forever', 'Todos na sala podem ver. É sua para sempre', 'Todos en la sala la ven. Tuya para siempre', 'Semua di ruangan bisa melihat. Milikmu selamanya'] },
}

export function Shop({ commerce }: { commerce: Commerce }) {
  const { status, canBuy, products, open, buy } = commerce
  const [shown, setShown] = useState(false)
  const [outcome, setOutcome] = useState<Outcome>()
  const index = Math.max(0, ['zh', 'en', 'pt', 'es', 'id'].indexOf((document.documentElement.lang || 'en').slice(0, 2).toLowerCase()))
  const t = (key: keyof typeof strings) => strings[key][index]
  if (!shown) return (
    <button type="button" data-lp-shop className="absolute bottom-0 right-0 rounded-full bg-black/70 px-4 py-2 text-sm text-white"
      onClick={() => { setShown(true); setOutcome(undefined); void open() }}>{t('shop')}</button>
  )
  // 层级高于昵称层，面板打开时昵称不会盖在商品上。
  return (
    <section data-lp-shop-panel className="absolute inset-0 z-50 flex flex-col gap-2 rounded-2xl bg-black/90 p-3 text-sm text-white">
      <header className="flex items-center justify-between">
        <strong>{t('shop')}</strong>
        <button type="button" data-lp-shop-close className="rounded-full bg-white/15 px-3 py-1" onClick={() => setShown(false)}>{t('close')}</button>
      </header>
      {outcome && <p role="status" data-lp-outcome={outcome}>{outcomeText(outcome)}</p>}
      <div className="grid min-h-0 flex-1 content-start gap-2 overflow-y-auto">
        {!products.length && (status === 'error' ? <button type="button" onClick={() => void open()}>{t('error')}</button>
          : <p>{status === 'loading' || status === 'idle' ? t('loading') : t('empty')}</p>)}
        {products.map(product => (
          <article key={product.id} className="flex items-center gap-3 rounded-xl bg-white/10 p-2">
            {product.icon && <img src={product.icon} alt="" className="h-12 w-12 rounded-lg object-cover" />}
            <div className="min-w-0 flex-1">
              <div>{names[product.id]?.title[index] ?? product.title}</div>
              <div className="text-xs opacity-75">{names[product.id]?.description?.[index] ?? product.description}</div>
            </div>
            <button type="button" data-lp-buy={product.id} data-lp-state={product.state} data-lp-consumable={product.consumable || undefined}
              disabled={!canBuy || product.state !== 'available'}
              className="shrink-0 rounded-lg bg-amber-300 px-3 py-2 text-black disabled:opacity-60"
              onClick={async () => setOutcome(await buy(product.id))}>
              {product.state === 'available' ? <span aria-label={product.price + ' Loopit Coins'}>Ⓛ {product.price}</span> : t(product.state)}
            </button>
          </article>
        ))}
      </div>
    </section>
  )
}
