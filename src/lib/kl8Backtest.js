// ============================================================
// 快乐8 八规则严格前推回测（walk-forward）
//
// 规则版本：kl8-wf-20261226-v1（固定，不随结果调整）
// 口径：
//   · 每期只用【目标期之前】的数据，先保留 50 期做历史，之后逐期向前滚动
//   · 每条规则每期选 20 个互不重复的号码，记录目标期号、用到的最后历史期号、
//     分母、命中数与规则版本，杜绝未来数据泄漏
//   · 同分可复现：用 Python random.Random(int(期号)+20261226) 打乱 1..80，
//     前七条规则都在该序列上稳定排序取前 20；第 8 条用同一实例 sample 20 个
//   · 规则⑦ 另算同分敏感性：第 20 位并列时按剩余名额占比加权，给出全部
//     等可能取法的平均成绩，不只报一次打破平局的最高值
//
// ⚠️ 号码命中率 ≠ 整注中奖率，更不是收益率。基准 25% 只是「随机选 20 个
//    号码命中目标期 20 个号码」的期望比例。
// ============================================================

import { tieOrderFor } from './pyRandom.js'

export const BACKTEST_RULE_VERSION = 'kl8-wf-20261226-v1'
export const WARMUP = 50 // 先保留 50 期作为历史
export const BASELINE = 0.25
export const REPEAT_MEAN = 5
export const REPEAT_SD = Math.sqrt(20 * 0.25 * 0.75 * (60 / 79)) // 超几何理论标准差 ≈1.6876
export const FROZEN_START = '2026345' // 历史复核分界期
export const FROZEN_COUNT = 100 // 自此固定跟踪前 100 个有效开奖期

export const RULE_DEFS = [
  { id: 'hot30', name: '近30期高频', desc: '近 30 期出现次数从多到少' },
  { id: 'hot50', name: '近50期高频', desc: '近 50 期出现次数从多到少' },
  { id: 'cold30', name: '近30期低频', desc: '近 30 期出现次数从少到多' },
  { id: 'prev20', name: '上期重号', desc: '直接沿用上一期的 20 个号码' },
  { id: 'neighbor', name: '上期邻号', desc: '与上期任一号码相差 1 的优先' },
  { id: 'missMax', name: '遗漏最长', desc: '从上期倒查，遗漏期数最长优先（最多查 50 期）' },
  { id: 'missNear3', name: '遗漏接近3期', desc: '遗漏与 3 的差距从小到大' },
  { id: 'random', name: '随机对照', desc: '同一随机数实例 sample 20 个' },
]

/** 遗漏：从上期倒查，上期开出记 0，最多查 50 期（查不到按 50 计） */
export function missMap(historyAsc, cap = 50) {
  const miss = {}
  for (let x = 1; x <= 80; x++) miss[x] = cap
  const start = historyAsc.length - 1
  const found = new Set()
  for (let back = 0; back <= cap && start - back >= 0; back++) {
    for (const x of historyAsc[start - back].nums) {
      if (!found.has(x)) {
        found.add(x)
        miss[x] = back
      }
    }
  }
  return miss
}

function countIn(historyAsc, size) {
  const counts = {}
  for (let x = 1; x <= 80; x++) counts[x] = 0
  const from = Math.max(0, historyAsc.length - size)
  for (let i = from; i < historyAsc.length; i++) for (const x of historyAsc[i].nums) counts[x]++
  return counts
}

function pickTop20(order, scoreOf) {
  const arr = order.map((n, idx) => ({ n, idx, s: scoreOf(n) }))
  arr.sort((a, b) => (a.s === b.s ? a.idx - b.idx : a.s - b.s))
  return arr.slice(0, 20).map((x) => x.n)
}

/**
 * 单期按规则选号
 * @returns {{picks:number[], expectedHits:number|null}} expectedHits 仅规则⑦ 有值（同分平均）
 */
