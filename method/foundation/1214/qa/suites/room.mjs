// 同房：两台独立手机进同一房间、互相看得到昵称，一人刚进房就断线能回到原座，离开后对方那边消失。
const heads = stage => stage.heads.filter(h => h.shown).map(h => h.id).sort()

export default async function room(kit) {
  const a = await kit.enter(await kit.phone({ locale: 'en-US' }))
  const b = await kit.enter(await kit.phone({ locale: 'zh-CN', width: 320, height: 568 }))
  const both = () => Promise.all([kit.stage(a), kit.stage(b)])
  let [one, two] = await kit.until(async () => {
    const seen = await both()
    return seen.every(s => s.mode === 'live' && s.room && s.players === 2) && seen[0].room === seen[1].room && seen
  }, async () => '两台手机没有同时在同一房间的正式局：' + (await both()).map(s => (s.room ?? '无') + ' ' + s.mode + ' ' + s.players + ' 人').join(' / '), 15000)
  await kit.until(async () => {
    [one, two] = await both()
    return heads(one).length === 2 && heads(two).length === 2
  }, async () => '同房的两人应各看到两个昵称，实际 ' + (await both()).map(s => heads(s).length).join(' / ') +
    '。按 INTEGRATION.md 的“同房角色和昵称”用 game.presence.draw 画出同房玩家')
  kit.assert.deepEqual(heads(one), heads(two), '两台手机看到的同房玩家不一致')
  kit.assert.ok(one.me && two.me && one.me !== two.me, '两台手机没有各自的座位')
  await kit.shot(a, 'room-a')
  await kit.shot(b, 'room-b')

  if (kit.hooks.together) await kit.hooks.together({ a, b }, kit)
  else kit.note('未提供 together，没有核对同房互动')

  // 入座几秒内就断线，回来仍是原座位，对方不会看到重复的角色。
  await kit.reconnect(b)
  await kit.until(async () => {
    const [left, right] = await both()
    return right.mode === 'live' && right.me === two.me && right.room === two.room &&
      heads(left).length === 2 && heads(right).length === 2 && left.players === 2
  }, async () => '刚进房就断线后没有回到原座位：' + JSON.stringify((await both()).map(s => ({ mode: s.mode, room: s.room, me: s.me, heads: heads(s) }))), 20000)
  kit.assert.deepEqual(heads(await kit.stage(a)), heads(one), '断线回座后同房玩家变了')

  await b.context().close()
  await kit.until(async () => {
    const left = await kit.stage(a)
    return left.players === 1 && left.heads.length === 1
  }, '对方离开后，角色或昵称还留在屏幕上')
}
