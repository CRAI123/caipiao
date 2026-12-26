// ============================================================
// 快乐8 统一统计口径引擎（口径与《升级任务书》逐条对齐）
//
// 约定：输入 draws 一律为【升序】（旧 → 新），元素 { id, date, nums:[20] }。
// 每个窗口各自独立重算，绝不借用窗口外的上一期：
//   · 逐期指标（和值/奇号/连号/和尾/012 路…）分母 = 窗口期数 n
//   · 相邻期指标（重号/斜连/单双切换…）分母 = 窗口内相邻对数 n-1
//   · n < 2 时相邻期指标返回 null，界面显示「暂无数据」，不按 0 参与均值
//
// ⚠️ 全部为历史描述性统计，不构成任何预测，也不改变任何一期的中奖概率。
// ============================================================

export const BALL_MAX = 80
export const PER_DRAW = 20
export const SUM_MEAN = 810 // 80 选 20 的理论和值均值
export const SUM_SD = 90 // 理论标准差（用于检验，样本标准差另行计算）
export const REPEAT_MEAN = 5 // 相邻两期重号理论均值 20*20/80
export const RULE_VERSION = 'kl8-stats-20261226-v1'

/** 和值九组边界：下限包含、上限不含；两侧再各加一组（<650 与 ≥1000） */
export const SUM_BIN_EDGES = [650, 700, 750, 800, 850, 900, 950, 1000]
export const SUM_BIN_LABELS = [
  '<650',
  '650–699',
  '700–749',
  '750–799',
  '800–849',
  '850–899',
  '900–949',
  '950–999',
  '≥1000',
]
export const WINDOW_SIZES = [30, 60, 100, 300]

// ---------- 基础统计工具 ----------

export function mean(arr) {
  if (!arr || !arr.length) return null
  return arr.reduce((s, v) => s + v, 0) / arr.length
}

/** 样本标准差（分母 n-1），n<2 返回 null */
export function sampleSd(arr) {
  if (!arr || arr.length < 2) return null
  const m = mean(arr)
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1))
}

const round = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v) ? null : +v.toFixed(d))

// ---------- 逐期形态 ----------

/** 连号：按长度至少 2、两端都无法延伸的连续段分别计组；无连号时最长连号为 0 */
export function consecutiveBlocks(nums) {
  const s = [...nums].sort((a, b) => a - b)
  const blocks = []
  let run = [s[0]]
  for (let i = 1; i < s.length; i++) {
    if (s[i] === s[i - 1] + 1) run.push(s[i])
    else {
      if (run.length >= 2) blocks.push(run)
      run = [s[i]]
    }
  }
  if (run.length >= 2) blocks.push(run)
  return blocks
}

export function drawShape(draw) {
  const nums = draw.nums
  const sum = nums.reduce((s, v) => s + v, 0)
  const blocks = consecutiveBlocks(nums)
  return {
    sum,
    tail: sum % 10,
    route: sum % 3,
    odd: nums.filter((n) => n % 2 === 1).length,
    blocks: blocks.length,
    longest: blocks.reduce((m, b) => Math.max(m, b.length), 0),
  }
}

// ---------- 相邻期指标 ----------

/** 单对相邻期：重号 / 普通斜连 / 奇数斜连 / 偶数斜连（每个本期号码每项最多计一次） */
export function pairMetrics(curNums, prevNums) {
  const prev = new Set(prevNums)
  let repeat = 0
  let adjacent = 0
  let oddStep2 = 0
  let evenStep2 = 0
  for (const x of new Set(curNums)) {
    if (prev.has(x)) repeat++
    let d1 = false
    let d2 = false
    for (const y of prev) {
      const d = Math.abs(x - y)
      if (d === 1) d1 = true
      else if (d === 2) d2 = true
      if (d1 && d2) break
    }
    if (d1) adjacent++
    if (d2) {
      if (x % 2 === 1) oddStep2++
      else evenStep2++
    }
  }
  return { repeat, adjacent, oddStep2, evenStep2 }
}

// ---------- 理论分布（80 选 20 不放回） ----------

