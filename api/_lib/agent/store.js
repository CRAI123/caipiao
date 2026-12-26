// ============================================================
// 开奖后复盘 Agent · 存储层（事件 / 规则结果 / 证据 / 调用账本 / 每日额度）
// 只写独立审计表，不碰任何业务表（预测、权重、开奖回填、推送）。
// ============================================================
import { eventKey, SNAPSHOT_VERSION } from './rules.js'
import { readConfig, writeConfig } from '../neon.js'

export const AGENT_CONFIG_KEY = 'agent_config'

/** 默认：关闭；开启后先只放开快乐8 */
export const DEFAULT_AGENT_CONFIG = {
  enabled: false,
  games: { kl8: true, fc3d: false, pl3: false, qxc: false, dlt: false, ssq: false },
  dailyRequests: 60,
  dailyTokens: 120000,
  maxAttempts: 2,
  model: '',
}

export function normalizeAgentConfig(raw) {
  const base = { ...DEFAULT_AGENT_CONFIG, games: { ...DEFAULT_AGENT_CONFIG.games } }
  if (!raw) return base
  let obj = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return base
    }
  }
  if (!obj || typeof obj !== 'object') return base
  return {
    enabled: obj.enabled === true,
    games: { ...base.games, ...(obj.games && typeof obj.games === 'object' ? obj.games : {}) },
    dailyRequests: Number.isFinite(Number(obj.dailyRequests)) ? Math.max(0, Number(obj.dailyRequests)) : base.dailyRequests,
    dailyTokens: Number.isFinite(Number(obj.dailyTokens)) ? Math.max(0, Number(obj.dailyTokens)) : base.dailyTokens,
    maxAttempts: Number.isFinite(Number(obj.maxAttempts)) ? Math.min(3, Math.max(1, Number(obj.maxAttempts))) : base.maxAttempts,
    model: String(obj.model || ''),
  }
}

export async function loadAgentConfig(sql) {
  try {
    return normalizeAgentConfig(await readConfig(sql, AGENT_CONFIG_KEY))
  } catch {
    return { ...DEFAULT_AGENT_CONFIG, games: { ...DEFAULT_AGENT_CONFIG.games } }
  }
}

export async function saveAgentConfig(sql, patch = {}) {
  const cur = await loadAgentConfig(sql)
  const next = normalizeAgentConfig({ ...cur, ...patch, games: { ...cur.games, ...(patch.games || {}) } })
  await writeConfig(sql, AGENT_CONFIG_KEY, JSON.stringify(next))
  return next
}

/** 该彩种是否允许运行 Agent（总开关 + 彩种开关） */
export function agentAllowed(config, game) {
  return Boolean(config?.enabled && config?.games?.[game])
}

/** 写规则检查结果（无异常也保存，证明检查跑过） */
export async function saveRuleResult(sql, { game, drawId, play = 0, snapshotVersion = SNAPSHOT_VERSION, auditVersion, status, checks, issues }) {
  try {
    await sql`
      INSERT INTO agent_rule_results (game, draw_id, play, snapshot_version, audit_version, status, checks, issues, updated_at)
      VALUES (${game}, ${drawId}, ${Number(play) || 0}, ${snapshotVersion}, ${auditVersion}, ${status},
              ${JSON.stringify(checks || [])}::jsonb, ${JSON.stringify(issues || [])}::jsonb, now())
      ON CONFLICT (game, draw_id, play, snapshot_version, audit_version) DO UPDATE
        SET status = EXCLUDED.status, checks = EXCLUDED.checks, issues = EXCLUDED.issues, updated_at = now()`
    return true
  } catch (e) {
    console.error('[agent] 规则结果写入失败：', e?.message || e)
    return false
  }
}

/** 入队一个调查事件；同键只处理一次（唯一约束兜底） */
export async function enqueueEvent(sql, { game, drawId, play = 0, kind, snapshot, snapshotVersion = SNAPSHOT_VERSION, auditVersion }) {
  const key = eventKey({ game, drawId, play, kind, snapshotVersion, auditVersion })
  try {
    const rows = await sql`
      INSERT INTO agent_events (game, draw_id, play, kind, event_key, status, snapshot_version, audit_version, snapshot)
      VALUES (${game}, ${drawId}, ${Number(play) || 0}, ${kind}, ${key}, 'pending', ${snapshotVersion}, ${auditVersion},
              ${JSON.stringify(snapshot || {})}::jsonb)
      ON CONFLICT (event_key) DO NOTHING
      RETURNING id`
    return rows[0]?.id ?? null
  } catch (e) {
    console.error('[agent] 事件入队失败：', e?.message || e)
    return null
  }
}

