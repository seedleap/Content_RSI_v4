import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgyRunHandle, AgyRunParams, AgyRunResult, AgyRunner } from '../steward/agy.ts'
import { drainSteerInbox, handleHookEvent } from '../steward/hook.ts'
import { initConfig, loadConfig } from '../steward/index.ts'
import type { LarkClient, ReplyTarget } from '../steward/lark.ts'
import {
  buildCard, createSettlementTracker, extractMediaKeys, extractPlainText, formatStepLine,
  isDuplicateFeishuSend, isShortInterrupt, normalizeEvent, parseCommand, parseModelUpdate,
  sanitizeText, selectFinalResponse, sessionKeyOf, shouldAccept, splitCardChunks,
  type ReceiveEvent, type StewardConfig,
} from '../steward/protocol.ts'
import { createRouter } from '../steward/router.ts'

const repo = resolve(import.meta.dirname, '../..')

function makeSandbox(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'v4-steward-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function baseConfig(workspaceDir: string): StewardConfig {
  return {
    botName: 'RSI总管',
    botOpenId: 'ou_bot_1234',
    ownerOpenIds: ['ou_owner_1'],
    groups: ['oc_group_allow'],
    model: 'gemini-4-neon',
    effort: 'xhigh',
    workspaceDir,
    larkBin: '/bin/echo',
    agyBin: '/bin/echo',
    maxMessageAgeMs: 600_000,
    coalesceMs: 30,
    coalesceMaxWaitMs: 120,
    patchIntervalMs: 20,
    turnIdleTimeoutMs: 60_000,
    turnTimeoutMs: 120_000,
    mediaRetentionHours: 24,
  }
}

