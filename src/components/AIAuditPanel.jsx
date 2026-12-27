// Agent 多轮结果程序核验面板
// 显示：结构校验状态、单注任意奖/头奖/整组概率（全部由程序组合数学算出）、独立复核结论
// ⚠️ confidence 只是旧界面兼容字段，这里统一标注为「未验证预测优势」
import React from 'react'
import { Note } from './common.jsx'
import { verify, kl8Rates } from '../lib/aiReviewKit/audit.js'
import { fmtRate } from '../lib/aiReviewKit/index.js'

const VERDICT_LABEL = {
  PASS: { text: '复核通过（仅结构与票面）', cls: 'chip-green' },
  REJECT: { text: '复核不通过', cls: 'chip-red' },
  NEED_DATA: { text: '复核需补充数据', cls: '' },
}

/**
 * @param {object} props
 * @param {'kl8'|'fc3d'|'pl3'|'qxc'|'dlt'|'ssq'} props.game
 * @param {object} [props.audit] 服务端已算好的校验结果（快乐8 深度分析直接下发）
 * @param {object} [props.probabilities] 服务端下发的 kl8Rates(play)
 * @param {object} [props.reviewAudit] 独立复核结论 { verdict, errors, note }
 * @param {object} [props.input] 未下发校验结果时，用 { issue, pool, play, stage } 在本地面向程序核算
 * @param {object} [props.output] 对应模型输出（picks / straight…）
 */
export default function AIAuditPanel({ game, audit, probabilities, reviewAudit, input, output }) {
  const local = audit || (input && output ? verify(input, output) : null)
  const rates = probabilities || (game === 'kl8' && input?.play ? kl8Rates(input.play) : null)
  if (!local && !reviewAudit) return null
  const verdict = reviewAudit ? VERDICT_LABEL[reviewAudit.verdict] || VERDICT_LABEL.NEED_DATA : null
  return (
    <div style={{ marginTop: 12 }}>
      <div className="chip-row">
        <span className={`chip ${local?.ok ? 'chip-green' : 'chip-red'}`}>
          <b>程序校验</b>
          <i>{local ? (local.ok ? '结构通过' : `未通过：${local.error}`) : '未执行'}</i>
        </span>
        <span className="chip">
          <b>置信度</b>
          <i>未验证预测优势</i>
        </span>
        {verdict && (
          <span className={`chip ${verdict.cls}`}>
            <b>独立复核</b>
            <i>{verdict.text}</i>
          </span>
        )}
      </div>

      {rates && local?.ok && (
        <div className="table-scroll" style={{ marginTop: 8 }}>
          <table className="ledger-table">
            <thead>
              <tr>
                <th>事件</th>
                <th>理论概率（程序计算）</th>
                <th>命中组合数 / 总组合数</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>单注任意奖（选 {input?.play}）</td>
                <td className="mono">{fmtRate(rates.anyPrize)}</td>
                <td className="mono small">
                  {rates.anyPrize.wins.toLocaleString('zh-CN')} / {rates.anyPrize.total.toLocaleString('zh-CN')}
                </td>
              </tr>
              <tr>
                <td>单注全中（头奖级）</td>
                <td className="mono">{fmtRate(rates.top)}</td>
                <td className="mono small">
                  {rates.top.wins.toLocaleString('zh-CN')} / {rates.top.total.toLocaleString('zh-CN')}
                </td>
              </tr>
              <tr>
                <td>期望命中个数</td>
                <td className="mono">{rates.expectedHits}</td>
                <td className="muted small">等于 N/4，与选号方法无关</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      {local?.ok && !rates && (
        <div className="chip-row" style={{ marginTop: 8 }}>
          {local.anyPrize && (
            <span className="chip">
              整组至少一注任一奖 <b className="mono">{fmtRate(local.anyPrize)}</b>
            </span>
          )}
          {local.top && (
            <span className="chip">
              头奖 <b className="mono">{fmtRate(local.top)}</b>
            </span>
          )}
          {local.straight && (
            <span className="chip">
              直选并集 <b className="mono">{fmtRate(local.straight)}</b>
            </span>
          )}
          {local.tickets ? <span className="chip">票面 {local.tickets} 注</span> : null}
          {local.overlap?.length ? <span className="chip chip-red">等价重复 {local.overlap.length} 注</span> : null}
        </div>
      )}

      {local?.warning && <Note tone="warn">{local.warning}</Note>}
      {reviewAudit && reviewAudit.errors?.length > 0 && (
        <Note tone="warn">
          复核指出的问题：{reviewAudit.errors.slice(0, 4).map((e) => `${e.field}：${e.reason}`).join('；')}
        </Note>
      )}
      {reviewAudit?.note && <p className="muted small">复核说明：{reviewAudit.note}</p>}
      <p className="muted small" style={{ marginTop: 6 }}>
        以上概率由程序按等概率独立开奖模型计算，属于理论中奖事件概率，不是收益率，也不会因为 Agent 多轮选号而提高。
      </p>
    </div>
  )
}
