// 数据管理 —— 全量历史抓取 / 校验合并 / 导入导出 / 选号记录回填
//
// 更新顺序：读取旧档 → 获取增量 → 校验并合并 → 回填历史记录 → 重算统计和回测
//          → 刷新界面及导出 → 写本次运行状态
// 校验失败一律保留上一份有效数据，不用空结果覆盖。
import React, { useMemo, useState } from 'react'
import { Card, Note, DrawBalls, ballKindByRange } from './common.jsx'
import { parseDrawText, SAMPLE_DRAWS, SAMPLE_NOTE } from '../data/sample.js'
import {
  runOnlineUpdate,
  runImportUpdate,
  loadSyncStatus,
  markOfflineRecompute,
  saveStoredHistory,
  findMissing,
  toAscending,
} from '../lib/kl8Store.js'
import {
  loadBets,
  saveBets,
  importBetsJson,
  reconcile,
  reconRowsCsv,
  BET_KEY,
} from '../lib/kl8Reconcile.js'

const fmtTime = (s) => {
  if (!s) return '—'
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return s
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function DataManager({ draws, setDraws }) {
  const [text, setText] = useState('')
  const [errors, setErrors] = useState([])
  const [msg, setMsg] = useState(null)
  const [fetching, setFetching] = useState(false)
  const [fetchMsg, setFetchMsg] = useState(null)
  const [fetchErr, setFetchErr] = useState(null)
  const [progress, setProgress] = useState(null)
  const [report, setReport] = useState(null)
  const [bets, setBets] = useState(() => loadBets())
  const [betText, setBetText] = useState('')
  const [betMsg, setBetMsg] = useState(null)
  const [betErr, setBetErr] = useState(null)
  const [recon, setRecon] = useState(null)
  const [recomputeMsg, setRecomputeMsg] = useState(null)

  const status = loadSyncStatus()
  const asc = useMemo(() => toAscending(draws), [draws])
  const missing = useMemo(() => findMissing(draws), [draws])

  async function doFetch() {
    setFetching(true)
    setFetchErr(null)
    setFetchMsg(null)
    setProgress(null)
    try {
      const res = await runOnlineUpdate(draws, {
        onPage: (p) =>
          setProgress(
            `正在抓取${p.full ? '全量历史' : '最近 100 期'}，已取得 ${p.total} 期…`,
          ),
      })
      setReport(res.report)
      if (!res.ok) {
        setFetchErr(
          `本次更新未通过校验，已保留上一份有效数据（截至第 ${draws[0]?.id} 期）：` +
            [...res.report.errors, ...res.report.conflicts, ...(res.report.missing.length ? [`缺期 ${res.report.missing.slice(0, 8).join('、')}`] : [])].slice(0, 3).join('；'),
        )
        return
      }
      setDraws(res.draws) // 校验通过后整体提交
      // 更新流程固定包含「回填历史记录」：新增 0 期、未生成新号码也照样检查全部待核记录
      const auto = reconcile(loadBets(), toAscending(res.draws))
      setRecon(auto)
      setFetchMsg(
        `更新成功：数据截止第 ${res.report.cutoff} 期（${res.report.cutoffDate || '日期缺失'}），` +
          `本次新增 ${res.report.added} 期，抓取 ${res.report.pages} 次共 ${res.report.fetched} 期，` +
          `库存全量 ${res.report.total} 期，来源：${res.report.source}；` +
          `已自动回填 ${auto.stats.filled}/${auto.stats.total} 行选号记录`,
      )
    } catch (e) {
      setFetchErr(`${e.message}（已保留上一份有效数据，当前最新第 ${draws[0]?.id} 期）`)
    } finally {
      setFetching(false)
      setProgress(null)
    }
  }

  function doImport() {
    const { draws: parsed, errors: errs } = parseDrawText(text)
    setErrors(errs)
    if (!parsed.length) {
      setMsg(null)
      return
    }
    const res = runImportUpdate(draws, parsed, { source: '手动导入' })
    setReport(res.report)
    if (!res.ok) {
      setMsg(null)
      setErrors([...errs, ...res.report.errors, ...res.report.conflicts].slice(0, 12))
      return
    }
    setDraws(res.draws)
    const auto = reconcile(loadBets(), toAscending(res.draws))
    setRecon(auto)
    setMsg(
      `导入成功：新增 ${res.report.added} 期，库存全量 ${res.report.total} 期，最新第 ${res.report.cutoff} 期` +
        `（同期同内容自动去重，冲突数据拒绝写入；已自动回填 ${auto.stats.filled}/${auto.stats.total} 行）`,
    )
  }

  function doRecompute() {
    markOfflineRecompute()
    setRecomputeMsg(
      `已离线重算统计与回测（${fmtTime(new Date().toISOString())}）。本次未联网，未更新「最后成功同步」时间，不冒充联网成功。`,
    )
  }

  function doExport() {
    const lines = draws
      .slice()
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((d) => [d.id, d.date, ...d.nums.map((n) => String(n).padStart(2, '0'))].join(','))
      .join('\n')
    const blob = new Blob([lines + '\n'], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'kl8_history.csv'
    a.click()
    URL.revokeObjectURL(a.href)
  }

  // ---------- 选号记录回填 ----------
  function doImportBets() {
    setBetErr(null)
    setBetMsg(null)
    if (!betText.trim()) return
    try {
      const list = importBetsJson(betText)
      if (!list.length) throw new Error('没有解析到任何记录')
      const next = saveBets(list)
      setBets(next)
      setBetMsg(`已导入 ${next.length} 条选号记录（联合键：目标期号 + 批次标识 + 注号，重复记录只保留一次）`)
    } catch (e) {
      setBetErr(`导入失败：${e.message}（每行/每条需含目标期号与号码）`)
    }
  }

  /** 独立回填：pick=0、没有新号码、新增 0 期都会执行 */
  function doReconcile() {
    setBetErr(null)
    setBetMsg(null)
    const list = bets.length ? bets : loadBets()
    const res = reconcile(list, asc)
    setRecon(res)
    if (res.conflicts.length) setBetErr(res.conflicts.slice(0, 3).join('；'))
    if (!list.length) setBetMsg('当前没有选号记录，回填已执行但没有可核对的行。')
  }

  function doExportRecon() {
    if (!recon) return
    const blob = new Blob([reconRowsCsv(recon.rows) + '\n'], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'kl8_settlement.csv'
    a.click()
    URL.revokeObjectURL(a.href)
  }

  return (
    <div className="page">
      <Note tone="warn">
        本站当前使用的{draws[0]?.sample ? `是${SAMPLE_NOTE}。` : '是真实开奖数据（官网抓取或手动导入）。'}
        每次更新都会<b>先校验、再整体提交</b>：按期号去重、保留全量历史，同期冲突或校验失败时保留上一份有效数据，
        不会用空结果覆盖。导入格式：每行一期，<code>期号,日期,20个号码</code>，分隔符支持空格/逗号/制表符，日期可省略。
      </Note>

      <Card title="数据状态" tag={`截至第 ${draws[0]?.id ?? '—'} 期`}>
        <div className="chip-row">
          <span className="chip">最后成功同步 {fmtTime(status?.lastSyncAt)}</span>
          <span className="chip">截止日 {draws[0]?.date || '—'}</span>
          <span className="chip">来源 {status?.source || (draws[0]?.sample ? '内置演示数据' : '本地快照')}</span>
          <span className="chip">本次新增 {status?.added ?? 0} 期</span>
          <span className="chip">异常 {status?.errors ?? 0} 条</span>
          <span className={`chip ${missing.length ? 'chip-red' : 'chip-green'}`}>缺期 {missing.length} 期</span>
          <span className="chip">库存全量 {draws.length} 期</span>
          <span className="chip">
            回填 {recon ? `${recon.stats.filled}/${recon.stats.total}` : bets.length ? '待执行' : '无记录'}
          </span>
        </div>
        {missing.length > 0 && (
          <Note tone="warn">
            按实际期号判断出的缺期（共 {missing.length} 期）：{missing.slice(0, 12).join('、')}
            {missing.length > 12 ? ' …' : ''}。缺期不会按自然日强行补开奖，请用「一键抓取」分页补齐或手动导入。
          </Note>
        )}
        {status?.lastAttemptOk === false && status?.error && (
          <Note tone="warn">上次更新未通过：{status.error}（当前仍为上一份有效数据）</Note>
        )}
        {status?.lastRecomputeAt && (
          <p className="muted small">
            最近一次离线重算：{fmtTime(status.lastRecomputeAt)}（不改变上面的同步时间）
          </p>
        )}
      </Card>

      <Card title="一键抓取开奖数据" tag="来源：中国福彩官网 · 增量 + 按需补齐全量">
        <p className="muted small">
          先抓最近 100 期做增量；若这一页的最早期号仍晚于本地最早期号（有缺口或历史更少），
          会自动补抓一次<b>全量历史</b>（官网一次返回 2020 年至今 2100+ 期），不再只保留最近 100 期。
          校验全部通过后才提交，任一请求失败立即中止并保留旧数据。来源为
          <a href="https://www.cwl.gov.cn/ygkj/wqkjgg/kl8/" target="_blank" rel="noreferrer">
            中国福彩官网开奖公告
          </a>
          ，需以 <code>npm run dev</code> / <code>npm run preview</code> 运行。
        </p>
        <div className="row-actions">
          <button className="btn-primary" onClick={doFetch} disabled={fetching}>
            {fetching ? '正在抓取…' : '抓取并校验更新'}
          </button>
          <button className="tab-btn" onClick={doRecompute}>
            离线重算
          </button>
          <span className="muted small">
            当前共 {draws.length} 期，最新 {draws[0]?.id} 期
          </span>
        </div>
        {progress && <p className="note note-info">{progress}</p>}
        {fetchMsg && <p className="note note-info">{fetchMsg}</p>}
        {recomputeMsg && <p className="note note-info">{recomputeMsg}</p>}
        {fetchErr && <div className="note note-warn">抓取失败：{fetchErr}</div>}
        {report && (report.errors.length > 0 || report.conflicts.length > 0) && (
          <div className="note note-warn">
            <b>校验未通过明细：</b>
            <ul className="error-list">
              {[...report.errors, ...report.conflicts].slice(0, 6).map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <div className="grid-2">
        <Card title="导入历史开奖数据" tag="粘贴后点导入">
          <textarea
            className="import-area mono"
            rows={10}
            placeholder={
              '2026296,2026-11-06,01,02,04,07,13,15,19,30,34,42,44,45,48,50,54,63,67,71,73,74\n2026295 03 05 09 12 18 21 25 28 33 37 41 46 49 52 58 61 66 69 75 79'
            }
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="row-actions">
            <button className="btn-primary" onClick={doImport} disabled={!text.trim()}>
              导入并校验合并
            </button>
            <button
              className="tab-btn"
              onClick={() => {
                setText('')
                setErrors([])
                setMsg(null)
              }}
            >
              清空输入
            </button>
            <button
              className="tab-btn"
              onClick={() => {
                setDraws(SAMPLE_DRAWS)
                setMsg('已切换为演示数据（演示数据不会写入全量历史库）')
              }}
            >
              恢复演示数据
            </button>
          </div>
          {msg && <p className="note note-info">{msg}</p>}
          {errors.length > 0 && (
            <div className="note note-warn">
              <b>{errors.length} 行未通过校验：</b>
              <ul className="error-list">
                {errors.slice(0, 8).map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="muted small">
            导入同样走「校验 → 合并 → 整体提交」：相同期号相同内容自动去重，相同期号不同内容直接拒绝并保留旧档。
          </p>
        </Card>

        <Card title="导出当前数据" tag={`${draws.length} 期`}>
          <p className="muted small">
            将当前数据导出为 CSV（期号,日期,20 个开奖号，按升序），便于在 Excel 中继续研究。
          </p>
          <button className="btn-primary" onClick={doExport}>导出 CSV</button>
          <button className="tab-btn" style={{ marginLeft: 8 }} onClick={() => saveStoredHistory(draws)}>
            存为本地全量历史
          </button>
          <div className="data-preview">
            <b className="small">数据预览（最新 3 期）</b>
            <ul className="recent-list">
              {draws.slice(0, 3).map((d) => (
                <li key={d.id}>
                  <span className="recent-id mono">{d.id}</span>
                  <span className="recent-date muted mono">{d.date || '—'}</span>
                  <DrawBalls draw={d} size="xs" />
                </li>
              ))}
            </ul>
          </div>
        </Card>
      </div>

      <Card title="选号记录回填（独立执行）" tag="目标期号 + 批次标识 + 注号 联合键">
        <p className="muted small">
          回填已从新选号流程中独立出来：即使本次没有生成新号码、没有新增开奖期，也会检查所有待核记录；
          已存在的记录只做补算，不会重复创建票面。导入格式为 JSON 数组，字段可用
          <code>time / code / no / n / kind / pool / mult / nums</code>。
          目标期未入库时结果留空并区分「尚未入库」与「历史数据缺失」；
          玩法 N 缺失时只算交集，「是否全中」标为不适用。命中个数不能推断盈利，倍数不放大号码命中数。
        </p>
        <textarea
          className="import-area mono"
          rows={6}
          placeholder={'[{"time":"2026-12-12 09:00:00","code":"2026332","no":1,"n":null,"kind":"-","pool":[],"mult":null,"nums":[4,5,6]}]'}
          value={betText}
          onChange={(e) => setBetText(e.target.value)}
        />
        <div className="row-actions">
          <button className="btn-primary" onClick={doImportBets} disabled={!betText.trim()}>
            导入选号记录
          </button>
          <button className="tab-btn" onClick={doReconcile}>
            执行回填
          </button>
          <button className="tab-btn" onClick={doExportRecon} disabled={!recon}>
            导出回填结果
          </button>
          <button
            className="tab-btn"
            onClick={() => {
              saveBets([])
              setBets([])
              setRecon(null)
              setBetMsg('已清空全部选号记录（仅清本地选号库，不影响开奖数据）')
            }}
          >
            清空选号记录
          </button>
          <span className="muted small">本地记录 {bets.length} 条 · 存储键 {BET_KEY}</span>
        </div>
        {betMsg && <p className="note note-info">{betMsg}</p>}
        {betErr && <div className="note note-warn">{betErr}</div>}

        {recon && (
          <>
            <div className="chip-row" style={{ marginTop: 10 }}>
              <span className="chip">共核对 {recon.stats.total} 行</span>
              <span className="chip">玩法明确 {recon.stats.withPlay} 行</span>
              <span className="chip">未标玩法 {recon.stats.withoutPlay} 行</span>
              <span className="chip">已回填 {recon.stats.filled} 行</span>
              <span className="chip">待核 {recon.stats.pending} 行</span>
              <span className="chip">覆盖开奖期 {recon.stats.drawsCovered} 期</span>
              <span className={recon.conflicts.length ? 'chip chip-red' : 'chip'}>
                冲突 {recon.conflicts.length} 条
              </span>
            </div>
            {recon.conflicts.length > 0 && (
              <Note tone="warn">{recon.conflicts.slice(0, 5).join('；')}</Note>
            )}
            {recon.invalid.length > 0 && (
              <Note tone="warn">{recon.invalid.slice(0, 5).join('；')}</Note>
            )}
            <div className="table-scroll" style={{ marginTop: 10 }}>
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th>期号</th>
                    <th>玩法 N</th>
                    <th>号码池</th>
                    <th>记录数</th>
                    <th>批次数</th>
                    <th>覆盖号码</th>
                    <th>池内命中</th>
                    <th>逐行命中合计</th>
                    <th>每注平均</th>
                    <th>理论 N/4</th>
                  </tr>
                </thead>
                <tbody>
                  {recon.stats.rows.map((g, i) => (
                    <tr key={i}>
                      <td className="mono">{g.code}</td>
                      <td className="mono">{g.n ?? '未标'}</td>
                      <td className="mono small">{g.pool.length ? g.pool.join(' ') : `单式（批次 ${g.batches}）`}</td>
                      <td className="mono">{g.records}</td>
                      <td className="mono">{g.batches}</td>
                      <td className="mono">{g.distinct}</td>
                      <td className="mono">{g.hitTotal}</td>
                      <td className="mono">{g.hitRows}</td>
                      <td className="mono">{g.avgHit === null ? '暂无数据' : g.avgHit.toFixed(2)}</td>
                      <td className="mono muted">{g.expectedAvg === null ? '—' : g.expectedAvg.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="table-scroll tall" style={{ marginTop: 10 }}>
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>目标期</th>
                    <th>记录时间</th>
                    <th>注号</th>
                    <th>玩法</th>
                    <th>号码</th>
                    <th>命中号码</th>
                    <th>命中个数</th>
                    <th>是否全中</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {recon.rows.slice(0, 60).map((r) => (
                    <tr key={r.key}>
                      <td className="mono">{r.row}</td>
                      <td className="mono">{r.code}</td>
                      <td className="mono muted small">{r.time}</td>
                      <td className="mono">{r.no}</td>
                      <td className="mono">{r.n ?? '未标'}</td>
                      <td className="mono small">{r.nums.map((n) => String(n).padStart(2, '0')).join(' ')}</td>
                      <td className="mono small">
                        {r.hitNumbers === null
                          ? '—'
                          : r.hitNumbers.length
                            ? r.hitNumbers.map((n) => String(n).padStart(2, '0')).join(' ')
                            : '无'}
                      </td>
                      <td className="mono">{r.hitCount === null ? '—' : r.hitCount}</td>
                      <td className="mono">{r.allHit === null ? '不适用' : r.allHit ? '是' : '否'}</td>
                      <td className="muted small">{r.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {recon.rows.length > 60 && (
              <p className="muted small">仅显示前 60 行，完整结果请用「导出回填结果」。</p>
            )}
          </>
        )}
      </Card>

      <Card title="全部数据" tag={`${draws.length} 期 · 最新在前`}>
        <p className="muted small">
          为避免一次渲染两千多期拖慢页面，表格只显示最近 300 期；完整数据请用上方「导出 CSV」。
        </p>
        <div className="table-scroll tall">
          <table className="ledger-table">
            <thead>
              <tr>
                <th>期号</th>
                <th>日期</th>
                <th>20 个开奖号</th>
                <th>来源</th>
              </tr>
            </thead>
            <tbody>
              {draws.slice(0, 300).map((d) => (
                <tr key={d.id}>
                  <td className="mono">{d.id}</td>
                  <td className="mono muted">{d.date || '—'}</td>
                  <td>
                    <span className="cell-balls wrap">
                      {d.nums.map((n) => (
                        <span key={n} className={`mini-ball mini-${ballKindByRange(n)}`}>
                          {String(n).padStart(2, '0')}
                        </span>
                      ))}
                    </span>
                  </td>
                  <td className="muted small">{d.sample ? '演示' : '真实'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  )
}
