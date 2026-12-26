// ============================================================
// 开奖后复盘 Agent · 编排入口
//
// 两段职责，彼此独立：
//   1) publishAfterBackfill：开奖回填完成后生成只读快照 + 程序规则检查；正常期只写库，
//      不调用任何模型；只有确认需要调查的异常才入队事件。
//   2) runAgentEvents：独立执行路径消费待处理事件（受保护的手动入口/独立定时），
//      不串进原有 60 秒选号或推送流程。
// Agent 只写独立审计表，不改业务表、不改权重、不发消息、不发版。
// ============================================================
import { GAME_RULES, RULE_VERSION, SNAPSHOT_VERSION, EVENT_KINDS, evaluateRules, beijingNow, playLabel } from './rules.js'
import { AGENT_LIMITS, AUDIT_VERSION } from './prompt.js'
import { runInvestigation } from './runner.js'
import { createReadOnlyTools } from './tools.js'
import {
  agentAllowed,
  claimEvent,
  enqueueEvent,
  finishEvent,
  latestRuleResult,
  listEvents,
  listPending,
  loadAgentConfig,
  saveEvidence,
  saveLedger,
  saveRuleResult,
  reserveBudget,
  settleBudget,
  countPending,
} from './store.js'
import { createMeter } from '../meter.js'
import { isLlmConfigured, resolveLlmSettings } from '../ai.js'
import { loadPatrol } from './patrol.js'

const safeJson = (v) => {
  if (v == null) return null
  if (typeof v === 'object') return v
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}

/** 快乐8 完整成功路径的实际请求基准（首轮 9 + 复核 3 + 终审 1 + 独立复核 1） */
export const KL8_EXPECTED_REQUESTS = 14

/** 采集只读快照：只读，不写业务表 */
export async function buildSnapshot({ sql, game, draws = [], play, now = Date.now() }) {
  const g = GAME_RULES[game]
  const scopePlay = Number.isInteger(play) ? play : g?.defaultPlay ?? 0
  const latest = draws[0] || null
  const prev = draws[1] || null
  const drawId = Number(latest?.id)
  const out = {
    game,
    play: scopePlay,
    playLabel: playLabel(game, scopePlay),
    drawId: Number.isFinite(drawId) ? drawId : null,
    latest: latest
      ? {
          issue: String(latest.id),
          date: latest.date || null,
          prevIssue: prev?.id != null ? String(prev.id) : null,
        }
      : null,
    now: beijingNow(now),
    ruleVersion: RULE_VERSION,
    snapshotVersion: SNAPSHOT_VERSION,
    auditVersion: AUDIT_VERSION,
    predictions: [],
    snapshots: [],
    duplicates: [],
    backfill: { total: 0, scored: 0, missing: [] },
    callStats: null,
    expectedRequests: game === 'kl8' ? KL8_EXPECTED_REQUESTS : null,
    playScopeUnknown: false,
  }
  if (!Number.isFinite(drawId) || !sql) return out

  let predRows = []
  let snapRows = []
  let runRows = []
  try {
    predRows = await sql`
      SELECT source, picks, scored, created_at, updated_at
      FROM learning_predictions WHERE game = ${game} AND draw_id = ${drawId}`
  } catch {
    predRows = []
  }
  try {
    snapRows = await sql`
      SELECT play, source, picks, meta, snapshot_version, created_at
      FROM audit_prediction_snapshots WHERE game = ${game} AND draw_id = ${drawId}`
  } catch {
    snapRows = []
  }
  try {
    runRows =
      game === 'kl8'
        ? await sql`SELECT play, result, status FROM kl8_ai_deep_runs WHERE draw_id = ${drawId}`
        : await sql`SELECT result, status FROM digit_ai_runs WHERE game = ${game} AND draw_id = ${drawId}`
  } catch {
    runRows = []
  }

  const snapKey = new Map(snapRows.map((r) => [`${Number(r.play || 0)}|${r.source}`, r]))
  out.snapshots = snapRows.map((r) => {
    const meta = safeJson(r.meta) || {}
    return {
      play: Number(r.play || 0),
      source: r.source,
      snapshotVersion: r.snapshot_version,
      snapAt: meta.at || (r.created_at ? new Date(r.created_at).toISOString() : null),
      pickCount: Array.isArray(safeJson(r.picks)) ? safeJson(r.picks).length : null,
    }
  })
  out.predictions = predRows.map((r) => {
    const snap = snapKey.get(`${scopePlay}|${r.source}`) || null
    const meta = safeJson(snap?.meta) || {}
    return {
      source: r.source,
      play: scopePlay,
      scored: Boolean(r.scored),
      snapAt: meta.at || (snap?.created_at ? new Date(snap.created_at).toISOString() : null),
      snapshotMatch: snap ? JSON.stringify(safeJson(snap.picks)) === JSON.stringify(safeJson(r.picks)) : null,
      versionStale: Boolean(meta.schema && r.source.startsWith('ai:') && Number(meta.schema) < 6),
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    }
  })
  out.backfill = {
    total: out.predictions.length,
    scored: out.predictions.filter((p) => p.scored).length,
    missing: out.predictions.filter((p) => !p.scored).map((p) => p.source),
  }
  out.playScopeUnknown = out.predictions.length > 0 && out.snapshots.length === 0

  const counts = new Map()
  for (const p of out.predictions) counts.set(p.source, (counts.get(p.source) || 0) + 1)
  out.duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([source, count]) => ({ source, count }))

  const run = runRows?.[0] || null
  const result = safeJson(run?.result) || null
  const stats = safeJson(result?.callStats) || null
  out.callStats = stats
    ? {
        requests: stats.requests ?? null,
        retries: stats.retries ?? null,
        cached: stats.cached ?? null,
        failed: stats.failed ?? null,
        parseFailed: stats.parseFailed ?? null,
        usage: stats.usage?.status || 'unknown',
        cost: stats.cost?.status || 'unknown',
      }
    : result && typeof result.calls === 'number'
      ? { requests: result.calls, legacy: true, usage: 'unknown', cost: 'unknown' }
      : null
  return out
}

