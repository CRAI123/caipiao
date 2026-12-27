// 统计对照 —— 统一统计口径 + 八项整体检验 + 八规则严格前推回测
// 所有图表、导出与界面共用同一套计算结果（windowStats / overallTests / runWalkForward）
import React, { useMemo, useState } from 'react'
import { Card, Note, Ball } from './common.jsx'
import KL8StatusPanel from './KL8StatusPanel.jsx'
import {
  WINDOW_SIZES,
  SUM_BIN_LABELS,
  RULE_VERSION,
  windowStats,
  overallTests,
  testVerdict,
  binProbabilities,
} from '../lib/kl8Metrics.js'
import {
  runWalkForward,
  summarize,
  missNear3TieMean,
  frozenTrack,
  sliceByCode,
  WARMUP,
  BACKTEST_RULE_VERSION,
} from '../lib/kl8Backtest.js'
import { toAscending } from '../lib/kl8Store.js'
import { settle } from '../lib/aiReviewKit/audit.js'
import { auditKl8Ai } from '../lib/api.js'

const pct = (v, d = 2) => (v === null || v === undefined ? '暂无数据' : `${(v * 100).toFixed(d)}%`)
const num = (v, d = 2) => (v === null || v === undefined ? '暂无数据' : Number(v).toFixed(d))
const pfmt = (v) => (v === null || v === undefined ? '—' : v < 0.0001 ? v.toExponential(2) : v.toFixed(4))

