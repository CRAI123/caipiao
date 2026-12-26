// ============================================================
// 请求级计量（meter）
//
// 目的：调用次数必须从「真正发出请求的位置」统计，而不是用常量推算。
//   · 区分逻辑步骤（stage）与实际请求（request）
//   · 区分重试（attempt>0）、成功、解析失败、缓存复用
//   · 用量按供应商真实返回记录；缺用量/缺单价显示未知或部分统计，绝不当成免费
// 用法：
//   const meter = createMeter({ kind: 'workflow', game: 'kl8', issue, play })
//   const r = await meter.request({ stage: 'round1', model, messages, parse })
//   meter.markCached('workflow')
//   const s = meter.summary()
// ============================================================
import { callAiRaw } from './ai.js'

/** 单价配置（可选）：仅从服务端环境变量读取，未配置时费用状态为未知 */
export function priceConfig() {
  const hasIn = process.env.LLM_PRICE_INPUT_PER_MTOK != null && process.env.LLM_PRICE_INPUT_PER_MTOK !== ''
  const hasOut = process.env.LLM_PRICE_OUTPUT_PER_MTOK != null && process.env.LLM_PRICE_OUTPUT_PER_MTOK !== ''
  const input = hasIn ? Number(process.env.LLM_PRICE_INPUT_PER_MTOK) : null
  const output = hasOut ? Number(process.env.LLM_PRICE_OUTPUT_PER_MTOK) : null
  const configured = hasIn && hasOut && Number.isFinite(input) && Number.isFinite(output) && (input > 0 || output > 0)
  return {
    configured,
    inputPerMTok: configured ? input : null,
    outputPerMTok: configured ? output : null,
    currency: process.env.LLM_PRICE_CURRENCY || '',
    unit: '每百万 token',
  }
}

const emptyUsage = () => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0, known: 0, unknown: 0 })

function addUsage(acc, usage) {
  if (!usage) {
    acc.unknown += 1
    return acc
  }
  acc.known += 1
  acc.promptTokens += Number(usage.promptTokens || 0)
  acc.completionTokens += Number(usage.completionTokens || 0)
  // 供应商没给 total_tokens 时用输入 + 输出推定，并保留 recognizable 标记
  acc.totalTokens +=
    usage.totalTokens != null ? Number(usage.totalTokens) : Number(usage.promptTokens || 0) + Number(usage.completionTokens || 0)
  return acc
}

/** 费用：单价与用量都齐全才算已知，否则为部分/未知 */
export function costOf(usage) {
  const p = priceConfig()
  const hasAny = usage.known > 0
  const complete = usage.unknown === 0 && usage.known > 0
  if (!p.configured) {
    return {
      status: 'unknown',
      amount: null,
      currency: p.currency || null,
      unit: p.unit,
      note: '未配置单价（LLM_PRICE_INPUT_PER_MTOK / LLM_PRICE_OUTPUT_PER_MTOK），只提供用量，不计算金额',
    }
  }
  if (!hasAny) {
    return {
      status: 'unknown',
      amount: null,
      currency: p.currency || null,
      unit: p.unit,
      note: '供应商未返回 token 用量，费用未知（不视为免费）',
    }
  }
  const amount =
    (usage.promptTokens / 1e6) * p.inputPerMTok + (usage.completionTokens / 1e6) * p.outputPerMTok
  const rounded = Math.round(amount * 1e6) / 1e6
  if (!complete) {
    return {
      status: 'partial',
      amount: rounded,
      currency: p.currency || null,
      unit: p.unit,
      note: `仅 ${usage.known}/${usage.known + usage.unknown} 次请求返回用量，金额为部分统计`,
    }
  }
  return {
    status: 'known',
    amount: rounded,
    currency: p.currency || null,
    unit: p.unit,
    note: `按 ${p.inputPerMTok}/${p.outputPerMTok} ${p.currency || ''}${p.unit} 与供应商返回用量计算`,
  }
}

export function createMeter({ kind = 'workflow', game = '', issue = null, play = null } = {}) {
  const entries = []
  const cached = []

  const meter = {
    kind,
    game,
    issue,
    play,
    /** 从真正发请求的位置调用；parse 返回 null/undefined 记为解析失败 */
    async request({ stage, model, messages, maxTokens = 900, temperature = 0.3, timeoutMs = 0, parse = null, settings = null, attempt = 0 }) {
      const started = Date.now()
      const entry = { stage, model, attempt, ok: false, parseFailed: false, usage: null, ms: 0, error: '', at: new Date().toISOString() }
      try {
        const raw = await callAiRaw({ ...(settings || {}), llmModel: model }, messages, { maxTokens, temperature, timeoutMs })
        entry.ok = true
        entry.usage = raw.usage
        let parsed = null
        if (parse) {
          try {
            parsed = parse(raw.text)
          } catch {
            parsed = null
          }
          entry.parseFailed = !parsed
        }
        return { ok: true, text: raw.text, parsed, parseFailed: entry.parseFailed, usage: raw.usage }
      } catch (e) {
        entry.error = String(e?.message || e).slice(0, 200)
        entry.configError = e?.code === 'LLM_NOT_CONFIGURED'
        return { ok: false, error: entry.error, configError: Boolean(entry.configError) }
      } finally {
        entry.ms = Date.now() - started
        entries.push(entry)
      }
    },
    /** 缓存命中：本次没有新增请求，原生成成本另列 */
    markCached(stage, note = '') {
      cached.push({ stage, note, at: new Date().toISOString() })
    },
    entries: () => entries.slice(),
    summary() {
      const usage = emptyUsage()
      for (const e of entries) addUsage(usage, e.ok ? e.usage : null)
      const stages = new Map()
      for (const e of entries) {
        const s = stages.get(e.stage) || { stage: e.stage, requests: 0, ok: 0, failed: 0, parseFailed: 0, ms: 0 }
        s.requests += 1
        if (e.ok) s.ok += 1
        else s.failed += 1
        if (e.parseFailed) s.parseFailed += 1
        s.ms += e.ms
        stages.set(e.stage, s)
      }
      return {
        kind,
        game,
        issue,
        play,
        logicalSteps: stages.size,
        requests: entries.length,
        newRequests: entries.length,
        retries: entries.filter((e) => e.attempt > 0).length,
        succeeded: entries.filter((e) => e.ok).length,
        failed: entries.filter((e) => !e.ok).length,
        parseFailed: entries.filter((e) => e.parseFailed).length,
        configErrors: entries.filter((e) => e.configError).length,
        cached: cached.length,
        cachedStages: cached.map((c) => c.stage),
        byStage: [...stages.values()],
        usage: {
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          requestsWithUsage: usage.known,
          requestsWithoutUsage: usage.unknown,
          status: usage.known === 0 ? 'unknown' : usage.unknown === 0 ? 'complete' : 'partial',
        },
        cost: costOf(usage),
      }
    },
  }
  return meter
}
