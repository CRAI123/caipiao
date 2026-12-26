// ============================================================
// 开奖后复盘 Agent · 只读工具（服务端绑定彩种/期号/玩法/范围，模型无法改动）
// 每个工具都限制查询窗口与返回行数，只给必要结构化字段 + 数据时间 + 样本量 + 缺失项。
// 模型拿不到数据库连接、SQL、Shell、文件、任意 URL 或写权限。
// ============================================================
import { GAME_RULES, isDrawDay, playLabel } from './rules.js'

const MAX_ROWS = 20
const safeJson = (v) => {
  if (v == null) return null
  if (typeof v === 'object') return v
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}
const normPicks = (picks) => {
  const v = safeJson(picks)
  return JSON.stringify(v) ?? 'null'
}
const pickSize = (picks) => {
  const v = safeJson(picks)
  if (Array.isArray(v)) return v.length
  if (v && Array.isArray(v.straight)) return v.straight.length
  if (v && Array.isArray(v.front)) return v.front.length
  if (v && Array.isArray(v.red)) return v.red.length
  return null
}

/**
 * @param {object} ctx { sql, scope:{game,drawId,play,cutoff}, snapshot }
 */
export function createReadOnlyTools({ sql, scope, snapshot }) {
  if (!sql) {
    const fail = async () => {
      throw new Error('共享数据库不可用，只读工具无法查询')
    }
    return {
      check_data_quality: fail,
      audit_predictions: fail,
      get_call_usage: fail,
      compare_models: fail,
      get_review_history: fail,
      run_backtest: fail,
    }
  }
  const { game, drawId } = scope
  const play = Number(scope.play || 0)

  /** 1) 数据质量：期次、来源、重复、缺失、回填状态 */
  async function check_data_quality() {
    const [preds, snaps, runs] = await Promise.all([
      sql`SELECT source, scored, created_at, updated_at FROM learning_predictions
          WHERE game = ${game} AND draw_id = ${drawId} ORDER BY source`,
      sql`SELECT play, source, snapshot_version, created_at FROM audit_prediction_snapshots
          WHERE game = ${game} AND draw_id = ${drawId} ORDER BY play, source`,
      game === 'kl8'
        ? sql`SELECT play, status, updated_at FROM kl8_ai_deep_runs WHERE draw_id = ${drawId}`
        : sql`SELECT status, updated_at FROM digit_ai_runs WHERE game = ${game} AND draw_id = ${drawId}`,
    ])
    const unscored = preds.filter((r) => !r.scored).map((r) => r.source)
    const dup = []
    const bySource = new Map()
    for (const r of preds) bySource.set(r.source, (bySource.get(r.source) || 0) + 1)
    for (const [source, count] of bySource) if (count > 1) dup.push({ source, count })
    const g = GAME_RULES[game]
    const data = {
      game,
      drawId,
      predictions: preds.length,
      snapshots: snaps.length,
      snapshotPlays: [...new Set(snaps.map((r) => Number(r.play || 0)))],
      unscored,
      duplicates: dup,
      runs: Array.isArray(runs) ? runs.length : 0,
      drawSchedule: g ? { daily: g.daily, days: g.days, time: g.time } : null,
      checkedAt: new Date().toISOString(),
    }
    const summary = preds.length
      ? `第 ${drawId} 期共有 ${preds.length} 条预测（快照 ${snaps.length} 条），未回填 ${unscored.length} 条，重复 ${dup.length} 组`
      : `第 ${drawId} 期没有任何预测记录`
    return { summary, data }
  }

  /** 2) 预测快照：原始记录、生成时间、来源、玩法、版本 */
  async function audit_predictions() {
    const [snaps, live] = await Promise.all([
      sql`SELECT play, source, picks, meta, snapshot_version, created_at
          FROM audit_prediction_snapshots
          WHERE game = ${game} AND draw_id = ${drawId}
          ORDER BY play, source LIMIT ${MAX_ROWS}`,
      sql`SELECT source, picks, scored, updated_at FROM learning_predictions
          WHERE game = ${game} AND draw_id = ${drawId} LIMIT ${MAX_ROWS}`,
    ])
    const liveMap = new Map(live.map((r) => [r.source, r]))
    const rows = snaps.map((r) => {
      const meta = safeJson(r.meta) || {}
      const liveRow = liveMap.get(r.source)
      const same = liveRow ? normPicks(liveRow.picks) === normPicks(r.picks) : null
      return {
        play: Number(r.play || 0),
        playLabel: playLabel(game, Number(r.play || 0)),
        source: r.source,
        pickCount: pickSize(r.picks),
        snapAt: meta.at || (r.created_at ? new Date(r.created_at).toISOString() : null),
        snapshotVersion: r.snapshot_version,
        schema: meta.schema ?? null,
        promptVersion: meta.promptVersion ?? null,
        currentPicksMatch: same,
        liveUpdatedAt: liveRow?.updated_at ? new Date(liveRow.updated_at).toISOString() : null,
        scored: liveRow?.scored ?? null,
      }
    })
    const legacy = live.filter((r) => !snaps.some((s) => s.source === r.source)).map((r) => r.source)
    const data = {
      drawId,
      rows,
      // 有统计行但没有快照：无法判断玩法与开奖前固定时间 → 待核，不猜
      rowsWithoutSnapshot: legacy,
      provenance: rows.every((r) => r.snapAt) ? 'with_snapshot_time' : rows.length ? 'partial' : 'unknown',
      note: '回填会更新 updated_at，不能单凭它判断是否存在预测泄漏',
    }
    const summary = rows.length
      ? `第 ${drawId} 期有 ${rows.length} 条带快照的预测，其中与当前统计不一致 ${rows.filter((r) => r.currentPicksMatch === false).length} 条，缺少快照 ${legacy.length} 条`
      : `第 ${drawId} 期没有可核验的预测快照（旧记录或未写入）`
    return { summary, data }
  }

  /** 3) 调用用量：各阶段请求、失败、重试、缓存、用量与可核实费用 */
  async function get_call_usage() {
    const runs =
      game === 'kl8'
        ? await sql`SELECT play, result, status, updated_at FROM kl8_ai_deep_runs WHERE draw_id = ${drawId} ORDER BY play`
        : await sql`SELECT result, status, updated_at FROM digit_ai_runs WHERE game = ${game} AND draw_id = ${drawId}`
    const items = (runs || []).map((r) => {
      const result = safeJson(r.result) || {}
      const stats = safeJson(result.callStats) || null
      return {
        play: Number(r.play ?? play),
        status: r.status,
        legacyCalls: typeof result.calls === 'number' ? result.calls : null,
        callStats: stats
          ? {
              requests: stats.requests ?? null,
              retries: stats.retries ?? null,
              cached: stats.cached ?? null,
              parseFailed: stats.parseFailed ?? null,
              failed: stats.failed ?? null,
              usage: stats.usage?.status || 'unknown',
              cost: stats.cost?.status || 'unknown',
              byStage: Array.isArray(stats.byStage) ? stats.byStage.slice(0, 8) : [],
            }
          : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
      }
    })
    const ledger = await sql`
      SELECT action, count(*)::int AS n, coalesce(sum(latency_ms), 0)::int AS ms
      FROM agent_ledger
      WHERE game = ${game} AND draw_id = ${drawId}
      GROUP BY action`
    const data = {
      drawId,
      runs: items,
      agentLedger: (ledger || []).map((r) => ({ action: r.action, count: r.n, latencyMs: r.ms })),
      expectations: { workflow: game === 'kl8' ? 14 : null, note: '快乐8 完整成功为 14 次实际请求（首轮 9 + 复核 3 + 终审 1 + 独立复核 1）' },
      usageNote: '用量与费用只按供应商真实返回记录；缺用量或单价时为未知，不视为免费',
    }
    const withStats = items.filter((i) => i.callStats)
    const summary = withStats.length
      ? `本期 ${withStats.length} 套调用记录：${withStats.map((i) => `玩法${i.play} 实际 ${i.callStats.requests ?? '未知'} 次（缓存 ${i.callStats.cached ?? 0}）`).join('；')}`
      : items.length
        ? '本期只有旧版调用记录，缺少请求级统计，无法核对实际请求次数'
        : '本期没有找到调用记录'
    return { summary, data }
  }

  /** 4) 模型对比：只比同彩种、同玩法、同期次集合、同输出规模的记录 */
  async function compare_models(args = {}) {
    const window = Math.min(20, Math.max(1, Number(args.window) || 10))
    const rows = await sql`
      SELECT draw_id, play, source, picks, meta FROM audit_prediction_snapshots
      WHERE game = ${game} AND play = ${play} AND source LIKE 'ai:model:%' AND draw_id <= ${drawId}
      ORDER BY draw_id DESC LIMIT ${window * 6}`
    const byModel = new Map()
    for (const r of rows || []) {
      const id = String(r.source).replace('ai:model:', '')
      const cur = byModel.get(id) || { model: id, records: 0, sizes: new Set(), issues: new Set(), play: Number(r.play || 0) }
      cur.records += 1
      const size = pickSize(r.picks)
      if (size != null) cur.sizes.add(size)
      cur.issues.add(Number(r.draw_id))
      byModel.set(id, cur)
    }
    const models = [...byModel.values()].map((m) => ({
      model: m.model,
      records: m.records,
      issues: m.issues.size,
      pickSize: [...m.sizes][0] ?? null,
      sizeConsistent: m.sizes.size <= 1,
    }))
    const comparable = models.filter((m) => m.sizeConsistent && m.issues.size === Math.max(...models.map((x) => x.issues.size)))
    const data = {
      drawId,
      play,
      playLabel: playLabel(game, play),
      window,
      models,
      comparableModels: comparable.map((m) => m.model),
      coverage: models.length ? `${comparable.length}/${models.length} 个模型的期次集合与输出规模一致` : '没有模型级记录',
      limitation: '本地没有往期开奖号码表，本次只比较留存覆盖与输出规模，未计算往期命中率',
    }
    const summary = models.length
      ? `同玩法同期次集合可比模型 ${comparable.length}/${models.length} 个；${data.limitation}`
      : '没有逐模型留存记录，无法做模型间对比'
    return { summary, data }
  }

  /** 5) 历史审计：同一范围内的历史结论（文字只作线索） */
  async function get_review_history(args = {}) {
    const window = Math.min(20, Math.max(1, Number(args.window) || 10))
    const rows = await sql`
      SELECT draw_id, play, kind, status, result, stop_reason, updated_at
      FROM agent_events
      WHERE game = ${game} AND draw_id <= ${drawId}
      ORDER BY draw_id DESC LIMIT ${window}
    `
    const data = {
      drawId,
      window,
      events: (rows || []).map((r) => {
        const result = safeJson(r.result) || {}
        return {
          issue: Number(r.draw_id),
          play: Number(r.play || 0),
          kind: r.kind,
          status: r.status,
          verdict: result.verdict || null,
          stopReason: r.stop_reason || null,
          at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
        }
      }),
      note: '历史文字只能作为线索，不能当作已核实的实测结果',
    }
    return {
      summary: data.events.length
        ? `近 ${data.events.length} 条历史审计：${data.events
            .slice(0, 5)
            .map((e) => `第${e.issue}期 ${e.kind}→${e.verdict || e.status}`)
            .join('；')}`
        : '没有历史审计记录',
      data,
    }
  }

  /** 6) 回测：只跑已注册、可离线复现、范围受限的回测；没有适配算法就明说不支持 */
  async function run_backtest(args = {}) {
    const window = Math.min(60, Math.max(1, Number(args.window) || 30))
    if (game !== 'kl8') {
      return {
        summary: `${GAME_RULES[game]?.label || game} 没有注册可离线复现的回测器，本次不运行回测`,
        data: { supported: false, reason: 'NO_REGISTERED_BACKTEST', window },
      }
    }
    const rows = await sql`
      SELECT draw_id, source, picks, meta FROM learning_predictions
      WHERE game = 'kl8' AND scored = true AND draw_id <= ${drawId}
      ORDER BY draw_id DESC LIMIT ${window * 4}`
    const bySource = new Map()
    for (const r of rows || []) {
      const meta = safeJson(r.meta) || {}
      const hits = Number(meta.hits)
      const size = pickSize(r.picks)
      if (!Number.isFinite(hits) || !size) continue
      const cur = bySource.get(r.source) || { source: r.source, issues: 0, hits: 0, size, wins: 0 }
      cur.issues += 1
      cur.hits += hits
      if (hits > 0) cur.wins += 1
      bySource.set(r.source, cur)
    }
    const series = [...bySource.values()]
      .slice(0, 8)
      .map((s) => ({
        source: s.source,
        issues: s.issues,
        avgHits: +(s.hits / s.issues).toFixed(2),
        expectedHits: +(s.size / 4).toFixed(2),
        issuesWithHit: s.wins,
      }))
    return {
      summary: series.length
        ? `回放已存打分记录 ${series.length} 组：${series
            .slice(0, 3)
            .map((s) => `${s.source} 每期 ${s.avgHits}（随机期望 ${s.expectedHits}）`)
            .join('；')}`
        : '没有可回放的已打分记录',
      data: {
        supported: true,
        kind: 'stored_outcome_recount',
        window,
        series,
        limitation: '只回放已存的事后命中记录，不调用模型、不补造历史预测，也不是样本内择优',
      },
    }
  }

  return { check_data_quality, audit_predictions, get_call_usage, compare_models, get_review_history, run_backtest }
}

/** 供服务端组装快照时复用 */
export { isDrawDay }
