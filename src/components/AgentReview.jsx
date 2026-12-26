// ============================================================
// 学习中心 ·「Agent 复盘」区（只读）
//
// 正常期由程序完成检查（不调用大模型）；只有确认需要调查的异常才入队事件。
// 本区区分「程序检查」与「模型判断」，展示证据、下一步、耗时与调用次数；
// 时间线/证据/调用账本属于敏感日志，展开需管理员令牌；手动执行也需管理员令牌。
// Agent 不能改票、下单、推送、调权或发版——这里只展示诊断结论。
// ============================================================
import React, { useCallback, useEffect, useState } from 'react'
import { Card, Note } from './common.jsx'
import { getAgentReview, getAgentEvent, runAgentNow, runAgentPatrol, setAgentConfig } from '../lib/api.js'

const KIND_LABEL = {
  BACKFILL_MISSING: '已开奖但未回填',
  PLAY_SCOPE_CONFLICT: '同期不同玩法冲突',
  SNAPSHOT_MISMATCH: '快照与当前统计不一致',
  CALL_COUNT_MISMATCH: '调用计数与阶段不符',
  DUPLICATE_RECORDS: '存在重复记录',
}

const VERDICT_LABEL = { OK: '未发现问题', ISSUE: '发现问题', NEED_DATA: '证据不足' }
const VERDICT_TONE = { OK: 'ok', ISSUE: 'bad', NEED_DATA: 'warn' }
const STATUS_LABEL = { pending: '待处理', running: '执行中', done: '已完成', failed: '执行失败' }
const LEVEL_LABEL = { ok: '正常', info: '提示', warn: '注意', error: '异常' }

function fmtTime(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts).slice(0, 16)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const fmtCost = (cost) => {
  if (!cost) return '未知'
  if (cost.status === 'known' && cost.amount != null) return `${cost.amount} ${cost.currency || ''}`
  if (cost.status === 'partial' && cost.amount != null) return `部分 ${cost.amount} ${cost.currency || ''}`
  return '未知'
}

