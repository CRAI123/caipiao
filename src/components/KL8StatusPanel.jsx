// 快乐8 数据状态面板 —— 首页/统计页共用
// 展示：数据是否更新成功、最近一期、最后同步时间、来源、新增期数、异常数、回填进度
import React, { useMemo } from 'react'
import { Card, Note } from './common.jsx'
import { loadSyncStatus, toAscending } from '../lib/kl8Store.js'
import { loadBets, reconcile } from '../lib/kl8Reconcile.js'
import { windowStats } from '../lib/kl8Metrics.js'

const fmtTime = (s) => {
  if (!s) return '—'
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return s
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function KL8StatusPanel({ draws, onGoData }) {
  const status = loadSyncStatus()
  const asc = useMemo(() => toAscending(draws), [draws])
  const recon = useMemo(() => {
    const bets = loadBets()
    if (!bets.length) return null
    return reconcile(bets, asc)
  }, [asc])

  const latest = draws[0]
  const w30 = useMemo(() => windowStats(asc, 30), [asc])
  const w100 = useMemo(() => windowStats(asc, 100), [asc])
  const isSample = !!latest?.sample
  const syncOk = status?.lastAttemptOk === true && !isSample
  const stateText = isSample
    ? '演示数据（未联网）'
    : syncOk
      ? '已更新成功'
      : status?.lastSyncAt
        ? '上次同步失败，当前仍为上一份有效数据'
        : '尚未同步'
  const stateTone = isSample ? 'warn' : syncOk ? 'ok' : 'warn'

  return (
    <Card title="数据状态" tag={`截至第 ${latest?.id ?? '—'} 期`}>
      <div className="chip-row" style={{ marginBottom: 10 }}>
        <span className={`chip ${stateTone === 'ok' ? 'chip-green' : 'chip-red'}`}>
          <b>{stateText}</b>
        </span>
        <span className="chip">最近一期 {latest?.id ?? '—'}（{latest?.date || '日期缺失'}）</span>
        <span className="chip">最后成功同步 {fmtTime(status?.lastSyncAt)}</span>
        <span className="chip">来源 {status?.source || (isSample ? '内置演示数据' : '本地快照')}</span>
        <span className="chip">本次新增 {status?.added ?? 0} 期</span>
        <span className="chip">异常 {status?.errors ?? 0} 条</span>
        <span className="chip">
          回填 {recon ? `${recon.stats.filled}/${recon.stats.total}` : '无选号记录'}
          {recon && recon.stats.pending ? `（待核 ${recon.stats.pending}）` : ''}
        </span>
      </div>
      <div className="table-scroll">
        <table className="ledger-table">
          <thead>
            <tr>
              <th>窗口</th>
              <th>起止期号</th>
              <th>和值均值</th>
              <th>重号均值</th>
              <th>奇号均值</th>
              <th>最长连号</th>
            </tr>
          </thead>
          <tbody>
            {[w30, w100].map((w) => (
              <tr key={w.n}>
                <td>{w.label}</td>
                <td className="mono muted small">
                  {w.first || '—'} → {w.last || '—'}
                </td>
                <td className="mono">{w.sumAvg ?? '暂无数据'}</td>
                <td className="mono">{w.repeatAvg ?? '暂无数据'}</td>
                <td className="mono">{w.oddAvg ?? '暂无数据'}</td>
                <td className="mono">{w.longestAvg ?? '暂无数据'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small" style={{ marginTop: 8 }}>
        理论参照：和值均值 810、重号均值 5、奇号均值 10；相邻期指标只统计窗口内部的
        n−1 对，首期不按 0 计入。
        {w30.n > 1 && w100.n > 1 && w100.sumAvg !== null && w30.sumAvg !== null && (
          <>
            {' '}
            近 30 期与近 100 期相比：和值均值 {w30.sumAvg > w100.sumAvg ? '高' : '低'}{' '}
            {Math.abs(w30.sumAvg - w100.sumAvg).toFixed(1)}，重号均值{' '}
            {(w30.repeatAvg ?? 0) >= (w100.repeatAvg ?? 0) ? '高' : '低'}{' '}
            {Math.abs((w30.repeatAvg ?? 0) - (w100.repeatAvg ?? 0)).toFixed(2)}。
          </>
        )}{' '}
        差异属于历史波动，不代表下期更容易回到理论值。
      </p>
      {status && status.lastAttemptOk === false && status.error && (
        <Note tone="warn">上次更新未通过：{status.error}（已保留上一份有效数据）</Note>
      )}
      {onGoData && (
        <div className="row-actions">
          <button className="tab-btn" onClick={onGoData}>
            打开数据管理
          </button>
        </div>
      )}
    </Card>
  )
}
