// 开奖后复盘（六彩种通用）
// 读取已存的每期 Agent 多轮终选，用真实开奖做程序核对：命中、奖级、待核、未计入
// ⚠️ 升级后才补做的核对属于历史补算（replay），不计入事前成绩；缺开奖结果保持待核，不当成零命中
import React, { useMemo, useState } from 'react'
import { Card, Note } from './common.jsx'
import { settle } from '../lib/aiReviewKit/audit.js'
import { auditKl8Ai, auditDigitAi } from '../lib/api.js'

const GAME_LABEL = { kl8: '快乐8', fc3d: '福彩3D', pl3: '排列三', qxc: '七星彩', dlt: '超级大乐透', ssq: '双色球' }

const num2str = (arr, len) =>
  (arr || [])
    .slice(0, len)
    .map((n) => String(n).padStart(2, '0'))
    .join('')

/** 把各彩种本地快照统一成 audit 需要的开奖对象 */
function toDraw(game, d) {
  if (!d) return null
  const issue = String(d.drawId ?? d.id ?? d.code ?? '')
  if (!issue) return null
  if (game === 'kl8') return { game, issue, nums: d.nums }
  if (game === 'fc3d' || game === 'pl3') {
    const digits = Array.isArray(d.num) ? d.num.map(String).join('') : String(d.digits || '')
    return /^\d{3}$/.test(digits) ? { game, issue, digits } : null
  }
  if (game === 'qxc') {
    const digits = Array.isArray(d.num) ? d.num.map(String).join('') : String(d.digits || '')
    return /^\d{7}$/.test(digits) ? { game, issue, digits } : null
  }
  if (game === 'dlt') return d.front && d.back ? { game, issue, front: d.front, back: d.back } : null
  if (game === 'ssq') return d.red && d.blue != null ? { game, issue, red: d.red, blue: d.blue } : null
  return null
}

/** 由 Agent 多轮终选构造 audit 的 input / output */
function toAuditObjects(game, issue, picks) {
  if (!picks) return null
  if (game === 'kl8') {
    const list = Array.isArray(picks) ? picks : picks.picks
    if (!Array.isArray(list) || !list.length) return null
    const sorted = [...list].sort((a, b) => a - b)
    return {
      input: { game, issue, play: sorted.length, pool: sorted, stage: 'final' },
      output: { picks: sorted, summary: '历史 Agent 多轮终选' },
    }
  }
  const base = {
    reasons: picks.reasons || {},
    analysis: picks.analysis || '',
    summary: picks.summary || '',
    risk: picks.risk || '',
  }
  if (game === 'fc3d' || game === 'pl3') {
    if (!picks.straight) return null
    return {
      input: { game, issue, pool: { straight: picks.straight, group: picks.group || [], group3: picks.group3 || [] } },
      output: { straight: picks.straight, group: picks.group || [], group3: picks.group3 || [], ...base },
    }
  }
  if (game === 'qxc') {
    if (!picks.straight) return null
    return { input: { game, issue, pool: { straight: picks.straight } }, output: { straight: picks.straight, ...base } }
  }
  if (game === 'dlt') {
    if (!picks.front || !picks.back) return null
    return { input: { game, issue, pool: { front: picks.front, back: picks.back } }, output: { front: picks.front, back: picks.back, ...base } }
  }
  if (game === 'ssq') {
    if (!picks.red || picks.blue == null) return null
    return {
      input: { game, issue, pool: { red: picks.red, blue: [picks.blue] } },
      output: { red: picks.red, blue: picks.blue, ...base },
    }
  }
  return null
}

