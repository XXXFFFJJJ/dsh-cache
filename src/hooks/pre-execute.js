/**
 * pre-execute.js — B 轨打底（占位，暂不实现缓存）
 *
 * 为幂等工具记忆化（dedupe / 三态缓存）预留的拦截点。
 * 当前仅打印工具名做通路验证，等待下一步指令实现：
 *   - dedupe：工具名+参数完全相同 → TTL 内复用上次结果、不执行工具；
 *   - 工具结果缓存：key = hash(toolName + canonicalArguments + resourceVersion)。
 * 纪律（DSH_CACHE.md 阶段 3）：
 *   - 只允许缓存 read_file / read_json / 无副作用只读查询；shell/write/edit/delete 不缓存；
 *   - 命中缓存必须真实减少上下文消息，否则不能宣称降低了 Token。
 */

export function registerPreExecute(ctx, deps = {}) {
  const { config = {} } = deps

  ctx.on('tools/pre-execute', async (exec, next) => {
    // B 轨通路验证：打印拦截到的工具调用（去重账本留待下一步）
    ctx.logger?.info?.(`[dsh-cache:pre-execute] tool=${exec.name} args=${JSON.stringify(exec.arguments ?? {})}`)
    // TODO(阶段 3): dedupe / 三态缓存判定；未实现前一律放行
    return next()
  })
}