/**
 * 回填完成后的程序检查：每个彩种各跑一次；无异常只保存规则结果，不入队事件。
 * 不会调用大模型。
 */
export async function publishAfterBackfill({ sql, drawsByGame = {}, now = Date.now(), plays = {} }) {
  const report = {}
  for (const game of Object.keys(GAME_RULES)) {
    const draws = drawsByGame[game]
    if (!Array.isArray(draws) || !draws.length) {
      report[game] = { skipped: 'no_data' }
      continue
    }
    try {
      const snapshot = await buildSnapshot({ sql, game, draws, play: plays[game], now })
      const verdict = evaluateRules(snapshot)
      await saveRuleResult(sql, {
        game,
        drawId: snapshot.drawId,
        play: snapshot.play,
        snapshotVersion: SNAPSHOT_VERSION,
        auditVersion: AUDIT_VERSION,
        status: verdict.status,
        checks: verdict.checks,
        issues: verdict.issues,
      })
      const queued = []
      for (const issue of verdict.issues) {
        // 硬错误之外的事件也入队，但由 Agent 自己判断是否需要更多证据
        if (!EVENT_KINDS[issue.code]) continue
        const id = await enqueueEvent(sql, {
          game,
          drawId: snapshot.drawId,
          play: snapshot.play,
          kind: issue.code,
          snapshot: { ...snapshot, issueText: issue.text },
          snapshotVersion: SNAPSHOT_VERSION,
          auditVersion: AUDIT_VERSION,
        })
        if (id) queued.push({ id, kind: issue.code })
      }
      report[game] = {
        drawId: snapshot.drawId,
        status: verdict.status,
        checks: verdict.checks.length,
        issues: verdict.issues.map((i) => i.code),
        issueList: verdict.issues.map((i) => ({ code: i.code, level: i.level, text: i.text })),
        queued,
      }
    } catch (e) {
      report[game] = { error: String(e?.message || e) }
    }
  }
  return report
}

