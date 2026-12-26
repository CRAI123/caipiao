// ============================================================
// 开奖后复盘 Agent · 调查循环（服务端协议校验 + 只读工具调度）
//
// 硬约束（全部计入额度，含重试）：
//   · 每个事件最多 3 次模型请求、2 次工具执行、总耗时 20 秒
//   · 每次只允许「一个工具请求」或「一条结论」，不做固定工具全跑
//   · 最后一次请求只允许提交结论
//   · 超时 / 无效 JSON / 未知工具 / 重复动作 / 越权 / 伪造证据 / 预算不足 → 停止并记录原因
//   · 模型不得把程序已确认的硬错误改判为正常
// ============================================================
import { AGENT_SYSTEM_PROMPT, runtimeInstruction, AGENT_LIMITS, TOOL_CATALOG } from './prompt.js'

const VERDICTS = ['OK', 'ISSUE', 'NEED_DATA']
const TOOL_ARGS = {
  check_data_quality: {},
  audit_predictions: {},
  get_call_usage: {},
  compare_models: { window: [1, 20] },
  get_review_history: { window: [1, 20] },
  run_backtest: { window: [1, 60] },
}

/** 严格解析：只接受单个 JSON 对象，不接受代码围栏、前后说明、数组、多余字段 */
export function parseStrictJson(text) {
  const raw = String(text || '').trim()
  if (!raw || raw.includes('```')) return { ok: false, reason: '不是单个 JSON 对象（含围栏或为空）' }
  if (!raw.startsWith('{') || !raw.endsWith('}')) return { ok: false, reason: '不是单个 JSON 对象（含前后说明）' }
  let obj
  try {
    obj = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'JSON 解析失败' }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, reason: '顶层必须是对象' }
  return { ok: true, obj }
}

/** 校验工具动作：白名单、参数类型与范围、拒绝多余字段 */
export function validateToolAction(obj, allowedTools) {
  const keys = Object.keys(obj)
  if (keys.some((k) => !['action', 'name', 'args'].includes(k))) return { ok: false, reason: '工具动作含多余字段' }
  if (obj.action !== 'tool') return { ok: false, reason: 'action 非法' }
  if (typeof obj.name !== 'string' || !obj.name) return { ok: false, reason: '缺少工具名' }
  if (!allowedTools.includes(obj.name)) return { ok: false, reason: `工具不在白名单：${obj.name}` }
  const args = obj.args == null ? {} : obj.args
  if (typeof args !== 'object' || Array.isArray(args)) return { ok: false, reason: 'args 必须是对象' }
  const spec = TOOL_ARGS[obj.name] || {}
  for (const [k, v] of Object.entries(args)) {
    if (!(k in spec)) return { ok: false, reason: `工具 ${obj.name} 不接受参数 ${k}` }
    const [lo, hi] = spec[k]
    if (!Number.isInteger(v) || v < lo || v > hi) return { ok: false, reason: `参数 ${k} 必须是 ${lo}-${hi} 的整数` }
  }
  return { ok: true, name: obj.name, args }
}

/** 校验结论动作：枚举、长度、证据归属 */
export function validateFinishAction(obj, knownEvidence) {
  const keys = Object.keys(obj)
  const allowed = ['action', 'verdict', 'summary', 'findings', 'missing', 'next_check']
  if (keys.some((k) => !allowed.includes(k))) return { ok: false, reason: '结论含多余字段' }
  if (obj.action !== 'finish') return { ok: false, reason: 'action 非法' }
  if (!VERDICTS.includes(obj.verdict)) return { ok: false, reason: 'verdict 必须是 OK / ISSUE / NEED_DATA' }
  const summary = String(obj.summary || '').trim()
  if (!summary || summary.length > 300) return { ok: false, reason: 'summary 为空或超过 300 字' }
  const findings = obj.findings == null ? [] : obj.findings
  if (!Array.isArray(findings) || findings.length > 6) return { ok: false, reason: 'findings 必须是数组且不超过 6 条' }
  const normalized = []
  for (const f of findings) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, reason: 'findings 每条必须是对象' }
    if (Object.keys(f).some((k) => !['fact', 'evidence_ids'].includes(k))) return { ok: false, reason: 'findings 含多余字段' }
    const fact = String(f.fact || '').trim()
    if (!fact || fact.length > 200) return { ok: false, reason: 'findings.fact 为空或超过 200 字' }
    const ids = f.evidence_ids
    if (!Array.isArray(ids) || !ids.length || ids.length > 4) return { ok: false, reason: '每条事实必须引用 1-4 条证据' }
    for (const id of ids) {
      if (typeof id !== 'string' || !knownEvidence.has(id)) return { ok: false, reason: `虚构或跨事件的证据编号：${id}` }
    }
    normalized.push({ fact, evidenceIds: [...new Set(ids)] })
  }
  if (!normalized.length && obj.verdict !== 'NEED_DATA') {
    return { ok: false, reason: '没有证据就不能断言正常或异常（findings 为空时只能是 NEED_DATA）' }
  }
  const missing = Array.isArray(obj.missing) ? obj.missing.slice(0, 4).map((s) => String(s).slice(0, 80)) : []
  const nextCheck = obj.next_check ? String(obj.next_check).slice(0, 200) : ''
  return { ok: true, verdict: obj.verdict, summary: summary, findings: normalized, missing, nextCheck }
}