export default function AgentReview({ game }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState('')
  const [detail, setDetail] = useState(null)
  const [detailErr, setDetailErr] = useState('')
  const [openId, setOpenId] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getAgentReview(game)
      setData(res?.ok ? res : null)
      setErr(res?.ok ? '' : res?.error || '读取失败')
    } catch (e) {
      setData(null)
      setErr(e?.message || '读取失败')
    } finally {
      setLoading(false)
    }
  }, [game])

  useEffect(() => {
    load()
  }, [load])

  async function openEvent(id) {
    if (openId === id) {
      setOpenId(null)
      setDetail(null)
      return
    }
    setOpenId(id)
    setDetail(null)
    setDetailErr('')
    if (!token) {
      setDetailErr('展开时间线、证据与调用账本需要管理员令牌')
      return
    }
    setBusy('detail')
    try {
      const res = await getAgentEvent({ game, eventId: id, token })
      if (res?.ok) setDetail(res.detail)
      else setDetailErr(res?.error || '读取失败')
    } catch (e) {
      setDetailErr(e?.message || '读取失败')
    } finally {
      setBusy('')
    }
  }

  async function runNow() {
    if (!token) {
      setMsg('请先填写管理员令牌')
      return
    }
    setBusy('run')
    setMsg('')
    try {
      const res = await runAgentNow({ game, token, limit: 1 })
      const list = res?.agent?.results || []
      setMsg(
        list.length
          ? `已处理 ${list.length} 条：${list
              .map((r) => `${r.drawId ? `第${r.drawId}期 ` : ''}${r.status || r.skipped || ''}${r.verdict ? `（${VERDICT_LABEL[r.verdict] || r.verdict}）` : ''}`)
              .join('；')}`
          : '当前没有待处理事件',
      )
      await load()
    } catch (e) {
      setMsg(e?.message || '执行失败')
    } finally {
      setBusy('')
    }
  }

  async function runPatrolNow() {
    if (!token) {
      setMsg('请先填写管理员令牌')
      return
    }
    setBusy('patrol')
    setMsg('')
    try {
      const res = await runAgentPatrol({ token })
      const p = res?.patrol
      setMsg(p ? `巡检完成：${(p.plan?.summary || '').slice(0, 60)}（模型请求 ${p.modelCalls} 次）` : '巡检未返回结果')
      await load()
    } catch (e) {
      setMsg(e?.message || '巡检失败')
    } finally {
      setBusy('')
    }
  }

  async function toggleConfig(enabled) {    if (!token) {
      setMsg('请先填写管理员令牌')
      return
    }
    setBusy('config')
    try {
      const patch = enabled === 'game' ? { games: { [game]: !data?.config?.gameEnabled } } : { enabled: false }
      const res = await setAgentConfig({ patch, token })
      setMsg(`已保存：总开关${res?.config?.enabled ? '开启' : '关闭'}，本彩种${res?.config?.games?.[game] ? '开启' : '关闭'}`)
      await load()
    } catch (e) {
      setMsg(e?.message || '保存失败')
    } finally {
      setBusy('')
    }
  }

  const rule = data?.ruleResult || null
  const events = data?.events || []
  const allowed = Boolean(data?.allowed)
  const enabled = Boolean(data?.config?.enabled)

  return (
    <Card title="Agent 复盘（只读）" tag="agent_events">
      <p className="muted small">
        开奖回填完成后，程序先生成只读快照并做规则检查：期号、数据源、玩法和期号范围、回填状态、重复记录、请求计数。
        正常期只保存检查结果，<b>不额外调用大模型</b>；只有确认需要调查的异常才入队，由 Agent 逐个查证并给出结论。
        Agent 只出有证据的诊断，不能改票、下单、推送、调整权重或发布版本；结论也不会回流到选号与经验笔记。
      </p>

      {loading && !data && <Note>正在读取 Agent 状态…</Note>}
      {err && <Note tone="warn">Agent 状态读取失败：{err}</Note>}

      {data && (
        <>
          <div className="learn-toolbar">
            <span className="mono small muted">
              总开关：{enabled ? '开启' : '关闭'} · 本彩种：{data?.config?.gameEnabled ? '允许' : '不允许'} · 待处理事件：{data?.pending ?? 0}
              {data?.llmReady === false ? ' · 模型未配置（只做程序检查）' : ''}
            </span>
            <button className="tab-btn" onClick={load} disabled={loading}>
              {loading ? '读取中…' : '刷新'}
            </button>
          </div>

          {!enabled && (
            <Note>
              当前默认关闭，程序检查结果仍会照常保存。开启后先只放开快乐8，确认轨迹与费用正常再逐个放开其他彩种；
              关闭后不再新增任何模型请求，已入队事件保持待处理，不影响原有选号、兑奖、回填与自动权重。
            </Note>
          )}

          {/* 每日全彩种巡检（程序基线 + 可选模型编排） */}
          {(() => {
            const p = data?.patrol
            const plan = p?.plan
            return (
              <div style={{ marginTop: 12 }}>
                <div className="learn-toolbar">
                  <span className="mono small muted">
                    今日巡检 {p?.day || '—'} ·{' '}
                    {p ? (p.status === 'planned' ? '模型已编排' : p.status === 'fallback' ? '模型编排未采纳，用程序排序' : '程序基线') : '尚未生成'}
                  </span>
                  <button className="tab-btn" onClick={runPatrolNow} disabled={Boolean(busy) || !enabled}>
                    {busy === 'patrol' ? '巡检中…' : '立即巡检（全彩种）'}
                  </button>
                </div>
                {plan ? (
                  <>
                    <p className="small">{plan.summary}</p>
                    {plan.priority?.length > 0 ? (
                      <ol className="small" style={{ paddingLeft: 18 }}>
                        {plan.priority.map((x, i) => (
                          <li key={i}>
                            <b>{KIND_LABEL[x.issue] || x.issue}</b>
                            <span className="muted">（{x.game}）</span>：{x.reason}
                            {x.action ? <span className="muted"> → {x.action}</span> : null}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="muted small">没有需要优先处理的项目。</p>
                    )}
                    {plan.missing?.length > 0 && <p className="muted small">还缺：{plan.missing.join('、')}</p>}
                    <p className="muted small">
                      编排来源：{plan.source === 'model' ? `模型 ${p.model || ''}` : '程序确定性排序'} · 模型请求 {p.modelCalls} 次 ·
                      耗时 {(p.elapsedMs / 1000).toFixed(1)}s · 费用 {fmtCost(p.cost)}
                      {p.stopReason && p.stopReason !== 'finished' ? ` · 停止原因 ${p.stopReason}` : ''}
                    </p>
                  </>
                ) : (
                  <p className="muted small">
                    巡检在每天开奖回填后自动生成程序基线（不调用模型）；开启 Agent 后可点「立即巡检」让模型编排优先级。
                  </p>
                )}
              </div>
            )
          })()}

          {/* 程序检查（与模型判断分开显示） */}
          <div className="table-scroll" style={{ marginTop: 10 }}>
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>程序检查</th>
                  <th>第 {rule?.drawId ?? '—'} 期</th>
                  <th>结论</th>
                </tr>
              </thead>
              <tbody>
                {(rule?.checks || []).map((c, i) => (
                  <tr key={`${c.code}-${i}`}>
                    <td className="mono small">{LEVEL_LABEL[c.level] || c.level}</td>
                    <td className="mono small">{c.code}</td>
                    <td className="small">{c.text}</td>
                  </tr>
                ))}
                {!rule && (
                  <tr>
                    <td colSpan={3} className="muted small">
                      还没有规则检查结果：下一次开奖回填后自动生成（无异常也会保存一条「检查通过」）。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {rule && (
            <p className="muted small">
              规则版本 {data?.ruleVersion || '—'} · 审计版本 {data?.auditVersion || '—'} · 检查时间 {fmtTime(rule.createdAt)}
            </p>
          )}

          {/* 模型判断：事件与结论 */}
          <div className="table-scroll" style={{ marginTop: 10 }}>
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>期号</th>
                  <th>异常类型</th>
                  <th>状态</th>
                  <th>结论</th>
                  <th>调用</th>
                  <th>耗时</th>
                  <th>费用</th>
                  <th>展开</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => {
                  const r = e.result || {}
                  return (
                    <tr key={e.id}>
                      <td className="mono">{e.drawId}</td>
                      <td className="small">{KIND_LABEL[e.kind] || e.kind}</td>
                      <td className="muted small">{STATUS_LABEL[e.status] || e.status}</td>
                      <td className="small">
                        {r.verdict ? (
                          <span className={`mono small agent-verdict agent-${VERDICT_TONE[r.verdict] || 'warn'}`}>
                            {VERDICT_LABEL[r.verdict] || r.verdict}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="mono small">
                        {r.modelCalls != null ? `${r.modelCalls} 次模型 / ${r.toolCalls ?? 0} 次工具` : '—'}
                      </td>
                      <td className="mono small">{r.elapsedMs != null ? `${(r.elapsedMs / 1000).toFixed(1)}s` : '—'}</td>
                      <td className="mono small">{fmtCost(r.cost)}</td>
                      <td>
                        <button className="tab-btn" onClick={() => openEvent(e.id)} disabled={busy === 'detail'}>
                          {openId === e.id ? '收起' : '查看'}
                        </button>
                      </td>
                    </tr>
                  )
                })}
                {!events.length && (
                  <tr>
                    <td colSpan={8} className="muted small">
                      暂无调查事件：程序检查未发现需要调查的异常，或该期还没有开奖回填。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {openId != null && (
            <div style={{ marginTop: 8 }}>
              {detailErr && <Note tone="warn">{detailErr}</Note>}
              {detail && (
                <>
                  <p className="small">
                    <b>结论</b>：{VERDICT_LABEL[detail.result?.verdict] || detail.result?.verdict || '—'} ·{' '}
                    {detail.result?.summary || '—'}
                    {detail.result?.overridden ? '（模型结论与程序硬错误冲突，已按程序判定）' : ''}
                  </p>
                  {detail.result?.nextCheck && <p className="muted small">建议下一步：{detail.result.nextCheck}</p>}
                  {detail.result?.missing?.length > 0 && (
                    <p className="muted small">缺失项：{detail.result.missing.join('、')}</p>
                  )}
                  <p className="muted small">
                    停止原因：{detail.result?.stopReason || detail.stopReason || '—'} · 尝试 {detail.attempts} 次 · 模型{' '}
                    {detail.result?.model || '—'}
                  </p>
                  {detail.result?.findings?.length > 0 && (
                    <ul className="small">
                      {detail.result.findings.map((f, i) => (
                        <li key={i}>
                          {f.fact}
                          <span className="mono muted"> 〔{f.evidenceIds.join('、')}〕</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="table-scroll">
                    <table className="ledger-table">
                      <thead>
                        <tr>
                          <th>证据</th>
                          <th>来源</th>
                          <th>摘要</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(detail.evidence || []).map((ev) => (
                          <tr key={ev.id}>
                            <td className="mono">{ev.id}</td>
                            <td className="mono small">{ev.source}</td>
                            <td className="small">{ev.summary}</td>
                          </tr>
                        ))}
                        {!detail.evidence?.length && (
                          <tr>
                            <td colSpan={3} className="muted small">
                              没有落库证据（事件可能未执行或执行中断）。
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  <div className="table-scroll" style={{ marginTop: 6 }}>
                    <table className="ledger-table">
                      <thead>
                        <tr>
                          <th>时间线</th>
                          <th>动作</th>
                          <th>结果</th>
                          <th>耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(detail.ledger || []).map((l, i) => (
                          <tr key={i}>
                            <td className="mono small">{fmtTime(l.createdAt)}</td>
                            <td className="mono small">
                              {l.action === 'llm' ? `模型 ${l.name || ''}` : `工具 ${l.name || ''}`}
                            </td>
                            <td className="small">{l.detail || (l.ok ? '成功' : '失败')}</td>
                            <td className="mono small">{l.latencyMs ? `${l.latencyMs}ms` : '—'}</td>
                          </tr>
                        ))}
                        {!detail.ledger?.length && (
                          <tr>
                            <td colSpan={4} className="muted small">
                              没有调用账本记录。
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          )}

          {/* 管理员：开关与手动执行 */}
          <div className="row-actions" style={{ marginTop: 12, flexWrap: 'wrap', gap: 8 }}>
            <input
              type="password"
              className="text-input"
              placeholder="管理员令牌（仅本次请求使用，不保存）"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              style={{ minWidth: 220 }}
            />
            <button className="tab-btn" onClick={() => toggleConfig('game')} disabled={Boolean(busy)}>
              {data?.config?.gameEnabled ? '关闭本彩种' : '开启本彩种'}
            </button>
            <button className="tab-btn" onClick={() => toggleConfig('off')} disabled={Boolean(busy)}>
              一键关闭 Agent
            </button>
            <button className="btn-primary" onClick={runNow} disabled={Boolean(busy) || !data?.pending}>
              {busy === 'run' ? '执行中…' : `手动处理待办（${data?.pending ?? 0}）`}
            </button>
          </div>
          {msg && <Note>{msg}</Note>}
          <p className="muted small">
            手动执行与展开敏感日志都需要服务端校验管理员令牌；未设置令牌或校验失败时该入口保持关闭。
            Agent 只在独立路径消费待处理事件，不会串进选号或 60 秒推送任务。
          </p>
        </>
      )}
    </Card>
  )
}