/** 原子认领：并发下只有一个执行者能拿到 */
export async function claimEvent(sql, id, { worker = 'manual', leaseMs = 30000, maxAttempts = 2 } = {}) {
  const rows = await sql`
    UPDATE agent_events
    SET status = 'running',
        worker = ${worker},
        lease_until = now() + (${Math.max(5000, leaseMs)}::int * interval '1 millisecond'),
        attempts = attempts + 1,
        updated_at = now()
    WHERE id = ${id}
      AND status IN ('pending', 'failed')
      AND attempts < ${maxAttempts}
      AND (lease_until IS NULL OR lease_until < now())
    RETURNING id, game, draw_id, play, kind, snapshot, snapshot_version, audit_version, attempts`
  return rows[0] || null
}

export async function finishEvent(sql, id, { status, result, stopReason = '' }) {
  await sql`
    UPDATE agent_events
    SET status = ${status},
        result = ${JSON.stringify(result || {})}::jsonb,
        stop_reason = ${String(stopReason || '').slice(0, 120)},
        lease_until = NULL,
        updated_at = now()
    WHERE id = ${id}`
}

/** 释放租约（例如额度不足、开关关闭），保持 pending 以便下次处理 */
export async function releaseEvent(sql, id, reason = '') {
  await sql`
    UPDATE agent_events
    SET status = 'pending', lease_until = NULL, stop_reason = ${String(reason).slice(0, 120)}, updated_at = now()
    WHERE id = ${id} AND status = 'running'`
}

export async function saveEvidence(sql, eventId, rows = []) {
  for (const r of rows) {
    try {
      await sql`
        INSERT INTO agent_evidence (event_id, evidence_id, source, summary, payload)
        VALUES (${eventId}, ${r.id}, ${r.source}, ${String(r.summary || '').slice(0, 300)},
                ${JSON.stringify(r.data ?? null)}::jsonb)
        ON CONFLICT (event_id, evidence_id) DO NOTHING`
    } catch (e) {
      console.warn('[agent] 证据写入失败：', e?.message || e)
    }
  }
}

export async function saveLedger(sql, rows = []) {
  for (const r of rows) {
    try {
      await sql`
        INSERT INTO agent_ledger (event_id, game, draw_id, play, action, name, ok, latency_ms, usage, cost, detail)
        VALUES (${r.eventId ?? null}, ${r.game}, ${r.drawId}, ${Number(r.play) || 0}, ${r.action}, ${r.name || null},
                ${Boolean(r.ok)}, ${Number(r.latencyMs) || 0},
                ${JSON.stringify(r.usage ?? null)}::jsonb, ${JSON.stringify(r.cost ?? null)}::jsonb,
                ${String(r.detail || '').slice(0, 200)})`
    } catch (e) {
      console.warn('[agent] 账本写入失败：', e?.message || e)
    }
  }
}

/** 每日额度：先原子预留（失败即视为预算不足） */
export async function reserveBudget(sql, { requests = 0, tokens = 0, limits = {} } = {}) {
  const maxReq = Number(limits.dailyRequests ?? DEFAULT_AGENT_CONFIG.dailyRequests)
  const maxTok = Number(limits.dailyTokens ?? DEFAULT_AGENT_CONFIG.dailyTokens)
  try {
    // 先清理 10 分钟前遗留的预留：函数被平台强杀时预留会残留，不清会白白占掉当天额度
    await sql`
      UPDATE agent_budget
      SET reserved_requests = 0, reserved_tokens = 0, updated_at = now()
      WHERE day = CURRENT_DATE AND updated_at < now() - interval '10 minutes'`
    await sql`INSERT INTO agent_budget (day) VALUES (CURRENT_DATE) ON CONFLICT (day) DO NOTHING`
    const rows = await sql`
      UPDATE agent_budget
      SET reserved_requests = reserved_requests + ${requests},
          reserved_tokens = reserved_tokens + ${tokens},
          updated_at = now()
      WHERE day = CURRENT_DATE
        AND requests + reserved_requests + ${requests} <= ${maxReq}
        AND tokens + reserved_tokens + ${tokens} <= ${maxTok}
      RETURNING reserved_requests, reserved_tokens`
    return rows.length > 0
  } catch (e) {
    console.error('[agent] 额度预留失败：', e?.message || e)
    return false
  }
}

