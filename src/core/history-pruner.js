/**
 * history-pruner.js — A 轨规则引擎：陈旧历史裁剪（纯规则，无 judge）
 *
 * 移植自 dsh-sieve features/forgetting.ts 的规则骨架（剥离 judge 模型部分）：
 *   - 只裁 tool/result surface 节点，System Prompt / 工具定义 / 消息顺序不动；
 *   - 守卫：error 结果、被后续消息引用的结果、最近 maxAgeSteps 步内的结果、
 *     小于 minChars 的结果、已裁剪过的结果 —— 一律保留；
 *   - 批量阈值：累积可节省字符 ≥ minBatchChars 才触发一次批量替换
 *     （dsh-sieve L360：batch lands before one request）；
 *   - 占位符确定性：`[已裁剪的历史输出，原长度: X 字符]`，字节级稳定。
 */

const PRUNED_MARKER = /^\[已裁剪的历史输出/

/** 默认配置 */
export const DEFAULTS = {
  minBatchChars: 10000, // 批量触发阈值（累积可节省字符）
  maxAgeSteps: 8,       // 最近 N 步内的结果保持完整（dsh-sieve 保留最近结果）
  minChars: 300,        // 小于此字符数的结果不追踪（裁了也省不下什么）
  placeholderPrefix: '[已裁剪的历史输出，原长度: ',
  placeholderSuffix: ' 字符]',
}

/** 确定性占位符：仅由原长度决定，字节级稳定（前缀缓存安全） */
export function buildPlaceholder(chars) {
  return `${DEFAULTS.placeholderPrefix}${chars}${DEFAULTS.placeholderSuffix}`
}

/**
 * 扫描一个工具结果的文本内容。
 * @returns {{text: string, allText: boolean, chars: number}} allText=全部块均为 text
 */
function textOf(content) {
  if (!Array.isArray(content)) return { text: '', allText: false, chars: 0 }
  let chars = 0
  let allText = true
  for (const block of content) {
    if (block?.type !== 'text') { allText = false; continue }
    chars += String(block.text ?? '').length
  }
  return { text: content.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).join(''), allText, chars }
}

/**
 * 创建规则引擎。
 * @param {object} [config] 可覆盖 DEFAULTS 的任意字段
 */
export function createHistoryPruner(config = {}) {
  const opts = { ...DEFAULTS, ...config }

  /**
   * 对一个 surface 快照做规划：返回本轮新发现的可裁剪候选。
   * @param {Array<{seq: number, event: object}>} surfaceNodes [{seq, event}]（仅 tool/result）
   * @param {number} currentStep 当前步号（年龄基准）
   * @param {{seq: number, turn: number, step: number, text: string}[]} laterAssistants 候选之后到达的 assistant 消息（引用保护扫描）
   * @param {Set<number>} alreadyPruned 已裁过的 seq（占位符内容不再裁）
   * @returns {{candidates: Array, charsSaved: number}} candidates 带 placeholder
   */
  function plan(surfaceNodes, currentStep, laterAssistants = [], alreadyPruned = new Set()) {
    const candidates = []
    let charsSaved = 0
    for (const { seq, event } of surfaceNodes) {
      if (alreadyPruned.has(seq)) continue
      const data = event?.data
      if (event?.type !== 'tool/result' || !data) continue
      if (data.error) continue // 报错信息保留
      if (data.message?.isError) continue
      const callId = data.message?.source?.toolCallId ?? data.message?.source?.callId
      const { text, allText, chars } = textOf(data.message?.content)
      if (PRUNED_MARKER.test(text)) { alreadyPruned.add(seq); continue } // 已裁剪过（须在 minChars 之前判断）
      if (!allText || chars < opts.minChars) continue // 结构化结果/太小：不裁
      if (currentStep - (data.step ?? 0) < opts.maxAgeSteps) continue // 最近的结果保持完整

      // 引用保护：后续 assistant 消息提到 callId 或结果首行（限长 32，作为可匹配签名）→ 保留
      const firstLine = String(text).split('\n')[0]?.trim().slice(0, 32) ?? ''
      if (callId !== undefined && laterAssistants.some((m) => m.text.includes(String(callId)))) continue
      if (firstLine.length >= 20 && laterAssistants.some((m) => m.text.includes(firstLine))) continue

      const placeholder = buildPlaceholder(chars)
      if (placeholder.length >= chars) continue // 裁了不省钱
      candidates.push({ seq, callId, chars, placeholder })
      charsSaved += chars - placeholder.length
    }
    return { candidates, charsSaved }
  }

  return { plan, buildPlaceholder, DEFAULTS: opts }
}
