import { readFileSync } from 'node:fs'
const tracker = readFileSync(new URL('./public/trial/input.js',import.meta.url),'utf8')
export function injectTrial(html, parent) {
  const script = '<script>' + tracker.replace('TARGET_ORIGIN',JSON.stringify(parent)) + '</script>'
  const offset = html.match(/^\s*<!doctype[^>]*>/i)?.[0].length || 0
  return html.slice(0,offset) + script + html.slice(offset)
}