export function pickByRule(ruleId, historyAsc, order, control) {
  const prev = historyAsc[historyAsc.length - 1]
  switch (ruleId) {
    case 'hot30': {
      const c = countIn(historyAsc, 30)
      return { picks: pickTop20(order, (n) => -c[n]), expectedHits: null }
    }
    case 'hot50': {
      const c = countIn(historyAsc, 50)
      return { picks: pickTop20(order, (n) => -c[n]), expectedHits: null }
    }
    case 'cold30': {
      const c = countIn(historyAsc, 30)
      return { picks: pickTop20(order, (n) => c[n]), expectedHits: null }
    }
    case 'prev20':
      return { picks: [...prev.nums], expectedHits: null }
    case 'neighbor': {
      const prevSet = prev.nums
      return {
        picks: pickTop20(order, (n) => {
          let best = 99
          for (const y of prevSet) best = Math.min(best, Math.abs(Math.abs(n - y) - 1))
          return best
        }),
        expectedHits: null,
      }
    }
    case 'missMax': {
      const m = missMap(historyAsc)
      return { picks: pickTop20(order, (n) => -m[n]), expectedHits: null }
    }
    case 'missNear3': {
      const m = missMap(historyAsc)
      const score = (n) => Math.abs(m[n] - 3)
      const arr = order.map((n, idx) => ({ n, idx, s: score(n) }))
      arr.sort((a, b) => (a.s === b.s ? a.idx - b.idx : a.s - b.s))
      const picks = arr.slice(0, 20).map((x) => x.n)
      // 同分敏感性：第 20 位若并列，按剩余名额占比加权
      const boundary = arr[19].s
      const definite = arr.filter((x) => x.s < boundary)
      const tied = arr.filter((x) => x.s === boundary)
      const need = 20 - definite.length
      return {
        picks,
        expectedHits: { boundary, definite: definite.map((x) => x.n), tied: tied.map((x) => x.n), need },
      }
    }
    case 'random':
      return { picks: [...control], expectedHits: null }
    default:
      throw new Error(`未知规则：${ruleId}`)
  }
}

/**
 * 严格前推回测
 * @param {Array} drawsAsc 升序全量开奖（含预热期）
 * @param {{startCode?:string, endCode?:string, warmup?:number}} opts
 */
export function runWalkForward(drawsAsc, opts = {}) {
  const warmup = opts.warmup ?? WARMUP
  const startCode = opts.startCode || null
  const endCode = opts.endCode || null
  const rows = []
  for (let i = warmup; i < drawsAsc.length; i++) {
    const target = drawsAsc[i]
    const code = String(target.id)
    if (startCode && Number(code) < Number(startCode)) continue
    if (endCode && Number(code) > Number(endCode)) continue
    rows.push(evalPeriod(drawsAsc.slice(0, i), target))
  }
  return { rows, ruleVersion: BACKTEST_RULE_VERSION, warmup, rules: RULE_DEFS }
}

/** 汇总：命中率、与 25% 的百分点差、有效期数、排名、95% 区间、p、BH q、Bonferroni */
export function summarize(rows) {
  const n = rows.length
  if (!n) return []
  const out = RULE_DEFS.map((rule, ri) => {
    const arr = rows.map((r) => r.hits[ri])
    const total = arr.reduce((s, v) => s + v, 0)
    const rate = total / (20 * n)
    const m = total / n
    const se = REPEAT_SD / Math.sqrt(n) // 理论天花板下的单期标准差
    const z = (m - REPEAT_MEAN) / se
    const sd = sampleSd(arr)
    const half = sd === null ? null : (1.96 * sd) / 20 / Math.sqrt(n) // 观测到的每期命中比例区间
    return {
      id: rule.id,
      name: rule.name,
      n,
      hits: total,
      rate,
      delta: rate - BASELINE,
      half,
      p: twoSided(z),
      se: se / 20,
    }
  })
  const qs = benjaminiHochberg(out.map((r) => r.p))
  out.forEach((r, i) => {
    r.q = qs[i]
    r.bonf = Math.min(1, r.p * out.length)
  })
  const ranked = [...out].sort((a, b) => b.rate - a.rate)
  ranked.forEach((r, i) => {
    r.rank = out.findIndex((o) => o.id === r.id) >= 0 ? ranked.findIndex((o) => o.id === r.id) + 1 : null
  })
  // 标准竞赛排名（同分同名次）
  let lastRate = null
  let lastRank = 0
  ranked.forEach((r, i) => {
    if (lastRate !== null && Math.abs(r.rate - lastRate) < 1e-12) r.rank = lastRank
    else {
      r.rank = i + 1
      lastRank = r.rank
      lastRate = r.rate
    }
  })
  return out
}

