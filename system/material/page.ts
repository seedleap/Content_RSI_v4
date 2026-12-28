// 素材库的状态页，本机直接打开。每条列出状态、来源和沿时间均匀挑的几张画面，没取到的附当时的页面截图。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { original, pictures, timeOf } from './capture.ts'
import type { Material } from './store.ts'

const names = {waiting:'准备中',ready:'可用',failed:'拿不到'}
const safe = (text:unknown) => String(text ?? '').replace(/[&<>"']/g,c => '&#'+c.charCodeAt(0)+';')
const clock = (t:number) => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0')
export const spread = <T>(all:T[], n:number) => all.length<=n ? all : Array.from({length:n},(_,i) => all[Math.round(i*(all.length-1)/(n-1))])

function row(dir:string, m:Material) {
  const frames = join(dir,m.id,'frames'), shots = m.state==='ready' && existsSync(frames) ? spread(pictures(frames),12) : []
  const image = (src:string, note:string) => `<a href="${src}"><img loading="lazy" src="${src}" alt="${note}"><span>${note}</span></a>`
  const film = m.state==='ready' && readdirSync(join(dir,m.id)).find(name => name.startsWith(original+'.'))
  const link = m.input.startsWith('https:') ? `<a href="${safe(m.input)}">来源网页</a>` : safe(m.input)
  return `<section class="${m.state}"><h2><b>${names[m.state]}</b> ${safe(m.title ?? m.id)}</h2>
<p>${[m.duration && '全长 '+clock(m.duration),m.check && m.check.frames+' 张画面，每 '+m.every!.toFixed(1)+' 秒一张',m.size && safe(m.size),m.login && '登录后可取'+safe(m.login),
    '试了 '+m.tries.length+' 次',link,m.state==='ready' && `<a href="${m.id}/frames/">全部画面</a>`,film && `<a href="${m.id}/${encodeURIComponent(film)}">原视频文件</a>`,m.from && safe(m.from.slice(0,120))].filter(Boolean).join(' · ')}</p>
${m.problem ? `<p class="problem">${safe(m.problem)}</p>` : ''}
<div>${shots.map(name => image(m.id+'/frames/'+name,clock(timeOf(name)))).join('')}${
    m.state!=='ready' && existsSync(join(dir,m.id,'failure.jpg')) ? image(m.id+'/failure.jpg','失败时的页面') : ''}</div></section>`
}

export function page(dir:string, list:Material[]) {
  const count = (s:Material['state']) => list.filter(m => m.state===s).length
  const order = {failed:0,waiting:1,ready:2}
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>素材库</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:1200px;margin:32px auto;padding:0 20px;color:#1c1c1a;background:#fafaf8}
section{border-top:1px solid #ddd;padding:16px 0}h2{font-size:16px;margin:0}h2 b{font-size:13px;padding:2px 8px;border-radius:4px;background:#d9efdf;color:#14532d}
.failed h2 b{background:#f6d9d5;color:#7f1d1d}.waiting h2 b{background:#eee3c4;color:#5c4400}p{margin:4px 0;color:#555;overflow-wrap:anywhere}.problem{color:#7f1d1d}
div{display:flex;flex-wrap:wrap;gap:6px}div a{font-size:12px;color:#555;text-decoration:none}img{display:block;height:150px;max-width:100%;background:#ddd}</style>
<h1>素材库</h1><p>共 ${list.length} 条：可用 ${count('ready')}，准备中 ${count('waiting')}，拿不到 ${count('failed')}。更新于 ${safe(new Date().toLocaleString('zh-CN'))}</p>
${[...list].sort((a,b) => order[a.state]-order[b.state]).map(m => row(dir,m)).join('\n')}</html>\n`
}
