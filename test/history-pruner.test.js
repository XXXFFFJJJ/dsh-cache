/**
 * history-pruner 测试（node:test，零 DSH 依赖，fake session）
 * 运行：node --test test/history-pruner.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHistoryPruner, buildPlaceholder } from '../src/core/history-pruner.js'
import { registerAgentPreStep } from '../src/hooks/agent-pre-step.js'

const toolResult = (seq, step, content, extra = {}) => ({
  seq,
  event: {
    type: 'tool/result',
    data: {
      turn: 1, step,
      message: {
        role: 'tool', name: 'read', isError: false,
        source: { kind: 'tool', toolCallId: `call-${seq}`, toolName: 'read' },
        content: content.map((text) => ({ type: 'text', text })),
        ...extra,
      },
      ...(extra.error ? { error: { name: 'X', code: 'Y' } } : {}),
    },
  },
})

const assistant = (seq, text) => ({
  seq, turn: 1, step: 1, text,
})

const big = (n) => 'x'.repeat(n)

test('占位符确定性：同输入同字节', () => {
  assert.equal(buildPlaceholder(5000), buildPlaceholder(5000))
  assert.equal(buildPlaceholder(5000), '[已裁剪的历史输出，原长度: 5000 字符]')
  assert.ok(buildPlaceholder(5000).length < 5000)
})

test('守卫：太小 / 结构化 / error / 最近 / 已裁剪 均保留', () => {
  const p = createHistoryPruner()
  const nodes = [
    toolResult(1, 1, [big(200)]),                                        // 太小（< minChars 300）
    toolResult(2, 1, [{ type: 'image' }, { type: 'text', text: big(5000) }]), // 结构化
    toolResult(3, 1, [big(5000)]),                                      // 正常
  ]
  const { candidates } = p.plan(nodes, 10, [])
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].seq, 3)

  // error 结果
  const errNodes = [toolResult(4, 1, [big(5000)], { isError: true })]
  assert.equal(p.plan(errNodes, 10, []).candidates.length, 0)

  // 最近的结果（age < maxAgeSteps=8）
  const recent = [toolResult(5, 9, [big(5000)])]
  assert.equal(p.plan(recent, 10, []).candidates.length, 0)

  // 已裁剪过（占位符内容）
  const pruned = [toolResult(6, 1, [buildPlaceholder(5000)])]
  const seen = new Set()
  p.plan(pruned, 10, [], seen)
  assert.ok(seen.has(6))
})

test('引用保护：后续 assistant 消息提到 callId 或首行 → 保留', () => {
  const p = createHistoryPruner()
  const nodes = [toolResult(7, 1, [big(5000)])]
  // 提到 callId
  assert.equal(p.plan(nodes, 10, [assistant(8, 'see call-7 for details')]).candidates.length, 0)
  // 提到首行（引擎签名 = 首行 trim 后限长 32；引用串与签名完全一致）
  const nodes2 = [toolResult(9, 1, ['UNIQUE-LINE-'.padEnd(30, 'z'), big(5000)])]
  const signature = 'UNIQUE-LINE-'.padEnd(30, 'z').padEnd(32, 'x')
  assert.equal(p.plan(nodes2, 10, [assistant(10, signature)]).candidates.length, 0)
  // 不提到 → 裁
  assert.equal(p.plan(nodes, 10, [assistant(11, 'nothing relevant')]).candidates.length, 1)
})

test('批量阈值：hook 累积到 minBatchChars 才替换', async () => {
  const appended = []
  const toolEv = toolResult(10, 1, [big(9000)]).event
  const session = {
    header: { id: 's1' },
    surface: { nodes: [10] },
    eventAt(seq) { return seq === 10 ? toolEv : undefined },
    append(type, data, op) { appended.push({ type, data, op }) },
  }
  const agent = { session, phase: { step: 20 } }
  const ctx = { on: (ev, fn) => { ctx._fn = fn }, logger: { info() {}, warn() {} } }
  registerAgentPreStep(ctx, { config: { minBatchChars: 10000 } })

  // 第一轮：节省 ~8995 < 10000 → 不替换
  await ctx._fn({ agent, signal: undefined, step: 20 }, async () => ({ kind: 'enter' }))
  assert.equal(appended.length, 0)

  // 第二轮：surface 多一个 9000 结果 → 累积 ~17990 ≥ 10000 → 批量替换两项（每项 2 个事件）
  const toolEv2 = toolResult(12, 2, [big(9000)]).event
  session.surface.nodes = [10, 12]
  session.eventAt = (seq) => (seq === 10 ? toolEv : seq === 12 ? toolEv2 : undefined)
  await ctx._fn({ agent, signal: undefined, step: 21 }, async () => ({ kind: 'enter' }))
  assert.equal(appended.length, 4) // compaction/prune + tool/result ×2 项
  assert.equal(appended[0].type, 'compaction/prune')
  assert.equal(appended[2].type, 'compaction/prune')
  assert.equal(appended[1].type, 'tool/result')
  assert.deepEqual(appended[1].op, {
    surfaceOp: { op: 'replace', startSeq: 10, endSeq: 10 }, sourceEventSeqs: [10],
  })
  assert.deepEqual(appended[3].op, {
    surfaceOp: { op: 'replace', startSeq: 12, endSeq: 12 }, sourceEventSeqs: [12],
  })
  assert.ok(appended[1].data.message.content[0].text.startsWith('[已裁剪的历史输出'))
  assert.ok(appended[3].data.message.content[0].text.startsWith('[已裁剪的历史输出'))
})

test('写回协议：compaction/prune 影子价格事件先于替换', async () => {
  const appended = []
  const session = {
    header: { id: 's2' }, surface: { nodes: [20] },
    eventAt: () => toolResult(20, 1, [big(12000)]).event,
    append(type, data, op) { appended.push({ type, data, op }) },
  }
  const ctx = { on: (ev, fn) => { ctx._fn = fn }, logger: { info() {}, warn() {} } }
  registerAgentPreStep(ctx, { config: { minBatchChars: 100 } })
  await ctx._fn({ agent: { session, phase: { step: 30 } }, signal: undefined, step: 30 }, async () => ({ kind: 'enter' }))
  assert.equal(appended.length, 2)
  assert.equal(appended[0].type, 'compaction/prune')
  assert.equal(appended[0].data.shadowedTokenCount > 0, true)
  assert.equal(appended[1].data.message.content[0].type, 'text')
})
