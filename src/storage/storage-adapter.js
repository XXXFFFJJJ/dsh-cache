/**
 * storage-adapter.js — 大输出外置存储（移植自 dsh-token-optimizer src/archive.ts）
 *
 * 核心机制：
 *   - 内容寻址：spillId = `sha256:<sha256(content)>`，同内容幂等；
 *   - 会话隔离：<root>/sessions/<sha256(sessionId)>/artifacts/<digest>.txt；
 *   - 原子写入：tmp 文件（wx, 0600）+ fsync + link() 硬链接，碰撞即报；
 *   - 谱系授权：retrieve 沿 parentSession 向上查（≤64 层），跨谱系拒绝。
 */

import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const SPILL_ID_PATTERN = /^sha256:([a-f0-9]{64})$/
const MAX_LINEAGE_DEPTH = 64

/**
 * 内联移植 @deepseek-ai/dsh-home-paths 的 resolveDshHome + dshHomePath
 * （home-paths/src/index.ts L70-110, L160-162）：优先级 $DSH_HOME > ~/.dsh，
 * 展开 ~/ 与 ~\ 前缀。本地 bundle 零依赖约定：不 import @deepseek-ai/*。
 * @param {...string} segments 追加到 DSH home 的路径段
 * @returns {string} 规范化绝对路径
 */
function dshHomePath(...segments) {
  const raw = process.env.DSH_HOME
  const home = raw !== undefined && raw.trim().length > 0
    ? raw
    : join(homedir(), '.dsh')
  const expanded = home === '~'
    ? homedir()
    : home.startsWith('~/') || home.startsWith('~\\')
      ? join(homedir(), home.slice(2))
      : home
  return join(resolve(expanded), ...segments)
}

