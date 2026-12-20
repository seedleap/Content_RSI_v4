// 发布标记的线上格式，由 V4 自行生成：只取本次封存源码的摘要和本次运行号，不读取任何 V3 目录或记录。
// 前缀是采集、归因、实验判定和已封存底座 events.ts 共同约定的线格式版本，不代表制作产线。
// 换格式须先让读端和新底座同时接受新旧两种，再改 wire；已发布作品始终按原标记归因。
export const wire = 'v3'
export const creativePattern = new RegExp('^' + wire + '_[a-f0-9]{64}$')
export const publicationPattern = new RegExp('^' + wire + '_[a-f0-9]{64}_[a-f0-9]{32}$')
export type ReleaseTags = { VITE_RSI_CREATIVE_REV: string, VITE_RSI_PUBLICATION_REV: string }

// 运行号不合格时不打标记，与原发布流程一致。摘要必须是本作源码的 sha256。
export function releaseTags(digest: string, runId: string): ReleaseTags | undefined {
  const run = runId.replaceAll('-', '').toLowerCase()
  const creative = wire + '_' + digest
  const publication = creative + '_' + run
  if (!creativePattern.test(creative) || !publicationPattern.test(publication)) return
  return { VITE_RSI_CREATIVE_REV: creative, VITE_RSI_PUBLICATION_REV: publication }
}
export const publicationRev = (digest: string, runId: string) => releaseTags(digest, runId)?.VITE_RSI_PUBLICATION_REV