/**
 * 消费待处理事件（独立执行路径）
 * gateway 可注入（测试用）；默认用服务端大模型配置，模型 ID 由服务端配置决定。
 */
export async function runAgentEvents({ sql, game = null, limit = 2, worker = 'manual', gateway = null, config = null, markets = {} } = {}) {
  const cfg = config || (await loadAgentConfig(sql))
  const results = []
  if (!cfg.enabled) return { enabled: false, results: [{ skipped: 'switch_off' }] }
  const ids = await listPending(sql, { game, limit: Math.min(3, Math.max(1, limit)) })
  if (!ids.length) return { enabled: true, results: [] }

  let llm = null
  if (!gateway) {
    llm = await resolveLlmSettings()
    if (!isLlmConfigured(llm)) {
      return { enabled: true, results: ids.map((id) => ({ id, skipped: 'no_llm' })), note: '大模型未配置，事件保持待处理' }
    }
  }
  const modelId = cfg.model || (llm ? llm.llmReviewModel || llm.llmModel : 'configured')

  for (const id of ids) {
    const ev = await claimEvent(sql, id, { worker, maxAttempts: cfg.maxAttempts })
    if (!ev) {
      results.push({ id, skipped: 'claimed_or_exhausted' })
      continue
    }
    if (!agentAllowed(cfg, ev.game)) {
      await finishEvent(sql, id, { status: 'pending', result: null, stopReason: 'switch_off' })
      results.push({ id, skipped: 'switch_off', game: ev.game })
      continue
    }
    // 先原子预留额度，完成后按实际用量结算
    const reservedRequests = AGENT_LIMITS.maxModelRequests
    const reservedTokens = 24000
    const ok = await reserveBudget(sql, { requests: reservedRequests, tokens: reservedTokens, limits: cfg })
    if (!ok) {
      await finishEvent(sql, id, { status: 'pending', result: null, stopReason: 'budget_exhausted' })
      results.push({ id, skipped: 'budget_exhausted', game: ev.game })
      continue
    }

    const snapshot = safeJson(ev.snapshot) || {}
    const scope = {
      game: ev.game,
      drawId: Number(ev.draw_id),
      play: Number(ev.play || 0),
      playLabel: playLabel(ev.game, Number(ev.play || 0)),
      cutoff: snapshot.now?.iso || new Date().toISOString(),
      kind: ev.kind,
    }
    const tools = createReadOnlyTools({ sql, scope, snapshot })
    const meter = createMeter({ kind: 'agent', game: ev.game, issue: scope.drawId, play: scope.play })
    const usedGateway =
      gateway ||
      (async ({ messages, maxTokens, temperature }) => {
        const r = await meter.request({
          stage: 'agent',
          model: modelId,
          settings: llm,
          messages,
          maxTokens,
          temperature,
          timeoutMs: AGENT_LIMITS.requestTimeoutMs,
        })
        if (!r.ok) throw new Error(r.error)
        return r.text
      })

    const verdict = evaluateRules(snapshot)
    const started = Date.now()
    let run
    try {
      run = await runInvestigation({
        scope,
        checks: verdict.checks,
        initialEvidence: [
          {
            id: 'E1',
            source: 'rules',
            summary: `程序规则检查：${verdict.issues.map((i) => `${i.code}(${i.level})`).join('、') || '无异常'}`,
            data: { checks: verdict.checks, issues: verdict.issues },
          },
        ],
        tools,
        gateway: usedGateway,
        hardError: verdict.hardError,
      })
    } catch (e) {
      run = {
        verdict: 'NEED_DATA',
        summary: `执行失败：${String(e?.message || e).slice(0, 120)}`,
        findings: [],
        missing: [],
        nextCheck: '',
        stopReason: 'runner_error',
        modelCalls: 0,
        toolCalls: 0,
        elapsedMs: Date.now() - started,
        trace: [],
        evidence: [],
      }
    }

    const stats = meter.summary()
    const result = {
      verdict: run.verdict,
      summary: run.summary,
      findings: run.findings,
      missing: run.missing,
      nextCheck: run.nextCheck,
      overridden: run.overridden,
      stopReason: run.stopReason,
      modelCalls: run.modelCalls,
      toolCalls: run.toolCalls,
      elapsedMs: run.elapsedMs,
      trace: run.trace,
      usage: stats.usage,
      cost: stats.cost,
      auditVersion: AUDIT_VERSION,
      model: gateway ? 'injected' : modelId,
      at: new Date().toISOString(),
    }
    await saveEvidence(sql, id, run.evidence.filter((e) => e.id !== 'E1'))
    const modelTrace = run.trace.filter((t) => t.type === 'model')
    const llmLedgerRows = stats.byStage.length
      ? stats.byStage.map((s) => ({
          eventId: id,
          game: ev.game,
          drawId: scope.drawId,
          play: scope.play,
          action: 'llm',
          name: s.stage,
          ok: s.ok > 0,
          latencyMs: s.ms,
          usage: { requests: s.requests, failed: s.failed, parseFailed: s.parseFailed },
          cost: stats.cost,
          detail: `模型请求 ${s.requests} 次（失败 ${s.failed}，解析失败 ${s.parseFailed}）`,
        }))
      : run.modelCalls > 0
        ? [
            {
              eventId: id,
              game: ev.game,
              drawId: scope.drawId,
              play: scope.play,
              action: 'llm',
              name: 'agent',
              ok: true,
              latencyMs: modelTrace.reduce((n, t) => n + (t.latencyMs || 0), 0),
              usage: { requests: run.modelCalls },
              cost: stats.cost,
              detail: `模型请求 ${run.modelCalls} 次（网关由调用方注入）`,
            },
          ]
        : []
    const ledger = [
      ...llmLedgerRows,
      ...run.trace
        .filter((t) => t.type === 'tool')
        .map((t) => ({
          eventId: id,
          game: ev.game,
          drawId: scope.drawId,
          play: scope.play,
          action: 'tool',
          name: t.name,
          ok: Boolean(t.ok),
          latencyMs: t.latencyMs,
          usage: null,
          cost: null,
          detail: t.ok ? String(t.summary || '').slice(0, 120) : String(t.error || '').slice(0, 120),
        })),
    ]
    await saveLedger(sql, ledger)
    const status = run.stopReason === 'finished' ? 'done' : 'failed'
    await finishEvent(sql, id, { status, result, stopReason: run.stopReason })
    await settleBudget(sql, {
      usedRequests: stats.requests,
      usedTokens: stats.usage.totalTokens || 0,
      reservedRequests,
      reservedTokens,
    })
    results.push({ id, game: ev.game, drawId: scope.drawId, status, verdict: run.verdict, stopReason: run.stopReason, modelCalls: run.modelCalls, toolCalls: run.toolCalls })
  }
  return { enabled: true, results }
}

/** 学习中心展示用状态（只读） */
export async function agentOverview(sql, { game }) {
  const config = await loadAgentConfig(sql)
  const [rule, events, pending, patrol] = await Promise.all([
    latestRuleResult(sql, { game }),
    listEvents(sql, { game, limit: 8 }),
    countPending(sql, { game }),
    loadPatrol(sql).catch(() => null),
  ])
  const llm = await resolveLlmSettings()
  return {
    game,
    config: { enabled: config.enabled, gameEnabled: Boolean(config.games?.[game]), dailyRequests: config.dailyRequests, dailyTokens: config.dailyTokens },
    allowed: agentAllowed(config, game),
    llmReady: isLlmConfigured(llm),
    ruleResult: rule,
    events,
    patrol,
    pending,
    auditVersion: AUDIT_VERSION,
    ruleVersion: RULE_VERSION,
  }
}

export { AUDIT_VERSION, AGENT_LIMITS, EVENT_KINDS }
