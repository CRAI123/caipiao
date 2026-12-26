// ============================================================
// 服务端 AI 调用（Vercel Serverless Functions）
//
// 密钥只从服务端安全配置读取，仓库内不再保存任何明文密钥或兜底密钥：
//   1) Neon admin_config 表的共享大模型配置（后台「设置」页保存，现有方式）
//   2) 服务端环境变量 LLM_API_KEY（可配合 LLM_BASE_URL / LLM_MODEL / LLM_REVIEW_MODEL）
// 读不到密钥时：模型调用直接禁用并抛出脱敏提示；本地程序检查（结构校验、回测、
// 概率核算、规则检查）照常可用，不会因为缺密钥而整站不可用。
// ============================================================
import { getSql, readConfig } from './neon.js'

// 非凭据默认值：接口地址与模型名可以写在代码里（它们不是秘密），密钥绝不可以。
const DEFAULTS = {
  llmBaseUrl: 'https://3hdmx.com/v1',
  llmModel: 'gpt-6.1-terra',
  llmReviewModel: 'gpt-6-sol',
}

export const LLM_MISSING_KEY =
  '大模型未配置：请在后台「设置」页保存共享大模型配置，或配置服务端环境变量 LLM_API_KEY。未配置时模型相关功能停用，本地程序检查不受影响。'

/** 配置缺失：调用方按「模型不可用」处理，不当作普通网络错误重试 */
export class LlmConfigError extends Error {
  constructor(message = LLM_MISSING_KEY) {
    super(message)
    this.name = 'LlmConfigError'
    this.code = 'LLM_NOT_CONFIGURED'
  }
}

/** 脱敏：任何可能回显到响应/日志的文本都先过一遍，避免带出密钥 */
export function redact(text) {
  return String(text ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{6,}/gi, '$1***')
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/((?:llmKey|api[_-]?key)"?\s*[:=]\s*"?)[^",}\s]{6,}/gi, '$1***')
    .slice(0, 400)
}

// 旧默认模型 → 新默认模型的一次性映射：库里还存着旧默认值时按新默认执行，
// 管理员在后台显式改成其它模型则保持不动。
const LEGACY_MODEL_MAP = { 'claude-sonnet-5': 'gpt-6.1-terra' }

export function isLlmConfigured(settings) {
  return Boolean(settings && String(settings.llmKey || '').trim())
}

/**
 * 解析大模型配置：共享配置（数据库）→ 环境变量 → 无（禁用调用）
 * 返回 { llmBaseUrl, llmKey, llmModel, llmReviewModel, source: 'db'|'env'|'none' }
 */
export async function resolveLlmSettings() {
  try {
    const sql = getSql()
    const raw = await readConfig(sql, 'shared_llm_config')
    if (raw) {
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (obj && String(obj.llmKey || '').trim()) {
        const stored = obj.llmModel || DEFAULTS.llmModel
        return {
          llmBaseUrl: obj.llmBaseUrl || DEFAULTS.llmBaseUrl,
          llmKey: String(obj.llmKey).trim(),
          llmModel: LEGACY_MODEL_MAP[stored] || stored,
          llmReviewModel: obj.llmReviewModel || DEFAULTS.llmReviewModel,
          source: 'db',
        }
      }
    }
  } catch {
    /* Neon 不可达：继续尝试环境变量 */
  }
  const envKey = String(process.env.LLM_API_KEY || '').trim()
  if (envKey) {
    return {
      llmBaseUrl: process.env.LLM_BASE_URL || DEFAULTS.llmBaseUrl,
      llmKey: envKey,
      llmModel: process.env.LLM_MODEL || DEFAULTS.llmModel,
      llmReviewModel: process.env.LLM_REVIEW_MODEL || DEFAULTS.llmReviewModel,
      source: 'env',
    }
  }
  return {
    llmBaseUrl: process.env.LLM_BASE_URL || DEFAULTS.llmBaseUrl,
    llmKey: '',
    llmModel: process.env.LLM_MODEL || DEFAULTS.llmModel,
    llmReviewModel: process.env.LLM_REVIEW_MODEL || DEFAULTS.llmReviewModel,
    source: 'none',
  }
}

/**
 * 调用大模型并返回原文 + 用量。
 * settings: { llmBaseUrl, llmKey, llmModel }
 * 返回 { text, usage: {promptTokens, completionTokens, totalTokens}|null, model }
 */
export async function callAiRaw(settings, messages, { maxTokens = 2000, temperature = 0.3, timeoutMs = 0 } = {}) {
  const key = String(settings?.llmKey || '').trim()
  if (!key) throw new LlmConfigError()
  const base = String(settings.llmBaseUrl || DEFAULTS.llmBaseUrl).replace(/\/+$/, '')
  const model = settings.llmModel || DEFAULTS.llmModel
  const controller = timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null
  let timer = null
  if (controller) timer = setTimeout(() => controller.abort(), timeoutMs)
  let res
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      ...(controller ? { signal: controller.signal } : {}),
    })
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error(`大模型请求超时（>${Math.round(timeoutMs / 1000)}s，已中止）`)
    throw new Error(redact(`大模型请求失败：${e?.message || e}`))
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(redact(`大模型接口 HTTP ${res.status}${detail ? `：${detail.slice(0, 200)}` : ''}`))
  }
  const data = await res.json().catch(() => null)
  const text = data?.choices?.[0]?.message?.content
  if (!text) throw new Error('大模型返回内容为空')
  const u = data?.usage || null
  const usage =
    u && (u.prompt_tokens != null || u.completion_tokens != null || u.total_tokens != null)
      ? {
          promptTokens: numOrNull(u.prompt_tokens),
          completionTokens: numOrNull(u.completion_tokens),
          totalTokens: numOrNull(u.total_tokens),
        }
      : null
  return { text: String(text).trim(), usage, model: data?.model || model }
}

const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)

/** 原有调用方读字符串的兼容入口 */
export async function callAi(settings, messages, opts = {}) {
  const { text } = await callAiRaw(settings, messages, opts)
  return text
}
