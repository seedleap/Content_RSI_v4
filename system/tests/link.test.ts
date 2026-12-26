import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reviewLink, reviewLinks } from '../workshop/game.ts'
import { reviewIdentity } from '../review/viewer.ts'

const links = (text:string) => reviewLinks(text).links
const tube = (id:string) => 'https://www.youtube.com/watch?v='+id

test('几条连写的 Markdown 链接按顺序拆开，每条视频只留一次',() => {
  const pasted = ['https://www.douyin.com/video/7560696839570312505',tube('EjyXEQnm5Mc'),tube('rSKOVohamx4'),tube('j7hUfcnoILc')]
  assert.deepEqual(links(pasted.map(u => '['+u+']('+u+')').join('')),pasted)
  assert.deepEqual(links(pasted.join('')),pasted,'没有分隔也能拆开')
  assert.deepEqual(links(pasted.join(',')+'。'),pasted)
  assert.throws(() => reviewLink(pasted.join(' ')),/有 4 条不同的链接.*queue add/)
})

test('手机分享文案里只取链接，紧跟的中文和标点不算',() => {
  for (const [text,link] of [
    ['7.94 复制打开抖音，看看【小明的作品】解压小游戏 # 游戏 https://v.douyin.com/iAb_C-1x/ q@R.kc 05/12 :0pm','https://v.douyin.com/iAb_C-1x/'],
    ['https://v.douyin.com/iAbC123/复制此链接，打开抖音搜索，直接观看视频！','https://v.douyin.com/iAbC123/'],
    ['【超好玩的小游戏-哔哩哔哩】 https://b23.tv/AbCd123?share_medium=iphone','https://b23.tv/AbCd123'],
    ['【合集】https://www.bilibili.com/video/BV1GJ411x7h7?p=2&vd_source=abc，推荐','https://www.bilibili.com/video/BV1GJ411x7h7/?p=2'],
    ['Check out this game! #TikTok https://vm.tiktok.com/ZMabc123/','https://vm.tiktok.com/ZMabc123/'],
    ['看这个（https://youtu.be/EjyXEQnm5Mc?si=x_Y）',tube('EjyXEQnm5Mc')],
    ['先看\nhttps://example.org/a_(b).','https://example.org/a_'],
    ['https://example.org/a_(b)?x=1','https://example.org/a_(b)?x=1'],
  ]) assert.equal(reviewLink(text),link,text)
  assert.throws(() => reviewLink('没有链接的文案'),/需要一条/)
  const mixed = reviewLinks('https://youtu.be/EjyXEQnm5Mc http://127.0.0.1/x?token=do-not-print')
  assert.deepEqual([mixed.links,[...mixed.wrong.keys()]],[[tube('EjyXEQnm5Mc')],['http://127.0.0.1/x']])
})

test('同一条视频的长短链写成同一个地址，不同视频仍分开',() => {
  for (const same of ['https://youtu.be/rSKOVohamx4?si=a','https://m.youtube.com/watch?list=PL1&v=rSKOVohamx4&t=30s','https://www.youtube.com/shorts/rSKOVohamx4','https://youtube.com/live/rSKOVohamx4?feature=share'])
    assert.equal(reviewLink(same),tube('rSKOVohamx4'))
  for (const same of ['https://www.douyin.com/jingxuan?modal_id=7560696839570312505','https://www.iesdouyin.com/share/video/7560696839570312505/?region=CN','https://m.douyin.com/share/video/7560696839570312505'])
    assert.equal(reviewLink(same),'https://www.douyin.com/video/7560696839570312505')
  assert.equal(reviewLink('https://www.tiktok.com/@a.b_c/video/6718335390845095173?is_from_webapp=1'),'https://www.tiktok.com/@a.b_c/video/6718335390845095173')
  assert.equal(reviewLink('https://b23.tv/BV1GJ411x7h7'),'https://www.bilibili.com/video/BV1GJ411x7h7/')
  assert.equal(links('https://youtu.be/rSKOVohamx4 https://youtu.be/EjyXEQnm5Mc').length,2)
  // 观看窗口按同一规则认视频：分享页转到正式页不算离开，跳到别的视频才算。
  assert.equal(reviewIdentity('https://www.iesdouyin.com/share/video/7560696839570312505/'),reviewIdentity('https://www.douyin.com/video/7560696839570312505?previous_page=app'))
  assert.equal(reviewIdentity('https://www.bilibili.com/zh-Hans/video/BV1GJ411x7h7/'),reviewIdentity('https://www.bilibili.com/video/BV1GJ411x7h7/?p=1'))
  assert.notEqual(reviewIdentity(tube('rSKOVohamx4')),reviewIdentity(tube('EjyXEQnm5Mc')))
})
