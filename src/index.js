/**
 * index.js — DSH_CACHE 插件入口（cordis apply）
 *
 * 注册顺序：工具 → post-execute → pre-execute。
 * 仅依赖 DSH 原生服务（tools / tokenMeter / dsh-home-paths），不修改
 * system prompt 与工具定义顺序，保证前缀缓存字节级稳定。
 */

// 注：@deepseek-ai/dsh-tools / dsh-session / dsh-home-paths 的裸导入原为 TS 类型
// 合并副作用，JS 运行时不需；真实运行时依赖（defineTool / dshHomePath）已由
// tools/retrieve-spill.js 与 storage/storage-adapter.js 按需导入，并在
// package.json 的 peerDependencies 中声明，由 pnpm 链接进本目录 node_modules。
import { createSpillStorage } from './storage/storage-adapter.js'
import { createTokenMeterAdapter } from './core/token-meter-adapter.js'
import { registerRetrieveTool } from './tools/retrieve-spill.js'
import { registerPostExecute } from './hooks/post-execute.js'
import { registerPreExecute } from './hooks/pre-execute.js'
import { registerAgentPreStep } from './hooks/agent-pre-step.js'

export const name = 'dsh-cache'

/** 本插件用到的原生服务：tools（注册取回工具）、tokenMeter（度量） */
export const inject = ['tools', 'tokenMeter']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config { spillChars?: number, storageRoot?: string }
 */
export async function apply(ctx, config = {}) {
  const storage = createSpillStorage(config.storageRoot)
  const meterAdapter = createTokenMeterAdapter(ctx)

  // 1) 取回工具（必须先注册：post-execute 守卫依赖其名字防死循环）
  registerRetrieveTool(ctx, storage)

  // 2) A 轨：大输出外置
  registerPostExecute(ctx, { storage, config, meterAdapter })

  // 3) B 轨占位（通路验证）
  registerPreExecute(ctx, { config })

  // 4) A 轨：陈旧历史批量裁剪（agent/pre-step，原生 surface 替换协议）
  registerAgentPreStep(ctx, { config, meterAdapter })

  ctx.logger?.info?.('dsh-cache: applied (spill + retrieve_spill + measurement)')
}