/** 完成后结算：预留转为实际用量 */
export async function settleBudget(sql, { usedRequests = 0, usedTokens = 0, reservedRequests = 0, reservedTokens = 0 } = {}) {
  try {
    await sql`
      UPDATE agent_budget
      SET requests = requests + ${usedRequests},
          tokens = tokens + ${usedTokens},
          reserved_requests = GREATEST(0, reserved_requests - ${reservedRequests}),
          reserved_tokens = GREATEST(0, reserved_tokens - ${reservedTokens}),
          updated_at = now()
      WHERE day = CURRENT_DATE`
  } catch (e) {
    console.warn('[agent] 额度结算失败：', e?.message || e)
  }
}

export async function listEvents(sql, { game, limit = 10 } = {}) {
  const rows = await sql`
    SELECT id, game, draw_id, play, kind, status, result, stop_reason, attempts, created_at, updated_at
    FROM agent_events
    WHERE game = ${game}
    ORDER BY draw_id DESC, id DESC
    LIMIT ${Math.min(30, Math.max(1, Number(limit) || 10))}`
  return rows.map((r) => ({
    id: Number(r.id),
    game: r.game,
    drawId: Number(r.draw_id),
    play: Number(r.play || 0),
    kind: r.kind,
    status: r.status,
    result: typeof r.result === 'string' ? safeParse(r.result) : r.result,
    stopReason: r.stop_reason || '',
    attempts: Number(r.attempts || 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }))
}

export async function eventDetail(sql, eventId) {
  const rows = await sql`
    SELECT id, game, draw_id, play, kind, status, snapshot, result, stop_reason, attempts, created_at, updated_at
    FROM agent_events WHERE id = ${Number(eventId)}`
  const e = rows[0]
  if (!e) return null
  const [evidence, ledger] = await Promise.all([
    sql`SELECT evidence_id, source, summary, created_at FROM agent_evidence WHERE event_id = ${Number(eventId)} ORDER BY id LIMIT 40`,
    sql`SELECT action, name, ok, latency_ms, usage, cost, detail, created_at FROM agent_ledger WHERE event_id = ${Number(eventId)} ORDER BY id LIMIT 40`,
  ])
  return {
    id: Number(e.id),
    game: e.game,
    drawId: Number(e.draw_id),
    play: Number(e.play || 0),
    kind: e.kind,
    status: e.status,
    snapshot: typeof e.snapshot === 'string' ? safeParse(e.snapshot) : e.snapshot,
    result: typeof e.result === 'string' ? safeParse(e.result) : e.result,
    stopReason: e.stop_reason || '',
    attempts: Number(e.attempts || 0),
    createdAt: e.created_at,
    updatedAt: e.updated_at,
    evidence: (evidence || []).map((r) => ({
      id: r.evidence_id,
      source: r.source,
      summary: r.summary,
      createdAt: r.created_at,
    })),
    ledger: (ledger || []).map((r) => ({
      action: r.action,
      name: r.name,
      ok: r.ok,
      latencyMs: Number(r.latency_ms || 0),
      usage: typeof r.usage === 'string' ? safeParse(r.usage) : r.usage,
      cost: typeof r.cost === 'string' ? safeParse(r.cost) : r.cost,
      detail: r.detail || '',
      createdAt: r.created_at,
    })),
  }
}

export async function countPending(sql, { game } = {}) {
  try {
    const rows = game
      ? await sql`SELECT count(*)::int AS n FROM agent_events WHERE status = 'pending' AND game = ${game}`
      : await sql`SELECT count(*)::int AS n FROM agent_events WHERE status = 'pending'`
    return Number(rows[0]?.n || 0)
  } catch {
    return 0
  }
}

export async function listPending(sql, { game = null, limit = 3 } = {}) {
  const rows = game
    ? await sql`SELECT id FROM agent_events WHERE status = 'pending' AND game = ${game} ORDER BY draw_id DESC LIMIT ${limit}`
    : await sql`SELECT id FROM agent_events WHERE status = 'pending' ORDER BY created_at LIMIT ${limit}`
  return (rows || []).map((r) => Number(r.id))
}

/** 最近一次规则检查（无异常也要能看到「检查通过」） */
export async function latestRuleResult(sql, { game }) {
  const rows = await sql`
    SELECT game, draw_id, play, status, checks, issues, created_at
    FROM agent_rule_results WHERE game = ${game}
    ORDER BY draw_id DESC, created_at DESC LIMIT 1`
  const r = rows[0]
  if (!r) return null
  return {
    game: r.game,
    drawId: Number(r.draw_id),
    play: Number(r.play || 0),
    status: r.status,
    checks: typeof r.checks === 'string' ? safeParse(r.checks) : r.checks,
    issues: typeof r.issues === 'string' ? safeParse(r.issues) : r.issues,
    createdAt: r.created_at,
  }
}

function safeParse(v) {
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}