/** 规则⑦ 同分敏感性：全部等可能取法的平均命中率 */
export function missNear3TieMean(rows) {
  const vals = rows.map((r) => r.missNear3Expected).filter((v) => v !== null && v !== undefined)
  if (!vals.length) return null
  return vals.reduce((s, v) => s + v, 0) / vals.length / 20
}

function sampleSd(arr) {
  if (arr.length < 2) return null
  const m = arr.reduce((s, v) => s + v, 0) / arr.length
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1))
}

function twoSided(z) {
  const x = Math.abs(z)
  const t = 1 / (1 + 0.3275911 * (x / Math.SQRT2))
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2)
  return Math.max(0, Math.min(1, 1 - erf))
}

function benjaminiHochberg(pvals) {
  const items = pvals.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p)
  const m = items.length
  const q = new Array(m)
  let prev = 1
  for (let k = m - 1; k >= 0; k--) {
    const val = Math.min(prev, (items[k].p * m) / (k + 1))
    q[items[k].i] = Math.min(1, val)
    prev = q[items[k].i]
  }
  return q
}

/** 按年份/期号区间切片（升序） */
export function sliceByCode(drawsAsc, fromCode, toCode) {
  const from = Number(fromCode)
  const to = Number(toCode)
  return drawsAsc.filter((d) => Number(d.id) >= from && Number(d.id) <= to)
}

/** 单期评估：history 严格早于目标期 */
export function evalPeriod(history, target) {
  const code = String(target.id)
  const { order, control } = tieOrderFor(code)
  const targetSet = new Set(target.nums)
  const hits = []
  let missNear3Expected = null
  for (const rule of RULE_DEFS) {
    const { picks, expectedHits } = pickByRule(rule.id, history, order, control)
    const hit = picks.reduce((s, n) => (targetSet.has(n) ? s + 1 : s), 0)
    hits.push(hit)
    if (expectedHits) {
      const defHit = expectedHits.definite.reduce((s, n) => (targetSet.has(n) ? s + 1 : s), 0)
      const tiedHit = expectedHits.tied.reduce((s, n) => (targetSet.has(n) ? s + 1 : s), 0)
      missNear3Expected = defHit + (expectedHits.need * tiedHit) / Math.max(1, expectedHits.tied.length)
    }
  }
  return {
    code,
    historyEnd: String(history[history.length - 1].id),
    denominator: 20,
    hits,
    ruleVersion: BACKTEST_RULE_VERSION,
    missNear3Expected,
  }
}

/**
 * 冻结跟踪：以 2026345 为分界，固定跟踪此后前 100 个有效开奖期
 * 未满 100 期只显示阶段结果；满 100 期后本批成绩冻结，不再随数据增长变化。
 */
export function frozenTrack(drawsAsc) {
  const after = drawsAsc.filter((d) => Number(d.id) > Number(FROZEN_START))
  const batch = after.slice(0, FROZEN_COUNT)
  if (!batch.length) {
    return { total: FROZEN_COUNT, done: 0, frozen: false, start: FROZEN_START, last: null, rows: [], summary: [], pending: true }
  }
  const rows = batch.map((d) => {
    const history = drawsAsc.filter((x) => Number(x.id) < Number(d.id))
    return evalPeriod(history, d)
  })
  return {
    total: FROZEN_COUNT,
    done: rows.length,
    frozen: rows.length >= FROZEN_COUNT,
    start: FROZEN_START,
    last: String(batch[batch.length - 1].id),
    rows,
    summary: summarize(rows),
    pending: false,
  }
}