/** 和值九组的理论概率：动态规划精确计算（浮点，相对误差 < 1e-12） */
let binProbCache = null
export function binProbabilities() {
  if (binProbCache) return binProbCache
  const maxSum = 81 * 20 - (20 * 21) / 2 // 最大和值 1390
  // dp[k][s] = 从 1..80 中选 k 个、和为 s 的组合数（用双精度计数，最终只取比值）
  let dp = Array.from({ length: 21 }, () => new Float64Array(maxSum + 1))
  dp[0][0] = 1
  for (let v = 1; v <= BALL_MAX; v++) {
    for (let k = 20; k >= 1; k--) {
      const cur = dp[k]
      const prev = dp[k - 1]
      for (let s = maxSum; s >= v; s--) {
        if (prev[s - v]) cur[s] += prev[s - v]
      }
    }
  }
  const total = dp[20].reduce((s, v) => s + v, 0)
  const groups = []
  let lo = 0
  const push = (a, b) => {
    let c = 0
    for (let s = a; s < Math.min(b, maxSum + 1); s++) c += dp[20][s]
    groups.push(c / total)
  }
  push(0, SUM_BIN_EDGES[0])
  for (let i = 0; i < SUM_BIN_EDGES.length - 1; i++) push(SUM_BIN_EDGES[i], SUM_BIN_EDGES[i + 1])
  push(SUM_BIN_EDGES[SUM_BIN_EDGES.length - 1], maxSum + 1)
  binProbCache = groups
  return groups
}

/** 和值落在哪个九组（0..8） */
export function sumBinIndex(sum) {
  for (let i = 0; i < SUM_BIN_EDGES.length; i++) if (sum < SUM_BIN_EDGES[i]) return i
  return SUM_BIN_EDGES.length
}

// ---------- 分布函数（检验用） ----------

export function normalTwoSided(z) {
  const x = Math.abs(z)
  // Abramowitz-Stegun 7.1.26 误差函数近似（|ε| < 1.5e-7），用于 p 值展示足够
  const t = 1 / (1 + 0.3275911 * (x / Math.SQRT2))
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2)
  return 1 - erf
}

/** 正则化不完全伽马 Q(a,x) 的连分式 / 级数实现 */
function gammaQ(a, x) {
  const EPS = 1e-15
  const FPMIN = 1e-300
  if (x <= 0) return 1
  if (x < a + 1) {
    // 级数展开求 P(a,x)
    let ap = a
    let sum = 1 / a
    let del = sum
    for (let n = 1; n < 1000; n++) {
      ap += 1
      del *= x / ap
      sum += del
      if (Math.abs(del) < Math.abs(sum) * EPS) break
    }
    const p = sum * Math.exp(-x + a * Math.log(x) - logGamma(a))
    return 1 - p
  }
  let b = x + 1 - a
  let c = 1 / FPMIN
  let d = 1 / b
  let h = d
  for (let i = 1; i < 1000; i++) {
    const an = -i * (i - a)
    b += 2
    d = an * d + b
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = b + an / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < EPS) break
  }
  return h * Math.exp(-x + a * Math.log(x) - logGamma(a))
}

function logGamma(z) {
  const g = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ]
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z)
  z -= 1
  let x = 0.99999999999980993
  for (let i = 0; i < g.length; i++) x += g[i] / (z + i + 1)
  const t = z + g.length - 0.5
  return 0.9189385332046728 + (z + 0.5) * Math.log(t) - t + Math.log(x)
}

/** 卡方分布上尾概率 */
export function chiSquareSF(x, df) {
  if (!(x > 0) || !(df > 0)) return 1
  return gammaQ(df / 2, x / 2)
}