export default function AIPostDrawReview({ game, draws }) {
  const label = GAME_LABEL[game] || game
  const [state, setState] = useState(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState(null)

  const drawMap = useMemo(() => {
    const m = new Map()
    ;(draws || []).forEach((d) => {
      const issue = String(d.drawId ?? d.id ?? d.code ?? '')
      if (issue) m.set(issue, d)
    })
    return m
  }, [draws])

  async function run() {
    setLoading(true)
    setErr(null)
    try {
      const res = game === 'kl8' ? await auditKl8Ai({ play: 6 }) : await auditDigitAi({ game })
      const runs = (res?.runs || []).filter((r) => r)
      if (!runs.length) {
        setState({ rows: [], checked: 0, pending: 0, skipped: 0, tickets: 0, wins: 0, top: 0 })
        setErr('数据库里还没有该彩种的 Agent 多轮终选记录，暂无可核对的内容。')
        return
      }
      const rows = runs.slice(0, 30).map((r) => {
        const issue = String(r.drawId ?? r.issue ?? r.draw_id ?? '')
        const picks = r.picks || r.final || null
        const built = toAuditObjects(game, issue, picks)
        const draw = toDraw(game, drawMap.get(issue))
        if (!built) {
          return { issue, picks: '—', hits: '—', hitCount: null, prize: null, status: '记录缺少号码，未计入' }
        }
        const s = settle(built.input, built.output, draw)
        const hitText =
          s.status === 'ok' && s.rows?.length
            ? s.rows
                .map((x) => {
                  if (Array.isArray(x.hit)) return x.hit.join('+')
                  if (x.hit && typeof x.hit === 'object') return `${x.hit.type}:${x.hit.ticket}`
                  return String(x.hit)
                })
                .join(' / ')
            : '—'
        return {
          issue,
          picks: built.output.picks
            ? num2str(built.output.picks, built.output.picks.length)
            : (built.output.straight || []).slice(0, 2).join(' | ') || '—',
          hits: hitText,
          hitCount: s.status === 'ok' ? s.winningTickets : null,
          prize: s.status === 'ok' ? (s.anyPrize ? (s.topTickets ? '含头奖' : '有奖') : '未中') : null,
          status:
            s.status === 'ok'
              ? '已核（历史补算）'
              : s.status === 'pending'
                ? `待核（${s.reason}）`
                : `未计入（${String(s.error || '').slice(0, 18)}）`,
          _s: s,
        }
      })
      const ok = rows.filter((r) => r._s?.status === 'ok')
      // 各模型自己号码的表现（仅快乐8有逐模型记录）
      let modelStats = null
      if (game === 'kl8' && Array.isArray(res?.modelRuns) && res.modelRuns.length) {
        const g = new Map()
        for (const mr of res.modelRuns) {
          const issue = String(mr.drawId)
          const draw = toDraw('kl8', drawMap.get(issue))
          if (!draw || !Array.isArray(mr.picks) || !mr.picks.length) continue
          const id = String(mr.source).replace('ai:model:', '')
          const cur = g.get(id) || { model: id, issues: 0, hits: 0, wins: 0, size: mr.picks.length }
          const sorted = [...mr.picks].sort((a, b) => a - b)
          const s2 = settle(
            { game: 'kl8', issue, play: sorted.length, pool: sorted, stage: 'final' },
            { picks: sorted, summary: '模型记录' },
            draw,
          )
          cur.issues += 1
          cur.hits += sorted.filter((n) => draw.nums.includes(n)).length
          if (s2.status === 'ok' && s2.winningTickets > 0) cur.wins += 1
          g.set(id, cur)
        }
        modelStats = [...g.values()]
          .map((x) => ({ ...x, avg: +(x.hits / x.issues).toFixed(2), expect: +(x.size / 4).toFixed(2) }))
          .sort((a, b) => b.avg - a.avg)
      }
      setState({
        rows,
        checked: ok.length,
        pending: rows.filter((r) => r._s?.status === 'pending').length,
        skipped: rows.filter((r) => !r._s || r._s.status === 'invalid').length,
        tickets: ok.reduce((n, r) => n + (r._s.tickets || 0), 0),
        wins: ok.reduce((n, r) => n + (r._s.winningTickets || 0), 0),
        top: ok.reduce((n, r) => n + (r._s.topTickets || 0), 0),
        modelStats,
      })
    } catch (e) {
      setErr(`拉取或核算失败：${e.message}`)
    } finally {
      setLoading(false)
    }
  }

  return (
    <Card title={`${label} · 开奖后复盘（Agent 多轮终选）`} tag="程序核算，不虚构成交与命中率">
      <p className="muted small">
        读取已存的每期 Agent 多轮终选，用对应期真实开奖逐注核对命中与奖级：命中个数、是否达到奖级、中奖注数全部由程序算出。
        缺开奖结果保持「待核」，旧记录缺理由字段则标「未计入」，都不当成零命中。升级后才补做的核对属于历史补算（replay），
        不计入事前成绩；同期多注也不按多个独立期计数。金额需按官方奖额另算，这里不给收益率。
      </p>
      <div className="row-actions">
        <button className="btn-primary" onClick={run} disabled={loading}>
          {loading ? '正在核算…' : '拉取 Agent 多轮终选并核算'}
        </button>
        {state && (
          <span className="muted small">
            已核 {state.checked} 期 · 待核 {state.pending} 期 · 未计入 {state.skipped} 期 · 共 {state.tickets} 注 · 中奖{' '}
            {state.wins} 注 · 头奖级 {state.top} 注
          </span>
        )}
      </div>
      {err && <Note tone="warn">{err}</Note>}
      {state?.modelStats?.length > 0 && (
        <>
          <div className="table-scroll" style={{ marginTop: 12 }}>
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th>已核期数</th>
                  <th>命中合计</th>
                  <th>每期平均命中</th>
                  <th>随机期望</th>
                  <th>中奖期数</th>
                </tr>
              </thead>
              <tbody>
                {state.modelStats.map((m) => (
                  <tr key={m.model}>
                    <td className="mono small">{m.model}</td>
                    <td className="mono">{m.issues}</td>
                    <td className="mono">{m.hits}</td>
                    <td className="mono">{m.avg}</td>
                    <td className="mono muted">{m.expect}</td>
                    <td className="mono">{m.wins}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            每期平均命中与「随机期望 = 号码数 / 4」对照看：样本少时波动很大，高一点低一点都不代表该模型更准，
            也不据此调整权重以外的东西。只有开奖前就写下的记录才参与统计。
          </p>
        </>
      )}
      {state?.rows?.length > 0 && (
        <div className="table-scroll" style={{ marginTop: 10 }}>
          <table className="ledger-table">
            <thead>
              <tr>
                <th>目标期</th>
                <th>Agent 多轮终选</th>
                <th>命中详情</th>
                <th>中奖注数</th>
                <th>结果</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {state.rows.map((r) => (
                <tr key={r.issue}>
                  <td className="mono">{r.issue}</td>
                  <td className="mono small">{r.picks}</td>
                  <td className="mono small">{r.hits}</td>
                  <td className="mono">{r.hitCount ?? '—'}</td>
                  <td className="mono">{r.prize || '—'}</td>
                  <td className="muted small">{r.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}