function WindowTable({ windows, all }) {
  const cols = [...windows, all]
  const rows = [
    { k: '有效期数', fn: (w) => w.n },
    { k: '起止期号', fn: (w) => `${w.first || '—'} → ${w.last || '—'}`, mono: true },
    { k: '和值均值', fn: (w) => num(w.sumAvg) },
    { k: '和值样本标准差', fn: (w) => num(w.sumSd) },
    { k: '奇号均值', fn: (w) => num(w.oddAvg) },
    { k: '连号组数均值', fn: (w) => num(w.blocksAvg) },
    { k: '最长连号均值', fn: (w) => num(w.longestAvg) },
    { k: '重号均值', fn: (w) => num(w.repeatAvg) },
    { k: '重号合计', fn: (w) => (w.pairs ? w.repeatSum : '暂无数据') },
    { k: '普通斜连/期', fn: (w) => num(w.adjacentAvg) },
    { k: '奇数斜连/期', fn: (w) => num(w.oddStep2Avg) },
    { k: '偶数斜连/期', fn: (w) => num(w.evenStep2Avg) },
    { k: '和值>810期数', fn: (w) => `${w.sumGt} / =${w.sumEq} / <${w.sumLt}` },
    { k: '和值单双切换', fn: (w) => (w.pairs ? `${w.flip}/${w.pairs}（${pct(w.flipRate, 1)}）` : '暂无数据') },
    { k: '012 路期数', fn: (w) => w.routes.join(' / ') },
    { k: '原始余数连续段', fn: (w) => w.routeRuns },
    { k: '同路与否连续段', fn: (w) => (w.pairs ? w.sameRuns : '暂无数据') },
  ]
  return (
    <div className="table-scroll">
      <table className="ledger-table">
        <thead>
          <tr>
            <th>指标</th>
            {cols.map((w) => (
              <th key={w.n}>
                {w.label}
                <br />
                <span className="muted small mono">
                  {w.first || '—'}→{w.last || '—'}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.k}>
              <td>{r.k}</td>
              {cols.map((w) => (
                <td key={w.n} className={r.mono ? 'mono muted small' : 'mono'}>
                  {r.fn(w)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function KL8Metrics({ draws, onGoData }) {
  const asc = useMemo(() => toAscending(draws), [draws])
  const [scope, setScope] = useState('all')
  const [year, setYear] = useState(null)

  const years = useMemo(() => {
    const s = new Set(asc.map((d) => String(d.id).slice(0, 4)))
    return [...s].sort().reverse()
  }, [asc])
  const activeYear = year || years[0] || null

  const windows = useMemo(() => WINDOW_SIZES.map((n) => windowStats(asc, n)), [asc])
  const all = useMemo(() => windowStats(asc, null), [asc])
  const probs = useMemo(() => binProbabilities(), [])

  const testData = useMemo(() => {
    if (scope === 'all') return { list: asc, label: '全部历史' }
    if (scope === 'year' && activeYear) {
      return { list: sliceByCode(asc, `${activeYear}001`, `${activeYear}999`), label: `${activeYear} 年` }
    }
    return { list: asc.slice(-100), label: '近 100 期' }
  }, [asc, scope, activeYear])
  const tests = useMemo(() => (testData.list.length >= 2 ? overallTests(testData.list) : []), [testData])

  const backtest = useMemo(() => {
    if (!activeYear) return null
    const list = sliceByCode(asc, `${activeYear}001`, `${activeYear}999`)
    if (list.length <= WARMUP) return { year: activeYear, rows: [], summary: [], short: true, count: list.length }
    const { rows } = runWalkForward(list)
    return {
      year: activeYear,
      rows,
      summary: summarize(rows),
      tieMean: missNear3TieMean(rows),
      short: false,
      count: list.length,
    }
  }, [asc, activeYear])

  const frozen = useMemo(() => frozenTrack(asc), [asc])

  // 开奖后复盘：拉取已存 Agent 多轮终选，用真实开奖逐期离线核对（全部由程序算）
  const [postDraw, setPostDraw] = useState(null)
  const [postLoading, setPostLoading] = useState(false)
  const [postErr, setPostErr] = useState(null)
  async function runPostDrawReview() {
    setPostLoading(true)
    setPostErr(null)
    try {
      const res = await auditKl8Ai({ play: 6 })
      const runs = res?.runs || []
      if (!runs.length) {
        setPostDraw({ rows: [], checked: 0, pending: 0, tickets: 0, wins: 0, top: 0 })
        setPostErr('数据库里还没有该玩法的 AI 历史终选记录，暂无可核对的内容。')
        return
      }
      const drawMap = new Map(asc.map((d) => [String(d.id), d]))
      const rows = runs.map((r) => {
        const issue = String(r.drawId)
        const picks = (r.final || []).slice().sort((a, b) => a - b)
        const draw = drawMap.get(issue)
        const input = { game: 'kl8', issue, play: 6, pool: picks, stage: 'final' }
        const output = { picks, summary: '历史 Agent 多轮终选' }
        const s = settle(input, output, draw ? { game: 'kl8', issue, nums: draw.nums } : null)
        const hit = draw ? picks.filter((n) => draw.nums.includes(n)) : []
        return {
          issue,
          picks,
          hits: hit,
          hitCount: draw ? hit.length : null,
          prize: s.status === 'ok' ? s.rows?.[0]?.prize ?? (s.rows?.[0]?.won ? '中奖' : '未中') : null,
          status: s.status === 'pending' ? '待核（缺开奖）' : s.status === 'ok' ? '已核（历史补算）' : `无效：${s.error}`,
          _s: s,
        }
      })
      const okRows = rows.filter((r) => r._s.status === 'ok')
      setPostDraw({
        rows,
        checked: okRows.length,
        pending: rows.filter((r) => r._s.status === 'pending').length,
        tickets: okRows.length,
        wins: okRows.filter((r) => r._s.winningTickets > 0).length,
        top: okRows.filter((r) => r._s.topTickets > 0).length,
      })
    } catch (e) {
      setPostErr(`拉取或核算失败：${e.message}`)
    } finally {
      setPostLoading(false)
    }
  }

  function exportCsv() {
    const lines = []
    lines.push(`# 快乐8 统计对照导出，生成时间 ${new Date().toISOString()}，统计口径版本 ${RULE_VERSION}`)
    lines.push('# 时间窗口对照')
    const cols = [...windows, all]
    lines.push(['指标', ...cols.map((w) => `${w.label}(${w.first}-${w.last})`)].join(','))
    const rows = [
      ['有效期数', (w) => w.n],
      ['和值均值', (w) => num(w.sumAvg)],
      ['和值样本标准差', (w) => num(w.sumSd)],
      ['奇号均值', (w) => num(w.oddAvg)],
      ['连号组数均值', (w) => num(w.blocksAvg)],
      ['最长连号均值', (w) => num(w.longestAvg)],
      ['重号均值', (w) => (w.pairs ? num(w.repeatAvg) : '')],
      ['重号合计', (w) => (w.pairs ? w.repeatSum : '')],
      ['普通斜连合计', (w) => (w.pairs ? w.adjacentSum : '')],
      ['奇数斜连合计', (w) => (w.pairs ? w.oddStep2Sum : '')],
      ['偶数斜连合计', (w) => (w.pairs ? w.evenStep2Sum : '')],
      ['和值单双切换次数', (w) => (w.pairs ? w.flip : '')],
      ['原始余数连续段', (w) => w.routeRuns],
      ['同路与否连续段', (w) => (w.pairs ? w.sameRuns : '')],
    ]
    rows.forEach(([k, fn]) => lines.push([k, ...cols.map(fn)].join(',')))
    const w = all
    lines.push('# 和值九组（下限包含、上限不含）')
    lines.push('组别,实测期数,理论期数,差值')
    w.bins.forEach((v, i) => {
      const e = probs[i] * w.n
      lines.push(`${SUM_BIN_LABELS[i]},${v},${e.toFixed(2)},${(v - e).toFixed(2)}`)
    })
    lines.push('# 和尾 0-9')
    lines.push(`和尾,${Array.from({ length: 10 }, (_, i) => i).join(',')}`)
    lines.push(`期数,${w.tails.join(',')}`)
    lines.push('# 八项整体检验')
    lines.push('检验,原始p,BH校正q,Bonferroni,样本数,结论')
    tests.forEach((t) => lines.push(`${t.name},${pfmt(t.p)},${pfmt(t.q)},${pfmt(t.bonf)},${t.n},${testVerdict(t).text}`))
    if (backtest && backtest.summary.length) {
      lines.push(`# 八规则严格前推回测（${backtest.year} 年，预热 ${WARMUP} 期，规则版本 ${BACKTEST_RULE_VERSION}）`)
      lines.push('规则,有效期数,命中数,分母,命中率,较25%百分点差,排名,95%区间半宽,p,q')
      backtest.summary.forEach((r) =>
        lines.push(
          [r.name, r.n, r.hits, r.n * 20, (r.rate * 100).toFixed(2) + '%', (r.delta * 100).toFixed(2), r.rank, pfmt(r.half), pfmt(r.p), pfmt(r.q)].join(','),
        ),
      )
      if (backtest.tieMean != null) lines.push(`规则⑦同分敏感性平均命中率,${(backtest.tieMean * 100).toFixed(3)}%`)
    }
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'kl8_metrics.csv'
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const maxBin = Math.max(...all.bins, ...probs.map((p) => p * all.n), 1)

  return (
    <div className="page">
      <KL8StatusPanel draws={draws} onGoData={onGoData} />

      <Card title="时间窗口对照" tag={`${WINDOW_SIZES.join(' / ')} 期与全部历史同屏比较`}>
        <WindowTable windows={windows} all={all} />
        <p className="muted small" style={{ marginTop: 8 }}>
          每个窗口各自独立重算：逐期指标分母为窗口期数，相邻期指标分母为窗口内 n−1 对；
          历史不足时标注实际可用期数，单期没有相邻期时显示「暂无数据」，首期不按 0 参与均值。
          普通斜连 = 本期号码与上期任一号码相差 1 的个数；奇/偶斜连按相差 2 且按本期号码奇偶分别统计，
          三项互不替代。
        </p>
      </Card>

      <div className="grid-2">
        <Card title="和值九组对照" tag={`全部历史 ${all.n} 期`}>
          <div className="bar-list">
            {all.bins.map((v, i) => {
              const e = probs[i] * all.n
              return (
                <div key={i} className="bar-row" style={{ display: 'grid', gridTemplateColumns: '92px 1fr 100px', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                  <span className="bar-label mono">{SUM_BIN_LABELS[i]}</span>
                  <span className="bar-track">
                    <span className="bar-fill bar-red" style={{ width: `${(v / maxBin) * 100}%` }} />
                  </span>
                  <span className="bar-value mono small">
                    {v} / 理论 {e.toFixed(1)}（{(v - e) >= 0 ? '+' : ''}
                    {(v - e).toFixed(1)}）
                  </span>
                </div>
              )
            })}
          </div>
          <p className="muted small">
            边界 650 / 700 / 750 / 800 / 850 / 900 / 950 / 1000，下限包含、上限不含；
            理论期数按 80 选 20 不放回精确组合计算（和值均值 810、标准差 90）。
          </p>
        </Card>

        <Card title="十种和尾与 012 路" tag={`全部历史 ${all.n} 期`}>
          <div className="chip-row">
            {all.tails.map((v, i) => (
              <span key={i} className="chip">
                <b className="mono">尾 {i}</b>
                <i>{v} 期</i>
              </span>
            ))}
          </div>
          <div className="chip-row" style={{ marginTop: 10 }}>
            {all.routes.map((v, i) => (
              <span key={i} className={`chip road-chip road-${i}`}>
                <b className="mono">{i} 路</b>
                <i>{v} 期</i>
              </span>
            ))}
          </div>
          <p className="muted small" style={{ marginTop: 8 }}>
            012 路 = 和值除以 3 的余数；原始余数连续段 {all.routeRuns} 段、相邻期是否同路的连续段{' '}
            {all.pairs ? all.sameRuns : '暂无数据'} 段，两者统计对象不同，不能混用。
          </p>
        </Card>
      </div>

      <div className="grid-2">
        <Card title="和值、奇号、连号" tag="全部历史均值">
          <div className="chip-row">
            <span className="chip">和值均值 {num(all.sumAvg)}（理论 810）</span>
            <span className="chip">样本标准差 {num(all.sumSd)}（理论 90）</span>
            <span className="chip">奇号均值 {num(all.oddAvg)}（理论 10）</span>
            <span className="chip">连号组数 {num(all.blocksAvg)}</span>
            <span className="chip">最长连号 {num(all.longestAvg)}</span>
          </div>
          <p className="muted small" style={{ marginTop: 8 }}>
            连号按「长度至少 2、两端都无法再延伸」的连续段分别计组，01/02/03 只算一组；没有连号时最长连号为 0。
            和值高于 / 等于 / 低于 810 的期数分别为 {all.sumGt} / {all.sumEq} / {all.sumLt}。
          </p>
        </Card>
        <Card title="80 号频次（全部历史）" tag={`每号理论 ${all.theoreticalFreq.toFixed(2)} 次`}>
          <div className="cell-balls wrap">
            {all.freq.map((c, i) => {
              const n = i + 1
              const diff = c - all.theoreticalFreq
              return (
                <span key={n} className="chip" style={{ minWidth: 62 }}>
                  <Ball n={n} kind="auto" size="xs" />
                  <i className="mono" style={{ color: Math.abs(diff) > 20 ? 'var(--red)' : undefined }}>
                    {c}
                  </i>
                </span>
              )
            })}
          </div>
          <p className="muted small" style={{ marginTop: 8 }}>
            频次高低只是历史计数，每个号码每期开出概率始终是 25%，频次偏差不改变下期概率。
          </p>
        </Card>
      </div>

      <Card title="八项整体检验" tag={`样本：${testData.label} · ${testData.list.length} 期 · 阈值 0.05`}>
        <div className="row-actions">
          <button className={`tab-btn ${scope === 'all' ? 'chip-green' : ''}`} onClick={() => setScope('all')}>
            全部历史
          </button>
          <button className={`tab-btn ${scope === 'year' ? 'chip-green' : ''}`} onClick={() => setScope('year')}>
            {activeYear ? `${activeYear} 年` : '本年度'}
          </button>
          <button className={`tab-btn ${scope === '100' ? 'chip-green' : ''}`} onClick={() => setScope('100')}>
            近 100 期
          </button>
          <span className="muted small">p 为原始值，q 为 BH 校正、Bonferroni 为 ×8 校正；三者需同看。</span>
        </div>
        {tests.length ? (
          <div className="table-scroll">
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>检验名称</th>
                  <th>原始 p</th>
                  <th>BH 校正 q</th>
                  <th>Bonferroni</th>
                  <th>样本数</th>
                  <th>结论</th>
                </tr>
              </thead>
              <tbody>
                {tests.map((t) => {
                  const v = testVerdict(t)
                  return (
                    <tr key={t.name}>
                      <td>
                        {t.name}
                        {t.note && (
                          <div className="muted small" style={{ fontWeight: 400 }}>
                            {t.note}
                          </div>
                        )}
                      </td>
                      <td className="mono">{pfmt(t.p)}</td>
                      <td className="mono">{pfmt(t.q)}</td>
                      <td className="mono">{pfmt(t.bonf)}</td>
                      <td className="mono">{t.n}</td>
                      <td className={v.level === 'warn' ? 'text-red' : 'muted'}>{v.text}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Note tone="warn">样本不足 2 期，暂无法做整体检验。</Note>
        )}
        <p className="muted small" style={{ marginTop: 8 }}>
          八项固定顺序：和值均值 → 和值九区间 → 十种和尾 → 012 路频次 → 和值单双切换 → 重号均值 →
          奇号均值 → 80 号频次。和值均值、重号均值、奇号均值、单双切换用正态近似（单双切换含连续性校正），
          其余用卡方检验；多重比较同时给 BH 校正 q 与 Bonferroni。出现 p&lt;0.05 但 q≥0.05 时按「不显著」处理，
          不得把短期偏差写成下期预测。
        </p>
      </Card>

      <Card title="八规则严格前推回测" tag={`${activeYear || '—'} 年 · 预热 ${WARMUP} 期 · 规则版本 ${BACKTEST_RULE_VERSION}`}>
        <div className="row-actions">
          {years.map((y) => (
            <button key={y} className={`tab-btn ${activeYear === y ? 'chip-green' : ''}`} onClick={() => setYear(y)}>
              {y} 年
            </button>
          ))}
          <button className="tab-btn" onClick={exportCsv}>
            导出统计与回测 CSV
          </button>
        </div>
        {backtest?.short ? (
          <Note tone="warn">
            该年只有 {backtest.count} 期，不足预热 50 期 + 测试样本，暂无法回测。请先补齐历史数据。
          </Note>
        ) : backtest?.summary?.length ? (
          <>
            <div className="table-scroll">
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th>规则</th>
                    <th>测试期数</th>
                    <th>命中数 / 分母</th>
                    <th>命中率</th>
                    <th>较 25% 基准</th>
                    <th>排名</th>
                    <th>95% 区间</th>
                    <th>p</th>
                    <th>组内 q</th>
                  </tr>
                </thead>
                <tbody>
                  {backtest.summary.map((r) => (
                    <tr key={r.id}>
                      <td>{r.name}</td>
                      <td className="mono">{r.n}</td>
                      <td className="mono">
                        {r.hits} / {r.n * 20}
                      </td>
                      <td className="mono">{pct(r.rate)}</td>
                      <td className={`mono ${r.delta >= 0 ? 'text-red' : 'text-blue'}`}>
                        {(r.delta * 100).toFixed(2)} pp
                      </td>
                      <td className="mono">{r.rank}</td>
                      <td className="mono small">
                        {pct(r.rate - (r.half || 0))} ~ {pct(r.rate + (r.half || 0))}
                      </td>
                      <td className="mono">{pfmt(r.p)}</td>
                      <td className="mono">{pfmt(r.q)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {backtest.tieMean != null && (
              <Note>
                规则⑦「遗漏接近 3 期」第 20 位同分敏感性：对边界同分组按剩余名额占比加权，全部等可能取法的平均命中率为{' '}
                <b>{(backtest.tieMean * 100).toFixed(2)}%</b>，不是只报一次打破平局的最高值。
              </Note>
            )}
          </>
        ) : (
          <Note tone="warn">暂无可回测数据。</Note>
        )}
        <p className="muted small">
          每期只用目标期之前的数据（先保留 {WARMUP} 期历史再逐期滚动），同分用固定随机序列
          random.Random(int(期号)+20261226) 稳定排序，规则版本 {BACKTEST_RULE_VERSION}。
          表中为<b>号码命中率</b>，不是整注中奖率，更不是收益率；25% 只是随机选 20 个号码的期望比例。
          规则改变或随机实现改变必须另记版本，不按结果反复换规则或起点。
        </p>
      </Card>

      <Card title="冻结跟踪（2026345 起前 100 个有效开奖期）" tag={frozen.frozen ? '已满 100 期，成绩冻结' : `进度 ${frozen.done}/100`}>
        {frozen.pending ? (
          <Note tone="warn">
            数据尚未覆盖第 2026345 期之后的期号，冻结批次暂未开始。该批次只在数据到位后固定跟踪，
            不根据结果反复调整起点。
          </Note>
        ) : (
          <>
            <div className="table-scroll">
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th>规则</th>
                    <th>已跟踪期数</th>
                    <th>命中率</th>
                    <th>较 25%</th>
                  </tr>
                </thead>
                <tbody>
                  {frozen.summary.map((r) => (
                    <tr key={r.id}>
                      <td>{r.name}</td>
                      <td className="mono">{r.n}</td>
                      <td className="mono">{pct(r.rate)}</td>
                      <td className="mono">{(r.delta * 100).toFixed(2)} pp</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small">
              截止第 {frozen.last} 期，已跟踪 {frozen.done} 期
              {frozen.frozen ? '，本批成绩已冻结' : '（阶段结果，满 100 期后冻结）'}。
              升级时若已有后续开奖，这里属于历史补算，与真正事前锁定的验证不同，不能混为一谈。
            </p>
          </>
        )}
      </Card>

      <Card title="开奖后复盘（AI 历史终选）" tag="程序核算命中与中奖注数">
        <p className="muted small">
          只读取已存的每期 Agent 多轮终选号码，用对应期真实开奖做离线核对：命中个数、是否达到该玩法奖级、待核条数
          全部由程序算出。升级后才补做的核对标为「历史补算（replay）」，不计入事前成绩；没有开奖结果时保持待核，
          不当成零命中。金额与盈亏需按官方奖额另算，这里不给收益率。
        </p>
        <div className="row-actions">
          <button className="btn-primary" onClick={runPostDrawReview} disabled={postLoading}>
            {postLoading ? '正在核算…' : '拉取 AI 历史并核算'}
          </button>
          {postDraw && (
            <span className="muted small">
              已核 {postDraw.checked} 期 / 待核 {postDraw.pending} 期 · 共 {postDraw.tickets} 注 · 中奖{' '}
              {postDraw.wins} 注 · 头奖级 {postDraw.top} 注
            </span>
          )}
        </div>
        {postErr && <Note tone="warn">{postErr}</Note>}
        {postDraw?.rows?.length > 0 && (
          <div className="table-scroll" style={{ marginTop: 10 }}>
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>目标期</th>
                  <th>Agent 多轮终选</th>
                  <th>实际开奖命中</th>
                  <th>命中个数</th>
                  <th>奖级</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {postDraw.rows.map((r) => (
                  <tr key={r.issue}>
                    <td className="mono">{r.issue}</td>
                    <td className="mono small">{r.picks.map((n) => String(n).padStart(2, '0')).join(' ')}</td>
                    <td className="mono small">{r.hits.join(' ') || '无'}</td>
                    <td className="mono">{r.hitCount ?? '—'}</td>
                    <td className="mono">{r.prize ?? '—'}</td>
                    <td className="muted small">{r.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {postDraw?.rows?.length > 0 && (
          <p className="muted small">
            以上为历史补算（replay），与真正事前锁定的验证不同，不能当作事前命中率；同期多注也不按多个独立期计数。
          </p>
        )}
      </Card>

      <Card className="disclaimer-card">
        <div className="disclaimer-inner">
          <div>
            <h4>⚠️ 口径说明</h4>
            <p>
              本页所有指标均来自历史开奖的描述性统计与严格前推回测，只回答「过去发生了什么」。
              开奖是独立随机事件，任何窗口统计、检验结论和回测排名都不能提高下一期的中奖概率，
              也不构成投注建议。
            </p>
          </div>
        </div>
      </Card>
    </div>
  )
}