const checksText = (checks) =>
  (checks || [])
    .map((c) => `- [${c.level}] ${c.code}：${c.text}`)
    .join('\n') || '- （无规则检查结果）'

const evidenceText = (evidence) =>
  (evidence || []).map((e) => `- ${e.id}（${e.source}）：${e.summary}`).join('\n') || '- （暂无证据）'

const transcriptText = (trace) =>
  (trace || [])
    .filter((t) => t.type === 'tool')
    .map((t) => `- 已执行 ${t.name}：${t.summary || ''}`)
    .join('\n')

/**
 * 运行一次调查（不接触数据库、不发网络请求——网关与工具都由调用方注入）
 * gateway: async ({ messages, maxTokens, temperature }) => string
 * tools: { name: async (args) => ({ summary, data }) }
 */
export async function runInvestigation({
  scope,
  checks = [],
  initialEvidence = [],
  tools = {},
  gateway,
  limits = AGENT_LIMITS,
  clock = Date.now,
  hardError = false,
} = {}) {
  const started = clock()
  const evidence = initialEvidence.map((e) => ({ ...e }))
  const known = new Set(evidence.map((e) => e.id))
  const trace = []
  const used = new Set()
  let modelCalls = 0
  let toolCalls = 0
  let stopReason = ''
  let final = null
  let repairNote = ''
  let repairUsed = 0
  const allowedTools = Object.keys(TOOL_CATALOG).filter((n) => typeof tools[n] === 'function')

  const elapsed = () => clock() - started

  const stop = (reason) => {
    stopReason = reason
  }

  while (modelCalls < limits.maxModelRequests) {
    if (elapsed() > limits.totalMs) {
      stop('timeout')
      break
    }
    const remainingRequests = limits.maxModelRequests - modelCalls
    const userContent = [
      runtimeInstruction({
        scope,
        allowedTools,
        remainingRequests,
        remainingToolCalls: limits.maxToolCalls - toolCalls,
      }),
      '',
      '【程序规则检查】',
      checksText(checks),
      '',
      '【已有证据】',
      evidenceText(evidence),
      '',
      trace.some((t) => t.type === 'tool') ? `【已执行工具】\n${transcriptText(trace)}` : '',
      repairNote ? `\n【上一轮输出不合规】${repairNote}` : '',
      remainingRequests === 1 ? '\n【注意】本次是最后一次模型请求，只能提交结论。' : '',
    ]
      .filter((s) => s !== '')
      .join('\n')

    let text = ''
    const callStarted = clock()
    try {
      text = await gateway({
        messages: [
          { role: 'system', content: AGENT_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        maxTokens: 700,
        temperature: 0.2,
      })
      modelCalls += 1
    } catch (e) {
      modelCalls += 1
      trace.push({
        type: 'model',
        ok: false,
        latencyMs: clock() - callStarted,
        error: String(e?.message || e).slice(0, 160),
      })
      if (clock() - started > limits.totalMs) stop('timeout')
      else stop('gateway_error')
      break
    }
    trace.push({ type: 'model', ok: true, latencyMs: clock() - callStarted, chars: String(text || '').length })

    const parsed = parseStrictJson(text)
    if (!parsed.ok) {
      if (repairUsed < 1 && modelCalls < limits.maxModelRequests) {
        repairUsed += 1
        repairNote = `${parsed.reason}。请只输出一个 JSON 对象，不要代码围栏与任何说明。`
        continue
      }
      stop('invalid_json')
      break
    }

    const action = parsed.obj.action
    if (action === 'tool') {
      // 最后一次请求只允许提交结论
      if (modelCalls >= limits.maxModelRequests) {
        stop('final_request_tool')
        break
      }
      if (toolCalls >= limits.maxToolCalls) {
        stop('tool_budget_exhausted')
        break
      }
      const v = validateToolAction(parsed.obj, allowedTools)
      if (!v.ok) {
        if (repairUsed < 1 && modelCalls < limits.maxModelRequests) {
          repairUsed += 1
          repairNote = `${v.reason}。只能从白名单工具里选一个，参数留空或不填。`
          continue
        }
        stop('invalid_tool_action')
        break
      }
      const key = `${v.name}:${JSON.stringify(v.args)}`
      if (used.has(key)) {
        stop('repeated_action')
        break
      }
      used.add(key)
      const toolStarted = clock()
      try {
        const res = await tools[v.name](v.args)
        toolCalls += 1
        const id = `E${evidence.length + 1}`
        const summary = String(res?.summary || '').slice(0, 300)
        evidence.push({ id, source: v.name, summary, data: res?.data ?? null, at: new Date(clock()).toISOString() })
        known.add(id)
        trace.push({
          type: 'tool',
          name: v.name,
          args: v.args,
          ok: true,
          evidenceId: id,
          summary,
          latencyMs: clock() - toolStarted,
        })
      } catch (e) {
        toolCalls += 1
        trace.push({
          type: 'tool',
          name: v.name,
          args: v.args,
          ok: false,
          error: String(e?.message || e).slice(0, 160),
          latencyMs: clock() - toolStarted,
        })
        stop('tool_error')
        break
      }
      continue
    }

    if (action === 'finish') {
      const v = validateFinishAction(parsed.obj, known)
      if (!v.ok) {
        if (repairUsed < 1 && modelCalls < limits.maxModelRequests) {
          repairUsed += 1
          repairNote = `${v.reason}。`
          continue
        }
        stop(/证据/.test(v.reason) ? 'forged_evidence' : 'invalid_finish')
        break
      }
      final = {
        verdict: v.verdict,
        summary: v.summary,
        findings: v.findings,
        missing: v.missing,
        nextCheck: v.nextCheck,
        overridden: false,
      }
      // 程序已确认的硬错误不允许被改判为正常
      if (hardError && final.verdict === 'OK') {
        final.verdict = 'ISSUE'
        final.overridden = true
        final.summary = `${final.summary}（程序已确认硬错误，正常结论不予采纳）`.slice(0, 300)
      }
      break
    }

    if (repairUsed < 1 && modelCalls < limits.maxModelRequests) {
      repairUsed += 1
      repairNote = 'action 只能是 tool 或 finish。'
      continue
    }
    stop('invalid_action')
    break
  }

  if (!final) {
    final = {
      verdict: 'NEED_DATA',
      summary: stopText(stopReason),
      findings: [],
      missing: [],
      nextCheck: '',
      overridden: false,
    }
  }

  return {
    ...final,
    stopReason: stopReason || (final ? 'finished' : 'unknown'),
    modelCalls,
    toolCalls,
    elapsedMs: elapsed(),
    trace,
    evidence: evidence.map(({ id, source, summary }) => ({ id, source, summary })),
    withinBudget: modelCalls <= limits.maxModelRequests && toolCalls <= limits.maxToolCalls && elapsed() <= limits.totalMs,
  }
}

function stopText(reason) {
  const map = {
    timeout: '调查超时，未能在时间预算内得出结论，缺证据的部分留待人工核对。',
    gateway_error: '模型网关调用失败，本次没有形成结论，只能用程序规则检查结果。',
    invalid_json: '模型输出不是合法的单个 JSON 对象，本次结论不采纳。',
    invalid_tool_action: '模型请求了不允许的工具或参数，已中止调查。',
    repeated_action: '模型重复请求相同查询，已中止调查。',
    forged_evidence: '模型引用了不存在的证据编号，结论不采纳。',
    final_request_tool: '最后一次请求未提交结论，已中止调查。',
    tool_budget_exhausted: '工具执行额度已用尽，未能得出结论。',
    tool_error: '只读工具执行失败，未能得出结论。',
    invalid_finish: '结论文本不合规，本次结论不采纳。',
    invalid_action: '模型返回了未知动作，本次结论不采纳。',
  }
  return map[reason] || '未形成可采信的结论，缺证据部分留待人工核对。'
}
