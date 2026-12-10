/**
 * retrieve-spill.js — 独立取回工具（移植自 dsh-token-optimizer src/index.ts:275-340）
 *
 * 模型按 spillId 取回外置原文：
 *   - 支持分段读取（offset/limit，limit 上限 8192，按 Unicode 码点）；
 *   - 自带谱系授权（跨谱系拒绝）；
 *   - 不产生死循环：post-execute 守卫跳过本工具自身输出。
 *
 * 零依赖约定（本地 bundle 不 import @deepseek-ai/*）：
 *   defineTool 只是「参数/输出 spec → JSON Schema + execute 校验包装」，
 *   这里直接手写完整 JSON Schema 并产出 registry 接受的 ToolDefinition 对象，
 *   仅在 execute 入口做最小参数校验（sha256 ID 形状）。
 */

export const RETRIEVE_TOOL_NAME = 'retrieve_spill'

/** 最小参数校验：spillId 必须是 sha256:<64hex> */
function invalidArgs(spillId) {
  return (
    `retrieve_spill: invalid arguments (spillId must be sha256:<64 hex chars>; got `
    + `${JSON.stringify(spillId) ?? 'undefined'}). `
    + 'If it looks almost right, check for a duplicated segment or extra characters — '
    + 'the ID must be exactly 64 hex characters.'
  )
}

export function buildRetrieveTool(storage) {
  return {
    name: RETRIEVE_TOOL_NAME,
    description:
      'Retrieve an exact archived spill by SPILL_ID in bounded character windows. ' +
      'Use this when a tool result was too large and was replaced with a placeholder. ' +
      'Copy the SPILL_ID exactly: it is sha256: followed by EXACTLY 64 hex characters — ' +
      'do not add, drop, or repeat any characters.',
    // 完整 JSON Schema（defineTool 的 parameterSchemaSpecToJsonSchema 输出形态）
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        spillId: {
          type: 'string',
          description: 'The SPILL_ID displayed by the placeholder (sha256:<64hex>).',
        },
        offset: {
          type: 'integer',
          description: 'Zero-based Unicode code-point offset. Values below zero use zero.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum Unicode code points to return. Capped at 8192 (default 4000).',
        },
      },
      required: ['spillId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          spillId: { type: 'string' },
          content: { type: 'string' },
          offset: { type: 'integer' },
          totalChars: { type: 'integer' },
          hasMore: { type: 'boolean' },
        },
        // 注册表 JSON Schema 方言：required 只能放在根级数组，不能挂在属性内
        required: ['spillId', 'content', 'offset', 'totalChars', 'hasMore'],
      },
      render(args, value) {
        const end = value.offset + value.content.length
        const header = `Retrieved chars ${value.offset}-${end} of ${value.totalChars}.`
        return [{ type: 'text', text: `${header}\n${value.content}` }]
      },
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted?.()
      // 抄写容错：剥掉模型复制长 hex 时可能混入的空白/换行，随后仍严格校验 64 hex
      const spillId = String(args?.spillId ?? '').replace(/\s+/g, '')
      if (!/^sha256:[a-f0-9]{64}$/.test(spillId)) {
        throw new Error(invalidArgs(args?.spillId))
      }
      const sessionId = exec.agent?.session.id
      if (sessionId === undefined) throw new Error('retrieve_spill requires a session owner')

      const parentSessionId = exec.agent?.session.header.parentSession
      const original = await storage.retrieve(
        String(sessionId),
        parentSessionId === undefined ? undefined : String(parentSessionId),
        spillId,
      )
      const result = storage.sliceSpill(original, args.offset ?? 0, args.limit ?? 4000)
      return {
        spillId,
        content: result.content,
        offset: result.offset,
        totalChars: result.totalChars,
        hasMore: result.hasMore,
      }
    },
  }
}

/** 注册入口（供 index.js 调用） */
export function registerRetrieveTool(ctx, storage) {
  ctx.tools.register(buildRetrieveTool(storage))
}
