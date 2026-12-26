// 玩家语言的唯一来源，底座和作品都从这里取，并在首帧前写好 html.lang。
// window.__Game_Context__.language 是构建时写死的，不是玩家的语言，不要读它。
export const languages = [
  'en-US', 'zh-CN', 'pt-BR', 'pt-PT', 'es-ES', 'id-ID', 'th-TH', 'vi-VN', 'ru-RU', 'hi-IN', 'de-DE', 'fr-FR', 'ja-JP', 'ko-KR', 'tr-TR',
] as const
export type Language = typeof languages[number]

/** 把系统给的语言标签对到支持的语言，对不上时返回 undefined。 */
export function matchLanguage(tag?: string | null): Language | undefined {
  const [base, ...rest] = String(tag ?? '').trim().toLowerCase().split(/[-_]/)
  if (base === 'pt') return !rest.length || rest.includes('br') ? 'pt-BR' : 'pt-PT'
  // 旧版安卓仍用 in 表示印尼语。
  const short = base === 'in' ? 'id' : base
  return languages.find(language => language.slice(0, 2) === short)
}

function detect(): Language {
  if (typeof document === 'undefined') return 'en-US'
  // 网址里的 ?lang= 只用于核对和指定语言的分享链接。
  const asked = new URLSearchParams(location.search).get('lang')
  for (const tag of [asked, ...(navigator.languages?.length ? navigator.languages : [navigator.language])]) {
    const found = matchLanguage(tag)
    if (found) return found
  }
  return 'en-US'
}
/** 本次打开使用的语言，打开后不变。 */
export const language = detect()
if (typeof document !== 'undefined') document.documentElement.lang = language

type Texts = Readonly<Record<string, string>>
type Tables = Readonly<{ [key: string]: Texts | undefined }>
export type Params = Readonly<Record<string, string | number>>
const own = (texts: Texts | undefined, key: string) =>
  texts && Object.prototype.hasOwnProperty.call(texts, key) ? texts[key] : undefined
const fill = (text: string, params?: Params) =>
  params ? text.replace(/\{(\w+)\}/g, (all, name: string) => String(params[name] ?? all)) : text

/** generated.source 记下译文对应的英文。英文改过而译文还没更新时显示英文，不显示旧意思。 */
export function createCopy<T extends Texts>(english: T, generated: Tables = {}, fixed: Tables = {}, to: Language = language) {
  const find = (key: string) => {
    const source = own(english, key)
    if (source === undefined || to === 'en-US') return source
    return own(fixed[to], key) ?? (own(generated.source, key) === source ? own(generated[to], key) : undefined) ?? source
  }
  const t = (key: keyof T & string, params?: Params) => fill(find(key) ?? key, params)
  return Object.assign(t, {
    /** 键名来自数据时用，如 t.maybe('reject.' + game.notice)。没有这条文案时返回 undefined，不把代码显示给玩家。 */
    maybe(key: string, params?: Params) {
      const text = find(key)
      return text === undefined ? undefined : fill(text, params)
    },
  })
}