function makeReceive(overrides: Partial<ReceiveEvent> = {}): ReceiveEvent {
  return {
    type: 'im.message.receive_v1',
    eventId: 'ev_1',
    messageId: 'om_msg_0001',
    chatId: 'oc_p2p_0001',
    chatType: 'p2p',
    messageType: 'text',
    content: JSON.stringify({ text: '你好' }),
    senderId: 'ou_owner_1',
    senderType: 'user',
    rootId: '',
    replyTo: '',
    threadId: '',
    mentions: [],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

test('protocol: 事件归一化兼容飞书 v2 与 lark-cli 扁平格式，支持撤回事件', () => {
  const v2 = normalizeEvent({
    header: { event_id: 'e1', event_type: 'im.message.receive_v1', create_time: '1700000000000' },
    event: {
      sender: { sender_id: { open_id: 'ou_owner_1' }, sender_type: 'user' },
      message: {
        message_id: 'om_1111', chat_id: 'oc_2222', chat_type: 'group', message_type: 'text',
        content: '{"text":"@_user_1 查进度"}', create_time: '1700000000001',
        mentions: [{ id: { open_id: 'ou_bot_1234' }, key: '@_user_1', name: 'RSI总管' }],
      },
    },
  })
  assert.equal(v2?.type, 'im.message.receive_v1')
  assert.equal(v2?.senderId, 'ou_owner_1')
  assert.equal(v2?.mentions[0]?.id, 'ou_bot_1234')

  const flat = normalizeEvent({
    type: 'im.message.recalled_v1',
    message_id: 'om_1111',
    chat_id: 'oc_2222',
    chat_type: 'p2p',
    recall_time: 1700000005000,
  })
  assert.equal(flat?.type, 'im.message.recalled_v1')
  assert.equal(flat?.messageId, 'om_1111')
})

test('protocol: 鉴权遵循私聊全权限、群聊白名单+@只读、陌生人静默拒绝', () => {
  const cfg = baseConfig('/tmp')
  const now = Date.now()
  assert.deepEqual(shouldAccept(makeReceive({ createTimeMs: now }), cfg, now), { allow: true, scope: 'p2p', readOnly: false })

  const outsider = shouldAccept(makeReceive({ senderId: 'ou_stranger', createTimeMs: now }), cfg, now)
  assert.equal(outsider.allow, false)

  const stale = shouldAccept(makeReceive({ createTimeMs: now - 700_000 }), cfg, now)
  assert.equal(stale.allow, false)

  const grpNoMention = shouldAccept(makeReceive({ chatId: 'oc_group_allow', chatType: 'group', createTimeMs: now }), cfg, now)
  assert.equal(grpNoMention.allow, false)

  const grpUnlisted = shouldAccept(makeReceive({
    chatId: 'oc_group_other', chatType: 'group', createTimeMs: now,
    mentions: [{ id: 'ou_bot_1234', key: '@_user_1', name: 'RSI总管' }],
  }), cfg, now)
  assert.equal(grpUnlisted.allow, false)

  const grpOk = shouldAccept(makeReceive({
    chatId: 'oc_group_allow', chatType: 'group', createTimeMs: now,
    mentions: [{ id: 'ou_bot_1234', key: '@_user_1', name: 'RSI总管' }],
  }), cfg, now)
  assert.deepEqual(grpOk, { allow: true, scope: 'group', readOnly: true })
  assert.equal(sessionKeyOf(makeReceive({ chatId: 'oc_group_allow', chatType: 'group', threadId: 'omt_1', messageId: 'om_9' })), 'group:oc_group_allow:omt_1')
})

test('protocol: 富文本/附件提取、命令与短打断识别、敏感词脱敏与超长卡片分片', () => {
  const mentions = [{ id: 'ou_bot_1234', key: '@_user_1', name: 'RSI总管' }]
  assert.equal(extractPlainText('text', JSON.stringify({ text: '@_user_1 帮我看下队列' }), mentions, 'ou_bot_1234'), '帮我看下队列')

  const post = JSON.stringify({
    title: '反馈',
    content: [[{ tag: 'text', text: '截图在这' }, { tag: 'img', image_key: 'img_v3_aaa' }]],
  })
  assert.equal(extractPlainText('post', post, [], 'ou_bot_1234'), '反馈\n截图在这')
  assert.deepEqual(extractMediaKeys('post', post), [{ kind: 'image', fileKey: 'img_v3_aaa', name: '' }])

  assert.deepEqual(parseCommand('/model high'), { name: 'model', arg: 'high' })
  assert.deepEqual(parseModelUpdate('high', { model: 'gemini-4-neon', effort: 'xhigh' }), { model: 'gemini-4-neon', effort: 'high' })
  assert.deepEqual(parseModelUpdate('gemini-4-carbon low', { model: 'gemini-4-neon', effort: 'xhigh' }), { model: 'gemini-4-carbon', effort: 'low' })
  assert.equal(parseModelUpdate('invalid_model bogus', { model: 'gemini-4-neon', effort: 'xhigh' }), null)

  assert.equal(isShortInterrupt('先暂停'), true)
  assert.equal(isShortInterrupt('发错了'), true)
  assert.equal(isShortInterrupt('请帮我分析一下为什么刚才那个游戏暂停之后没有恢复音乐'), false)

  assert.equal(sanitizeText('key=lpk_prod_123_abcdefghijk token=ghp_12345678901234567890'), 'key=[REDACTED_KEY] token=[REDACTED_TOKEN]')
  const chunks = splitCardChunks('a'.repeat(100) + '\n\n' + 'b'.repeat(100), 120)
  assert.equal(chunks.length, 2)
  assert.equal((buildCard({ title: '测试', status: 'done', body: 'ok' }) as { schema: string }).schema, '2.0')

  assert.equal(isDuplicateFeishuSend('lark-cli im +messages-send --chat-id oc_p2p_0001 --text hi', { chatId: 'oc_p2p_0001' }), true)
  assert.equal(isDuplicateFeishuSend('lark-cli im +messages-send --chat-id oc_other_group --text hi', { chatId: 'oc_p2p_0001' }), false)
  assert.equal(isDuplicateFeishuSend('lark-cli api GET /open-apis/im/v1/messages/om_1 --as bot', { messageId: 'om_1' }), false)

  const tracker = createSettlementTracker()
  assert.equal(tracker.observe({ event: 'step_update', step_update: { step_type: 'tool', step_index: 1, state: 'RUNNING', tool_name: 'run_command', tool_info: { parameters: { toolSummary: '检查队列' } } } }).settleMode, null)
  assert.equal(formatStepLine({ step_type: 'tool', state: 'RUNNING', tool_name: 'run_command', tool_info: { parameters: { toolSummary: '检查队列' } } }), '⚙️ `run_command` 检查队列')
  assert.equal(tracker.observe({ event: 'result', result: { response: '完成' } }).settleMode, 'post_result')
  assert.equal(selectFinalResponse({ finalResponse: '', lastSegment: '最终段', streamText: '前文最终段' }), '最终段')
})

test('hook: 轮中实时引导原子吸收、收尾补拉与同会话防重发；非总管会话直接放行', t => {
  const dir = makeSandbox(t)
  const steerFile = join(dir, 'steer.jsonl')
  const consumedFile = join(dir, 'consumed.jsonl')

  // 未设置 V4_STEWARD_ACTIVE 时必须零干预放行
  assert.deepEqual(handleHookEvent('PreInvocation', {}, {}), {})
  assert.deepEqual(handleHookEvent('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'lark-cli im +messages-send --chat-id oc_1' } } }, {}), { decision: 'allow' })
  assert.deepEqual(handleHookEvent('Stop', {}, {}), { decision: 'stop' })

  const env = {
    V4_STEWARD_ACTIVE: '1',
    V4_STEWARD_STEER_FILE: steerFile,
    V4_STEWARD_CONSUMED_FILE: consumedFile,
    V4_STEWARD_CHAT_ID: 'oc_p2p_0001',
    V4_STEWARD_MSG_ID: 'om_1001',
    V4_STEWARD_SENDER_ID: 'ou_owner_1',
  }

  // PreInvocation 吸收引导
  appendFileSync(steerFile, JSON.stringify({ messageId: 'om_steer_1', text: '改成只看近三天' }) + '\n')
  const pre = handleHookEvent('PreInvocation', {}, env) as { injectSteps?: Array<{ userMessage: string }> }
  assert.equal(pre.injectSteps?.length, 1)
  assert.match(pre.injectSteps![0].userMessage, /改成只看近三天/)
  assert.equal(existsSync(steerFile), false)
  assert.match(readFileSync(consumedFile, 'utf8'), /om_steer_1/)
  assert.deepEqual(handleHookEvent('PreInvocation', {}, env), {})

  // Stop 兜底吸收临门一脚的新引导
  appendFileSync(steerFile, JSON.stringify({ messageId: 'om_steer_2', text: '顺便发个摘要' }) + '\n')
  const stopCont = handleHookEvent('Stop', {}, env) as { decision: string; reason?: string }
  assert.equal(stopCont.decision, 'continue')
  assert.match(stopCont.reason || '', /顺便发个摘要/)
  assert.deepEqual(handleHookEvent('Stop', {}, env), { decision: 'stop' })

  // PreToolUse 拦截同会话重复外发，放行跨群发送
  const deny = handleHookEvent('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'lark-cli im +messages-send --chat-id oc_p2p_0001 --text hi' } } }, env)
  assert.equal(deny.decision, 'deny')
  const allowOther = handleHookEvent('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'lark-cli im +messages-send --chat-id oc_other --text hi' } } }, env)
  assert.equal(allowOther.decision, 'allow')

  // POSIX gate 脚本在非总管环境下 <2ms 返回 allow/stop
  const gate = join(repo, 'system/steward/hook-gate.sh')
  const gateOut = execFileSync('/bin/sh', [gate, 'PreToolUse'], { env: { PATH: process.env.PATH }, encoding: 'utf8' }).trim()
  assert.equal(gateOut, '{"decision":"allow"}')
})

function createMockLark() {
  let seq = 1
  const sent: Array<{ target: ReplyTarget; card: Record<string, unknown>; key: string; id: string }> = []
  const patched: Array<{ id: string; card: Record<string, unknown> }> = []
  const client: LarkClient = {
    identify: async () => 'ou_bot_1234',
    subscribe: () => ({ close: () => {}, pid: () => null }),
    sendCard: async (target, card, key) => {
      const id = `om_card_${seq++}`
      sent.push({ target, card, key, id })
      return id
    },
    patchCard: async (id, card) => {
      patched.push({ id, card })
      return { ok: true, rateLimited: false }
    },
    sendTextFallback: async () => `om_txt_${seq++}`,
    expandMergeForward: async () => '',
    fetchQuoted: async () => null,
    downloadMedia: async () => ({ downloaded: [], failed: [] }),
  }
  return { client, sent, patched }
}

test('router: 端到端覆盖连发合并、轮中实时引导不排队、撤回中止、群聊只读与斜杠命令', async t => {
  const dir = makeSandbox(t)
  const cfg = baseConfig(dir)
  const larkMock = createMockLark()

  const runs: Array<{
    params: AgyRunParams
    resolve: (r: AgyRunResult) => void
    abortedWith: string
  }> = []

  const mockRunner: AgyRunner = {
    start: (params: AgyRunParams): AgyRunHandle => {
      let resolveFn!: (r: AgyRunResult) => void
      const entry = { params, resolve: (r: AgyRunResult) => resolveFn(r), abortedWith: '' }
      const promise = new Promise<AgyRunResult>(res => { resolveFn = res })
      runs.push(entry)
      return {
        promise,
        abort: (reason: string) => {
          entry.abortedWith = reason
          resolveFn({
            exitCode: 130, conversationId: params.conversationId || 'conv-aborted',
            response: '', aborted: true, abortReason: reason, timedOut: false, stderr: '', elapsedSec: 1,
          })
        },
      }
    },
    compact: async () => ({ ok: true, detail: 'ok' }),
  }

  const router = createRouter({
    config: cfg,
    stateDir: join(dir, 'state'),
    lark: larkMock.client,
    runner: mockRunner,
    log: () => {},
  })

  // 1. 空闲连发两条消息 -> 合并为 1 轮
  router.handleEvent(makeReceive({ messageId: 'om_msg_1001', content: JSON.stringify({ text: '第一句' }) }))
  router.handleEvent(makeReceive({ messageId: 'om_msg_1002', content: JSON.stringify({ text: '第二句补充' }) }))
  await sleep(90)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].params.readOnly, false)
  assert.equal(runs[0].params.effort, 'xhigh')
  assert.match(runs[0].params.prompt, /第一句/)
  assert.match(runs[0].params.prompt, /第二句补充/)

  // 2. 轮中发新消息 -> 实时写入 steerFile（不新开第二轮、不排队！）
  router.handleEvent(makeReceive({ messageId: 'om_msg_1003', content: JSON.stringify({ text: '顺便改下排序' }) }))
  await sleep(50)
  assert.equal(runs.length, 1, '轮中引导不应另开并发回合')
  const drained = drainSteerInbox(runs[0].params.steerFile, runs[0].params.consumedFile)
  assert.equal(drained.length, 1)
  assert.equal(drained[0].text, '顺便改下排序')

  // 3. 模拟轮结束前最后几毫秒落盘一条尾竞态引导 -> 回合结束后自动补接不丢消息
  appendFileSync(runs[0].params.steerFile, JSON.stringify({ messageId: 'om_msg_1004', text: '临门一脚追加' }) + '\n')
  runs[0].params.onInit?.('conv-p2p-1')
  runs[0].resolve({
    exitCode: 0, conversationId: 'conv-p2p-1', response: '第一轮答复',
    aborted: false, abortReason: '', timedOut: false, stderr: '', elapsedSec: 3,
  })
  await sleep(60)
  assert.equal(runs.length, 2, '尾竞态未消费引导应自动续跑一轮')
  assert.equal(runs[1].params.conversationId, 'conv-p2p-1', '第二轮应复用会话 ID')
  assert.match(runs[1].params.prompt, /临门一脚追加/)

  // 4. 在第二轮运行中发短打断口令「先暂停」 -> 立即中止
  router.handleEvent(makeReceive({ messageId: 'om_msg_1005', content: JSON.stringify({ text: '先暂停' }) }))
  await sleep(40)
  assert.equal(runs[1].abortedWith, 'user')

  // 5. 群聊 @机器人 -> 独立线程会话且强制 readOnly=true (--mode plan)
  router.handleEvent(makeReceive({
    messageId: 'om_grp_2001', chatId: 'oc_group_allow', chatType: 'group', threadId: 'omt_100',
    content: JSON.stringify({ text: '@_user_1 看下今天进度' }),
    mentions: [{ id: 'ou_bot_1234', key: '@_user_1', name: 'RSI总管' }],
  }))
  await sleep(90)
  assert.equal(runs.length, 3)
  assert.equal(runs[2].params.readOnly, true)

  // 6. 撤回触发消息 -> 立即中止该群回合
  router.handleEvent({ type: 'im.message.recalled_v1', eventId: 'ev_r', messageId: 'om_grp_2001', chatId: 'oc_group_allow', chatType: 'group', recallTimeMs: Date.now() })
  await sleep(40)
  assert.equal(runs[2].abortedWith, 'recalled')

  // 7. 斜杠命令 /model high & /status & /new
  router.handleEvent(makeReceive({ messageId: 'om_cmd_3001', content: JSON.stringify({ text: '/model high' }) }))
  router.handleEvent(makeReceive({ messageId: 'om_cmd_3002', content: JSON.stringify({ text: '/status' }) }))
  await sleep(40)
  const modelCard = larkMock.sent.find(s => s.key === 'cmd:om_cmd_3001')
  assert.ok(modelCard)
  assert.match(JSON.stringify(modelCard.card), /high/)

  // 8. initConfig 与 loadConfig
  const state2 = join(dir, 'cfg-test')
  const init1 = initConfig(state2)
  assert.equal(init1.created, true)
  assert.equal(initConfig(state2).created, false)
  const loaded = loadConfig(state2)
  assert.equal(loaded.effort, 'xhigh')
  assert.equal(loaded.model, 'gemini-4-neon')

  router.shutdown()
  await sleep(20)
})

test('cli: steward init / --check / status 离线工作正常', t => {
  const dir = makeSandbox(t)
  const stateDir = join(dir, 'st')
  const runV4 = (...args: string[]) => execFileSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', join(repo, 'system/v4.ts'), ...args],
    { cwd: repo, encoding: 'utf8' },
  )
  const initOut = JSON.parse(runV4('steward', 'init', '--dir', stateDir)) as { created: boolean; file: string }
  assert.equal(initOut.created, true)
  assert.equal(existsSync(initOut.file), true)

  const statusOut = JSON.parse(runV4('steward', 'status', '--dir', stateDir)) as { running: boolean; pid: number | null }
  assert.equal(statusOut.running, false)
  assert.equal(statusOut.pid, null)

  // 未填 ownerOpenIds 时 --check 必须 fail-closed 报错
  assert.throws(() => runV4('steward', '--check', '--dir', stateDir))
})
