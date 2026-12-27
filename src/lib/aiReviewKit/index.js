// ============================================================
// 六彩种 Agent 多轮结果校验 / 概率计算 / 开奖后复盘（前端与接口共用）
//
// 原则（与接入说明一致）：
//   · 模型负责解释，程序负责算数；所有中奖概率都由本文件的组合数学算出
//   · verify 通过只代表结构、池内约束与票面校验通过，不代表文本判断可信
//   · 校验失败不当作零命中；缺数据写「待核」而不是 0
//   · 复盘只使用开奖前锁定（locked）的记录，事后补做标为 replay，不进事前成绩
// ============================================================

export { verify, settle, summarize, kl8Rates } from './audit.js'
export { GAME_PROMPTS, REVIEW_PROMPT, AFTER_DRAW_PROMPT, PROMPT_VERSION, GAME_LABEL, THEORY_NOTE } from './prompts.js'

/** 宽松解析模型输出中的 JSON 对象（去代码围栏、截取首个 { 到末个 }） */
export function parseJsonLoose(text) {
  if (!text) return null
  let s = String(text).trim()
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    return JSON.parse(s.slice(a, b + 1))
  } catch {
    return null
  }
}

/** 把「2 位小数百分比」格式化，概率为 0 至 1 的小数，禁止重复乘 100 */
export function fmtRate(rate, digits = 4) {
  if (!rate || typeof rate.percent !== 'number') return '—'
  const p = rate.percent
  if (p >= 1) return `${p.toFixed(2)}%`
  if (p >= 0.01) return `${p.toFixed(4)}%`
  return `${p.toFixed(8)}%`
}

/** 千分位整数 */
export function fmtWays(n) {
  return typeof n === 'number' ? n.toLocaleString('zh-CN') : '—'
}

/**
 * 组装校验输入（必须包含 game / issue / pool，可选 play / stage / history_end）
 * pool 必须是当前阶段唯一有效的候选池；historyEnd 必须早于目标期。
 */
export function buildAuditInput({ game, issue, pool, play, stage = 'final', historyEnd }) {
  const input = { game, issue: String(issue), pool, stage }
  if (play != null) input.play = Number(play)
  if (historyEnd != null) input.history_end = String(historyEnd)
  return input
}

/** 独立复核用的请求内容：只交事实，不让复核模型重新生成号码 */
export function buildReviewPayload({ input, output, audit }) {
  return JSON.stringify(
    {
      game: input.game,
      issue: input.issue,
      play: input.play ?? null,
      pool: input.pool,
      previous: output,
      audit,
    },
    null,
    0,
  )
}

/** 复核结论的严格解析：只接受 verdict/errors/note */
export function parseReview(text) {
  const obj = parseJsonLoose(text)
  if (!obj || !['PASS', 'REJECT', 'NEED_DATA'].includes(obj.verdict)) {
    return { verdict: 'NEED_DATA', errors: [], note: '复核输出无法解析，按需要补充数据对待' }
  }
  const errors = Array.isArray(obj.errors)
    ? obj.errors
        .filter((e) => e && typeof e === 'object')
        .map((e) => ({ field: String(e.field || ''), reason: String(e.reason || '') }))
    : []
  const note = String(obj.note || '').slice(0, 80)
  return { verdict: obj.verdict, errors, note }
}

/**
 * 开奖后复盘：把已存 Agent 多轮结果转成 audit 记录并汇总
 * rows: [{ drawId, picks, ... }]，draws 为升序或降序均可（按期号索引）
 * 只有给出 locked=true 且开奖期匹配的记录才计入事前成绩
 */
export function buildAuditRecords({ game, play, version, rows, draws, lockBefore }) {
  const map = new Map((draws || []).map((d) => [String(d.id), d]))
  return (rows || []).map((r) => {
    const issue = String(r.drawId ?? r.issue ?? '')
    const draw = map.get(issue) || null
    const locked = !!(lockBefore && r.at && draw && new Date(r.at).getTime() < new Date(lockBefore).getTime())
    return {
      id: String(r.id ?? issue),
      version: String(version || PROMPT_FALLBACK),
      input: { game, issue, ...(play != null ? { play } : {}), pool: r.pool ?? null },
      output: r.output,
      draw: draw || null,
      locked,
    }
  })
}

const PROMPT_FALLBACK = 'legacy'
