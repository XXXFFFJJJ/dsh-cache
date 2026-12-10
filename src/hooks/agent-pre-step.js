/**
 * agent-pre-step.js — A 轨历史裁剪 Hook（写回机制移植自 dsh-sieve L344-346）
 *
 * 关键结论（dsh-sieve 源码核实）：它不修改 pre-step payload 的 messages 数组，
 * 而是直接操作 session 的 durable surface，用原生替换协议写回：
 *   1) session.append('compaction/prune', { shadowedRange, shadowedSeqs, shadowedTokenCount })
 *      —— 影子价格事件，纯消费者（tokenMeter）据此扣减；
 *   2) session.append('tool/result', { ...原事件数据, message: 占位符 },
 *      { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [seq] })
 *      —— surface 节点原地替换，消息顺序与前面内容字节不变（前缀缓存安全）。
 *
 * 批量纪律：累积可节省字符 < minBatchChars 时只记账不替换；
 * 达到阈值才做一次批量替换（dsh-sieve L360 同一语义）。
 */

import { createHistoryPruner } from '../core/history-pruner.js'

/** 每 agent 的批量账本 */
const ledgers = new WeakMap()

/**
 * 注册 agent/pre-step 裁剪 hook。
 * @param {object} ctx cordis Context
 * @param {object} deps { config, meterAdapter? }
 */
export function registerAgentPreStep(ctx, deps = {}) {
  const { config = {}, meterAdapter } = deps
  const pruner = createHistoryPruner(config)

  ctx.on('agent/pre-step', async ({ agent, signal, step }, next) => {
    const session = agent?.session
    if (session === undefined) return next()

    // 1) 枚举 surface 上的 tool/result 节点
    const nodes = []
    for (const seq of session.surface?.nodes ?? []) {
      const event = session.eventAt(seq)
      if (event?.type === 'tool/result') nodes.push({ seq: Number(seq), event })
    }
    if (nodes.length === 0) return next()

    // 2) 候选之后的 assistant 消息（引用保护扫描）
    const laterAssistants = []
    for (const seq of session.surface?.nodes ?? []) {
      const event = session.eventAt(seq)
      if (event?.type === 'assistant/message') {
        laterAssistants.push({
          seq: Number(seq),
          turn: event.data?.turn,
          step: event.data?.step,
          text: (event.data?.message?.content ?? [])
            .filter((b) => b?.type === 'text')
            .map((b) => String(b.text ?? ''))
            .join('\n'),
        })
      }
    }

    // 3) 规划（引擎内已含守卫：error/引用/年龄/已裁剪/结构化）
    // step 缺失时保守跳过（无法证明年龄 → 不裁）
    if (!Number.isFinite(step)) {
      ctx.logger?.info?.('[dsh-cache:prune] step unknown; skipping this pass')
      return next()
    }
    const { candidates, charsSaved } = pruner.plan(nodes, step, laterAssistants)

    // 4) 记账 + 批量阈值
    let ledger = ledgers.get(agent)
    if (ledger === undefined || ledger.config !== pruner.DEFAULTS) {
      ledger = { config: pruner.DEFAULTS, pending: [], chars: 0 }
      ledgers.set(agent, ledger)
    }
    for (const c of candidates) {
      if (!ledger.pending.some((p) => p.seq === c.seq)) {
        ledger.pending.push(c)
        ledger.chars += c.chars - c.placeholder.length
      }
    }

    if (ledger.chars < pruner.DEFAULTS.minBatchChars) {
      ctx.logger?.info?.(`[dsh-cache:prune] accumulating chars=${ledger.chars} (threshold ${pruner.DEFAULTS.minBatchChars})`)
      return next() // 未达阈值：只记账，不动 surface
    }

    // 5) 批量替换（原生协议，逐项存活校验）
    const onSurface = (seq) => (session.surface?.nodes ?? []).includes(seq)
    let applied = 0
    let removedChars = 0
    for (const item of ledger.pending) {
      if (signal?.aborted || !onSurface(item.seq)) continue
      const event = session.eventAt(item.seq)
      if (event?.type !== 'tool/result') continue
      const data = event.data
      const message = data.message
      const tokenCount = meterAdapter
        ? Number(meterAdapter.estimateMessage(message)?.tokens) || 0
        : Math.ceil(item.chars / 4)
      try {
        session.append('compaction/prune', {
          shadowedRange: { start: item.seq, end: item.seq },
          shadowedSeqs: [item.seq],
          shadowedTokenCount: tokenCount,
        })
        session.append('tool/result', {
          ...data,
          message: { ...message, content: [{ type: 'text', text: item.placeholder }] },
        }, {
          surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
          sourceEventSeqs: [item.seq],
        })
        applied += 1
        removedChars += item.chars - item.placeholder.length
      } catch (error) {
        ctx.logger?.warn?.(`dsh-cache: prune replace failed at seq=${item.seq}: ${String(error)}`)
      }
    }
    ledger.pending = []
    ledger.chars = 0
    ctx.logger?.info?.(
      `[dsh-cache:prune] batch applied=${applied} removedChars=${removedChars} ` +
      `(session=${session.header?.id ?? '?'})`,
    )
    return next() // decision 原样放行：surface 替换对当前请求组装生效
  })
}