/** Benjamini–Hochberg 校正：返回与输入同序的 q 值 */
export function benjaminiHochberg(pvals) {
  const items = pvals.map((p, i) => ({ p, i }))
  items.sort((a, b) => a.p - b.p)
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

// ---------- 窗口统计 ----------

/**
 * 单窗口统计
 * @param {Array} drawsAsc 升序全量数据
 * @param {number|null} n 窗口期数；null = 全部历史
 */
export function windowStats(drawsAsc, n = null) {
  const total = drawsAsc.length
  const size = n === null ? total : Math.min(n, total)
  const w = size > 0 ? drawsAsc.slice(total - size) : []
  const shapes = w.map(drawShape)
  const sums = shapes.map((s) => s.sum)
  const odds = shapes.map((s) => s.odd)
  const blockCounts = shapes.map((s) => s.blocks)
  const longests = shapes.map((s) => s.longest)
  const tails = new Array(10).fill(0)
  const routes = new Array(3).fill(0)
  shapes.forEach((s) => {
    tails[s.tail]++
    routes[s.route]++
  })
  const bins = new Array(SUM_BIN_EDGES.length + 1).fill(0)
  sums.forEach((s) => bins[sumBinIndex(s)]++)

  // 相邻期：只在窗口内部配对，首期没有「上一期」
  const pairs = Math.max(0, size - 1)
  let repeatSum = 0
  let adjacentSum = 0
  let oddStep2Sum = 0
  let evenStep2Sum = 0
  let flip = 0
  let sameRoute = 0
  let routeTransitions = 0
  let sameTransitions = 0
  for (let i = 1; i < size; i++) {
    const p = pairMetrics(w[i].nums, w[i - 1].nums)
    repeatSum += p.repeat
    adjacentSum += p.adjacent
    oddStep2Sum += p.oddStep2
    evenStep2Sum += p.evenStep2
    if (shapes[i].sum % 2 !== shapes[i - 1].sum % 2) flip++
    const same = shapes[i].route === shapes[i - 1].route
    if (same) sameRoute++
    if (!same) routeTransitions++
    if (i >= 2 && same !== (shapes[i - 1].route === shapes[i - 2].route)) sameTransitions++
  }
  const routeRuns = size > 0 ? 1 + routeTransitions : 0
  const sameRuns = pairs > 0 ? 1 + sameTransitions : 0

  const freq = new Array(BALL_MAX).fill(0)
  w.forEach((d) => d.nums.forEach((x) => freq[x - 1]++))
  const theoreticalFreq = (size * PER_DRAW) / BALL_MAX

  return {
    n: size,
    requested: n === null ? total : n,
    label:
      n === null
        ? '全部历史'
        : total < n
          ? `近 ${n} 期（实际可用 ${total} 期）`
          : `近 ${n} 期`,
    first: w.length ? String(w[0].id) : null,
    last: w.length ? String(w[w.length - 1].id) : null,
    firstDate: w.length ? w[0].date : null,
    lastDate: w.length ? w[w.length - 1].date : null,
    pairs,
    // 和值
    sumAvg: round(mean(sums), 2),
    sumSd: round(sampleSd(sums), 2),
    sumGt: sums.filter((s) => s > SUM_MEAN).length,
    sumEq: sums.filter((s) => s === SUM_MEAN).length,
    sumLt: sums.filter((s) => s < SUM_MEAN).length,
    sumOdd: sums.filter((s) => s % 2 === 1).length,
    flip,
    flipRate: pairs ? round(flip / pairs, 4) : null,
    // 奇号 / 连号
    oddAvg: round(mean(odds), 2),
    blocksAvg: round(mean(blockCounts), 2),
    longestAvg: round(mean(longests), 2),
    hasBlock: blockCounts.filter((c) => c > 0).length,
    // 重号 / 斜连
    repeatSum,
    repeatAvg: pairs ? round(repeatSum / pairs, 2) : null,
    adjacentSum,
    adjacentAvg: pairs ? round(adjacentSum / pairs, 2) : null,
    oddStep2Sum,
    oddStep2Avg: pairs ? round(oddStep2Sum / pairs, 2) : null,
    evenStep2Sum,
    evenStep2Avg: pairs ? round(evenStep2Sum / pairs, 2) : null,
    // 和值九组 / 和尾 / 012 路
    bins,
    tails,
    routes,
    routeRuns,
    sameRuns,
    sameRouteCount: sameRoute,
    sameRouteRate: pairs ? round(sameRoute / pairs, 4) : null,
    // 频次
    freq,
    theoreticalFreq,
    // 原始序列（图表与导出共用同一套计算结果）
    shapes,
    draws: w,
  }
}

/** 多窗口对照：30 / 60 / 100 / 300 / 全部 */
export function windowTable(drawsAsc, sizes = WINDOW_SIZES) {
  return {
    windows: sizes.map((n) => windowStats(drawsAsc, n)),
    all: windowStats(drawsAsc, null),
  }
}

// ---------- 八项整体检验 ----------

/**
 * 八项整体检验（2026 年口径 = 传入窗口内的全部期）
 * 检验顺序固定：和值均值、和值九区间、十种和尾、012 路频次、
 * 和值单双切换、重号均值、奇号均值、80 号频次分布。
 * 每项给原始 p；随后对 8 项做 BH 校正 q 与 Bonferroni（×8）。
 */
export function overallTests(drawsAsc) {
  const st = windowStats(drawsAsc, null)
  const n = st.n
  const size = n
  const sums = st.shapes.map((s) => s.sum)
  const tests = []
  const push = (name, p, extra = {}) => tests.push({ name, p, n: extra.n ?? size, note: extra.note || '', df: extra.df ?? null })

  if (size >= 2) {
    const sd = sampleSd(sums)
    const z = ((mean(sums) - SUM_MEAN) / (SUM_SD / Math.sqrt(size)))
    push('和值均值', normalTwoSided(z), { note: `z=${z.toFixed(3)}，样本标准差 ${sd.toFixed(2)}` })
  } else push('和值均值', 1, { n: 0, note: '样本不足' })

  // 卡方：和值九组
  const probs = binProbabilities()
  push('和值九区间', chi2P(st.bins, probs.map((p) => p * size)), {
    df: st.bins.length - 1,
    note: '期望期数按 80 选 20 不放回精确计算',
  })
  // 卡方：十种和尾（理论等概率 0.1）
  push('十种和尾', chi2P(st.tails, new Array(10).fill(size / 10)), { df: 9 })
  // 卡方：012 路（理论各 1/3）
  push('和值除以 3 的余数', chi2P(st.routes, new Array(3).fill(size / 3)), { df: 2 })
  // 和值单双切换：二项正态近似（连续性校正），分母为有效相邻对数
  if (st.pairs > 0) {
    const p0 = 0.5
    const N = st.pairs
    const z = (Math.abs(st.flip - N * p0) - 0.5) / Math.sqrt(N * p0 * (1 - p0))
    push('和值单双切换', normalTwoSided(z), { n: N, note: `切换 ${st.flip}/${N} 次，分母为有效相邻对数` })
  } else push('和值单双切换', 1, { n: 0, note: '相邻对数不足' })
  // 重号均值：理论均值 5，理论标准差按超几何分布
  if (st.pairs > 0) {
    const sdRep = Math.sqrt(PER_DRAW * 0.25 * 0.75 * ((BALL_MAX - PER_DRAW) / (BALL_MAX - 1)))
    const z = (st.repeatSum / st.pairs - REPEAT_MEAN) / (sdRep / Math.sqrt(st.pairs))
    push('相邻期重号均值', normalTwoSided(z), { n: st.pairs, note: `均值 ${(st.repeatSum / st.pairs).toFixed(3)}，理论 5` })
  } else push('相邻期重号均值', 1, { n: 0, note: '相邻对数不足' })
  // 奇号均值：理论 10，理论标准差按超几何分布
  if (size >= 2) {
    const sdOdd = Math.sqrt(PER_DRAW * 0.25 * ((BALL_MAX - PER_DRAW) / (BALL_MAX - 1)))
    const z = (mean(st.shapes.map((s) => s.odd)) - 10) / (sdOdd / Math.sqrt(size))
    push('每期奇号均值', normalTwoSided(z), { note: `均值 ${(mean(st.shapes.map((s) => s.odd))).toFixed(3)}，理论 10` })
  } else push('每期奇号均值', 1, { n: 0, note: '样本不足' })
  // 80 号频次：卡方 df=79
  push('80 号频次分布', chi2P(st.freq, new Array(BALL_MAX).fill(st.theoreticalFreq)), {
    df: BALL_MAX - 1,
    note: `每号理论 ${st.theoreticalFreq.toFixed(2)} 次`,
  })

  const qs = benjaminiHochberg(tests.map((t) => t.p))
  return tests.map((t, i) => ({
    ...t,
    q: qs[i],
    bonf: Math.min(1, t.p * tests.length),
  }))
}

function chi2P(observed, expected) {
  let chi = 0
  let ok = true
  for (let i = 0; i < observed.length; i++) {
    const e = expected[i]
    if (!(e > 0)) {
      ok = false
      continue
    }
    chi += ((observed[i] - e) ** 2) / e
  }
  if (!ok) return 1 // 期望频次为 0 时按「不适用」处理，返回 1 而不是硬算
  return chiSquareSF(chi, observed.length - 1)
}

/** 信号判定：p < 0.05 且 BH q < 0.05 才算与随机有差异 */
export function testVerdict(t) {
  if (t.p < 0.05 && t.q < 0.05) return { level: 'warn', text: '校正后仍低于 0.05' }
  if (t.p < 0.05) return { level: 'notice', text: '原始 p<0.05，但校正后不显著（多重比较）' }
  return { level: 'ok', text: '与随机分布无显著差异' }
}
