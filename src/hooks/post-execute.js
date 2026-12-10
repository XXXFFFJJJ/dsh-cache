/**
 * post-execute.js — A 轨大脑：大输出外置（移植自 dsh-token-optimizer src/index.ts:488-566）
 *
 * 纪律（移植自原实现 + DSH_CACHE.md 阶段 1）：
 *   - 只改写工具结果（ToolResult decision.content），绝不触碰 system prompt 与工具定义顺序；
 *   - 守卫：error、非 accept、已有 value/content、PTC 子派发、retrieve_spill 自身 —— 一律原样放行；
 *   - 占位符为确定性文本（无时间戳/UUID），保证前缀缓存字节级稳定；
 *   - 存储失败 catch 后原样放行，不阻塞主循环；
 *   - 控制流：waterfall，await next() 拿原始 decision，返回新 decision 对象（无 ctx.replaceResult API）。
 */

import { spillIdFor } from '../storage/storage-adapter.js'
import { RETRIEVE_TOOL_NAME } from '../tools/retrieve-spill.js'

/** 外置阈值（字符数，可用 config 覆盖；DSH_CACHE.md 阶段 1 暂用 4000） */
const DEFAULT_SPILL_CHARS = 4000

/**
 * 生成确定性占位符（前后无动态信息，字节级稳定）。
 * @param {string} spillId
 * @param {number} originalChars
 */
function buildPlaceholder(spillId, originalChars) {
  return (
    `[内容过长已外置，ID: ${spillId}，请使用 retrieve_spill 工具获取原文。` +
    `原文 ${originalChars} 字符]`
  )
}

/**
 * 注册 post-execute 外置 hook。
 * @param {object} ctx cordis Context
 * @param {object} deps { storage, config, meterAdapter }
 */
export function registerPostExecute(ctx, deps) {
  const { storage, config = {}, meterAdapter } = deps
  const spillChars = Number.isFinite(config.spillChars) && config.spillChars > 0
    ? config.spillChars
    : DEFAULT_SPILL_CHARS

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()

    // —— 守卫（照抄 dsh-token-optimizer src/index.ts:490-499）——
    if (
      result?.isError ||
      decision?.kind !== 'accept' ||
      Object.hasOwn(decision, 'value') ||
      Object.hasOwn(decision, 'content') ||
      exec.parent !== undefined ||
      exec.name === RETRIEVE_TOOL_NAME
    ) {
      return decision
    }

    // 从工具结果本体取文本（照抄 dsh-token-optimizer：result.content + flattenText）；
    // 非纯 text 块的结构化结果放行
    const blocks = result?.content
    if (!Array.isArray(blocks) || blocks.length === 0) return decision
    const text = blocks
      .filter((b) => b?.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
    if (typeof text !== 'string' || text.length === 0) return decision
    if (blocks.some((b) => b?.type !== 'text')) return decision
    if (text.length < spillChars) return decision // 未达阈值：原样通过

    const sessionId = exec.agent?.session.id
    if (sessionId === undefined) return decision

    // —— 外置（原文落盘，失败回退原始 decision）——
    let spillId
    try {
      const parentSessionId = exec.agent?.session.header.parentSession
      spillId = await storage.save(
        String(sessionId),
        parentSessionId === undefined ? undefined : String(parentSessionId),
        text,
      )
      if (spillIdFor(text) !== spillId) {
        throw new Error('SPILL_ID does not match archived content')
      }
    } catch (error) {
      ctx.logger?.warn?.(
        `dsh-cache: spill save failed; keeping ${exec.name} result inline: ${String(error)}`,
      )
      return decision // 失败回退原始输出，不阻塞主循环
    }

    // —— 阶段 0 度量：记录外置事件 ——
    const estimatedSaved = Math.floor((text.length - buildPlaceholder(spillId, text.length).length) / 4)
    ctx.logger?.info?.(
      `[dsh-cache:spill] tool=${exec.name} chars=${text.length} spillId=${spillId} ` +
      `estimatedSavedTokens=${estimatedSaved}`,
    )
    meterAdapter?.recordUsage?.(exec.agent?.session, 'post-execute-spill')

    // —— 返回新 decision：占位符替换原结果；保留 additionalContexts ——
    const placeholder = [{ type: 'text', text: buildPlaceholder(spillId, text.length) }]
    return decision.additionalContexts === undefined
      ? { kind: 'accept', content: placeholder }
      : { kind: 'accept', content: placeholder, additionalContexts: decision.additionalContexts }
  })
}
