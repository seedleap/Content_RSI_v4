import { createCopy } from '../locale'
import english from './en.json'
import fixed from './fixed.json'
import generated from './generated.json'

// 本作的全部界面文字。英文写在 en.json，其余 14 种语言由 pnpm -s translate 补到 generated.json，不要手改。
// 某种语言要用指定说法时写进 fixed.json，格式 {"zh-CN": {"btn.play": "开玩"}}，它优先于自动译文。
export const t = createCopy(english, generated, fixed)
