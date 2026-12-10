/**
 * token-meter-adapter.js — 阶段 0 度量适配器
 *
 * 封装 DSH 原生 ctx.tokenMeter，提供稳定的 recordUsage 入口。
 * 真实接口（经原生 dsh-token-meter/src/types.ts 核实，0.2.2-rc.5）：
 *   - ctx.tokenMeter.measure(session, requestHeader?) -> TokenMeasurement
 *       字段：{ logRevision, baseline: { kind:'usage'|'estimated'|'none', tokens, usage? },
 *              surfaceDeltaTokens, totalTokens, surfaceTokens,
 *              nodes: [{ seq, tokens, heuristicTokens }] }
 *       —— 没有顶层 tokens/heuristicTokens；真实 usage 在 baseline（kind==='usage'），
 *         与路由无关的固定估算在 baseline.tokens（kind==='estimated'）与 nodes[].heuristicTokens
 *   - ctx.tokenMeter.estimateMessage(message) -> number
 *
 * 度量纪律（DSH_CACHE.md 阶段 0）：
 *   - usage 与 estimated 两种口径分别记录，绝不混加；
 *   - meter 缺失或抛错时回退 chars/4 估算，并标记口径为 estimated。
 */

/** chars/4 回退估算（与 dsh-live-compact-x:2224 的社区惯例一致） */
export function estimateChars(text) {
  return Math.ceil(String(text ?? '').length / 4)
}

/**
 * 创建度量适配器。
 * @param {object} ctx cordis Context（需提供 ctx.tokenMeter 与 ctx.logger）
 */
export function createTokenMeterAdapter(ctx) {
  const meter = () => (ctx.tokenMeter ? ctx.tokenMeter : undefined)

  /** 测量整段会话 surface 的真实 token */
  function measure(session) {
    const m = meter()
    if (!m || typeof m.measure !== 'function') {
      return { kind: 'estimated', totalTokens: 0, note: 'tokenMeter unavailable' }
    }
    try {
      const usage = m.measure(session)
      // 原生 TokenMeasurement 没有顶层 tokens/heuristicTokens（阶段 0 源码核实）：
      // baseline.kind === 'usage' 时 baseline.tokens 为真实 provider usage；
      // 'estimated' 时为启发式锚点；surfaceTokens 为按当前路由计价的 surface 总量。
      const baseline = usage?.baseline
      return {
        kind: baseline?.kind === 'usage' ? 'usage' : 'estimated',
        totalTokens: Number(usage?.totalTokens) || 0,
        baselineTokens: baseline?.tokens,
        surfaceTokens: usage?.surfaceTokens,
        note: 'measured via ctx.tokenMeter',
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-cache: tokenMeter.measure failed: ${String(error)}`)
      return { kind: 'estimated', totalTokens: 0, note: 'measure threw' }
    }
  }

  /** 单条消息估算（占位符/裁剪记账用） */
  function estimateMessage(message) {
    const m = meter()
    if (m && typeof m.estimateMessage === 'function') {
      const n = m.estimateMessage(message)
      if (Number.isFinite(n)) return { kind: 'usage', tokens: n }
    }
    return { kind: 'estimated', tokens: estimateChars(JSON.stringify(message ?? '')) }
  }

  /**
   * 记录一次用量（阶段 0 审计入口）。
   * @param {object} session 会话
   * @param {string} stage 调用阶段标签（post-execute / retrieve / pre-execute ...）
   */
  function recordUsage(session, stage) {
    const usage = measure(session)
    // 真实 token 打印到日志，供阶段 0 基线采集；kind 字段明确口径。
    ctx.logger?.info?.(
      `[dsh-cache:usage] stage=${stage} kind=${usage.kind} ` +
      `totalTokens=${usage.totalTokens} ` +
      `baselineTokens=${usage.baselineTokens ?? '-'} surfaceTokens=${usage.surfaceTokens ?? '-'}`,
    )
    return usage
  }

  return { measure, estimateMessage, recordUsage, estimateChars }
}