/** 内容寻址 spillId（移植 archive.ts:9-11） */
export function spillIdFor(content) {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`
}

function digestFromSpillId(spillId) {
  const match = SPILL_ID_PATTERN.exec(spillId)
  if (match === null) throw new Error('invalid SPILL_ID')
  return match[1]
}

/** 会话目录名：用 sha256(sessionId) 隔离，避免路径注入（移植 archive.ts:18-21） */
function sessionKey(sessionId) {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex')
}

function errorCode(error) {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

export class SpillStorage {
  /** @param {string} root 存储根目录；默认 dshHomePath('dsh-cache-spill') */
  constructor(root = dshHomePath('dsh-cache-spill')) {
    if (root.trim().length === 0) throw new Error('storageRoot must not be blank')
    this.root = resolve(root)
  }

  #sessionDir(sessionId) {
    return join(this.root, 'sessions', sessionKey(sessionId))
  }

  #artifactPath(sessionId, digest) {
    return join(this.#sessionDir(sessionId), 'artifacts', `${digest}.txt`)
  }

  #lineagePath(sessionId) {
    return join(this.#sessionDir(sessionId), 'lineage.json')
  }

  /** 原子写入（移植 archive.ts:57-78）：tmp + fsync + link，碰撞校验内容一致 */
  async #writeAtomically(path, content) {
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try {
        await handle.writeFile(content, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      try {
        await link(temporary, path)
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error
        const existing = await readFile(path, 'utf8')
        if (existing !== content) throw new Error('spill archive collision or corrupted artifact')
      }
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }

  async #recordSession(sessionId, parentSessionId) {
    const directory = this.#sessionDir(sessionId)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const lineage = { parentSessionId: parentSessionId ?? null }
    await this.#writeAtomically(this.#lineagePath(sessionId), JSON.stringify(lineage))
  }

  /**
   * 保存原文，返回 spillId。
   * @returns {Promise<string>} `sha256:<64hex>`
   */
  async save(sessionId, parentSessionId, content) {
    const spillId = spillIdFor(content)
    // 显式形状校验（用户要求）：落盘 ID 必须严格匹配 ^sha256:[0-9a-f]{64}$
    if (!SPILL_ID_PATTERN.test(spillId)) {
      throw new Error(`SPILL_ID ${spillId} does not match ^sha256:[0-9a-f]{64}$`)
    }
    // 保存时二次校验（移植 archive.ts:94）
    if (spillIdFor(content) !== spillId) throw new Error('SPILL_ID does not match content')
    await this.#recordSession(sessionId, parentSessionId)
    const artifactDir = join(this.#sessionDir(sessionId), 'artifacts')
    await mkdir(artifactDir, { recursive: true, mode: 0o700 })
    await this.#writeAtomically(this.#artifactPath(sessionId, digestFromSpillId(spillId)), content)
    return spillId
  }

  /** 读取谱系：返回 parentSessionId（缺失或 null 返回 undefined；损坏抛错） */
  async #parentOf(sessionId) {
    try {
      const raw = await readFile(this.#lineagePath(sessionId), 'utf8')
      const parsed = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || !('parentSessionId' in parsed)) {
        throw new Error('spill archive lineage is corrupt')
      }
      const parent = parsed.parentSessionId
      if (parent === null) return undefined
      if (typeof parent !== 'string' || parent.length === 0) {
        throw new Error('spill archive lineage is corrupt')
      }
      return parent
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined
      throw error
    }
  }

  /**
   * 谱系取回（移植 archive.ts:126-152）：
   * 从 ownerSessionId 沿 parentSession 向上找 artifact，每层做内容完整性校验；
   * fallbackParent（调用方声明的父会话）优先于 lineage.json；防环。
   * @returns {Promise<string>} 完整原文
   */
  async #retrieveFull(ownerSessionId, parentSessionId, spillId) {
    const digest = digestFromSpillId(spillId)
    const visited = new Set()
    let candidate = ownerSessionId
    let fallbackParent = parentSessionId

    for (let depth = 0; candidate !== undefined && depth < MAX_LINEAGE_DEPTH; depth += 1) {
      if (visited.has(candidate)) throw new Error('spill archive lineage contains a cycle')
      visited.add(candidate)

      try {
        const content = await readFile(this.#artifactPath(candidate, digest), 'utf8')
        if (spillIdFor(content) !== spillId) {
          throw new Error('spill archive content failed integrity verification')
        }
        return content
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error
      }

      if (candidate === ownerSessionId && fallbackParent !== undefined) {
        candidate = fallbackParent
        fallbackParent = undefined
      } else {
        candidate = await this.#parentOf(candidate)
      }
    }

    throw new Error('SPILL_ID is unavailable for this session lineage')
  }

  /**
   * 取回完整原文（移植 archive.ts:126-152，谱系授权 + 完整性校验）。
   * 切片由工具层负责——不传偏移即返回全文。
   * @returns {Promise<string>}
   */
  async retrieve(sessionId, parentSessionId, spillId) {
    return this.#retrieveFull(sessionId, parentSessionId, spillId)
  }

  /** grep 检索（轻量实现：按行过滤全文，供模型按关键词取回相关片段） */
  async grep(sessionId, parentSessionId, spillId, pattern, limit = 50) {
    const original = await this.#retrieveFull(sessionId, parentSessionId, spillId)
    const re = new RegExp(pattern)
    const matches = original.split('\n').filter((l) => re.test(l))
    return { matches: matches.slice(0, limit), totalMatches: matches.length }
  }

  /**
   * 码点切片（移植工具层分段语义，limit 上限 8192，默认 4000）。
   * @returns {{content: string, offset: number, totalChars: number, hasMore: boolean}}
   */
  sliceSpill(original, offset, limit) {
    const points = Array.from(original)
    const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 8192) : 4000
    const content = points.slice(safeOffset, safeOffset + safeLimit).join('')
    return {
      content,
      offset: safeOffset,
      totalChars: points.length,
      hasMore: safeOffset + content.length < points.length,
    }
  }
}

export function createSpillStorage(root) {
  return new SpillStorage(root)
}
