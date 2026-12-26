// 未登录的外部玩家打开分享链接。两个互不相干的浏览器在本机的分享页替身里各开一份，都没有账号：
// 第一位从普通作品链接随机匹配，第二位从房间链接进同一间，互相看见、各自操作。工坊公开前必须通过这一套。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { root } from '../kit.mjs'

// 房间接上本机云端替身。线上的房间一直有云端，游客没有 uid，作品要能分清“没有云端”和“没有账号”。
export const env = { LP_LOCAL_CLOUD: '1' }

const others = stage => stage.heads.filter(h => h.shown && h.id !== stage.me).map(h => h.id)
const invite = '[data-lp-invite]'

export default async function share(kit) {
  if (!existsSync(join(root, 'src/guestRoom.ts'))) kit.note('旧底座没有处理游客进房，线上分享页仍会停在连接中')
  const arrive = async (who, guest) => {
    await kit.arrive(guest).catch(error => { throw new Error(who + '没登录，从分享页打不开正式局：' + error.message +
      '。没有 player.uid 就是游客，直接给新进度并返回 ready，不要等读档或登录') })
    await kit.until(async () => !await kit.blank(guest), who + '已进正式局，但画面只有一种颜色', 8000, 500)
  }
  const a = await kit.guest({ locale: 'en-US' })
  await arrive('第一位玩家', a)
  kit.assert.deepEqual([...new Set(kit.matches(a).map(m => m.method))], ['joinOrCreate'], '普通作品链接应随机匹配，没有指定房间')

  // 房间链接：底座的邀请按钮复制出来的那一条。早期底座没有按钮，用分享页网址加上本房间的参数。
  // 底座带了按钮就必须出现，不能因为作品没把它放进画面而当成早期底座。
  const plain = new URL(a.context().pages()[0].url()), seat = await kit.stage(a)
  let link = new URL(plain)
  if (existsSync(join(root, 'src/InviteButton.tsx'))) {
    await a.locator(invite).waitFor({ timeout: 5000 }).catch(() => { throw new Error('分享页里没有出现邀请按钮，外部玩家没法叫好友同房。请在 src/App.tsx 保留 <InviteButton game={game} />') })
    const copied = await copy(kit, a)
    link = new URL(copied)
    kit.assert.equal(link.origin + link.pathname, plain.origin + plain.pathname, '邀请按钮复制的不是分享页链接：' + copied.slice(0, 120))
    kit.assert.equal(link.searchParams.get('roomId'), seat.room, '邀请按钮复制的链接没有带上当前房间')
  } else {
    const from = new URL(a.url()).searchParams
    for (const key of ['endpoint', 'roomId']) link.searchParams.set(key, from.get(key) ?? '')
    kit.note('这份底座没有邀请按钮，房间链接由网址参数拼出')
  }

  const b = await kit.guest({ locale: 'zh-CN', link: link.href })
  await arrive('第二位玩家', b)
  const both = () => Promise.all([kit.stage(a), kit.stage(b)])
  await kit.until(async () => (await both()).every(s => s.mode === 'live' && s.room === seat.room && s.players === 2),
    async () => '打开房间链接后两人没有在同一房间：' + (await both()).map(s => (s.room ?? '无') + ' ' + s.mode + ' ' + s.players + ' 人').join(' / '), 15000)
  kit.assert.ok(kit.matches(b).some(m => m.method === 'joinById' && m.target === seat.room), '第二位玩家没有按链接里的房间进入，只是碰巧匹配到')
  await kit.until(async () => {
    const [one, two] = await both()
    return others(one).includes(two.me) && others(two).includes(one.me)
  }, async () => '同房的两人没有互相看见，各看到对方 ' + (await both()).map(s => others(s).length).join(' / ') +
    ' 个。按 INTEGRATION.md 的“同房角色和昵称”让两人出生在彼此的画面里，并用 game.presence.draw 画出对方', 15000)
  await kit.shot(a, 'share-a')
  await kit.shot(b, 'share-b')

  // 工坊补验时，原先就未证实、由人工确认过的首个核心操作不再重复要求。
  const core = process.env.LP_QA_CORE !== '0'
  const act = async (who, guest) => core && kit.firstAction(guest).catch(error => { throw new Error(who + '没登录，做不了首个核心操作：' + error.message) })
  const stay = async () => kit.assert.ok((await both()).every(s => s.mode === 'live' && s.room === seat.room), '操作之后没有留在同一房间的正式局')
  if (kit.hooks.together) {
    // 钩子与 room 套件共用，状态和两台手机的语言也要一致：都刚进房，a 是英语，b 是中文。首个核心操作另请一位新玩家从头做。
    await kit.hooks.together({ a, b }, kit)
    await stay()
    if (!core) return
    const c = await kit.guest({ locale: 'pt-BR' })
    await arrive('新来的玩家', c)
    await act('新来的玩家', c)
  } else {
    kit.note('未提供 together，没有核对同房互动')
    await act('第一位玩家', a)
    await act('第二位玩家', b)
    await stay()
  }
}

// 点开邀请，用系统的复制取走链接，再收起面板。分享页没有给 iframe 剪贴板权限，所以不靠网页自己复制。
async function copy(kit, page) {
  const field = page.locator('[data-lp-invite-link]')
  await kit.tap(page, invite)
  await field.waitFor({ timeout: 5000 }).catch(() => { throw new Error('点了邀请按钮，但没有给出可以复制的房间链接') })
  await kit.tap(page, field)
  await field.press('ControlOrMeta+c')
  const copied = await kit.until(() => page.evaluate(() => window.__lp_copied__.at(-1)), '房间链接选不中，玩家复制不了', 5000)
  await kit.shot(page, 'share-invite')
  await kit.tap(page, invite)
  await field.waitFor({ state: 'detached', timeout: 5000 })
  return copied
}
