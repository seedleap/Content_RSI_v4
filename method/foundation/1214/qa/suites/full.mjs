// 满房：按本作自定的人数坐满，再来一人进另一间，满房时断线仍能回到原座。
export default async function full(kit) {
  const page = await kit.enter(await kit.phone())
  const before = await kit.stage(page)
  const others = [await kit.client('Guest 2')]
  const limit = await kit.until(() => others[0].state?.maxPlayers, '没有收到本作的每房人数')
  while (others.length < limit) others.push(await kit.client('Guest ' + (others.length + 2)))
  const spare = others.pop()
  kit.assert.ok(others.every(room => room.roomId === before.room), '没坐满就被分到了不同房间')
  kit.assert.notEqual(spare.roomId, before.room, '满房后仍有人进来')
  await kit.until(async () => (await kit.stage(page)).players === limit,
    async () => '这台手机应看到 ' + limit + ' 人同房，实际 ' + (await kit.stage(page)).players + ' 人')
  await kit.until(async () => (await kit.stage(page)).heads.length === limit, '满房时昵称层没有列出全部玩家，请保留 App 的昵称层')
  // 昵称要等场景画出角色才显示。给几秒让它稳定，远处或屏外的同伴不强求可见。
  const shown = async () => (await kit.stage(page)).heads.filter(h => h.shown).length
  await kit.until(async () => await shown() === limit, '', 4000).catch(() => {})
  kit.note('可见昵称 ' + await shown() + '/' + limit)
  await kit.shot(page, 'full-room')

  if (kit.hooks.loop) await kit.hooks.loop(page, kit)
  else kit.note('未提供 loop，没有在满房里走核心循环')

  await kit.reconnect(page)
  await kit.until(async () => {
    const stage = await kit.stage(page)
    return stage.mode === 'live' && stage.players === limit && stage.room === before.room && (!before.me || stage.me === before.me)
  }, async () => '满房断线后没有回到原座位：' + JSON.stringify(await kit.stage(page).then(s => ({ mode: s.mode, room: s.room, players: s.players }))), 20000)
  await kit.shot(page, 'full-back')
}
