// ============================================================
// 池外补号（pool slack）共用口径
//
// 算法候选池是「算法先选、Agent 多轮终选」的硬约束，但把 AI 的号码严格过滤回池内，
// 等于把 AI 的判断抹平成算法排名。本模块定义各彩种的池外补号额度：程序只在额度内
// 保留 AI 自己选的池外号，并强制标注「池外补号（仅 AI 判断，无算法依据）」，
// 其余一律回退池内，不允许静默混入。
//
// 事实口径：任何号码的中奖概率与它是否在候选池内无关，补号不提高中奖概率，
// 也不改变整注的理论期望，只是让 AI 的判断不被池宽完全决定。
// ============================================================

/** 各彩种每个区段的池外补号上限（0 表示不允许补号） */
export const POOL_SLACK = {
  kl8: 2,
  fc3d: { straight: 1, group: 1, group3: 1 },
  pl3: { straight: 1, group: 1, group3: 1 },
  qxc: { straight: 1 },
  dlt: { front: 1, back: 1 },
  ssq: { red: 1, blue: 1 },
}

/** 取某彩种某区段的补号额度 */
export function slackOf(game, zone) {
  const s = POOL_SLACK[game]
  if (s == null) return 0
  if (typeof s === 'number') return s
  return Math.max(0, Number(s[zone]) || 0)
}

// 号码归一：纯数字字符串转成数字，其余（如七星彩的 "7 2 4 7 6 3 14"）原样保留，
// 避免 Number() 把不可比较的字符串统一成 NaN 造成误判为「在池内」。
const norm = (v) =>
  typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v

/**
 * 按 AI 原始顺序保留号码：池内号一律保留，池外号最多保留 quota 个。
 * @param {Array} list AI 给出的号码（原始顺序）
 * @param {Array} poolNums 算法候选池
 * @param {number} quota 池外补号上限
 * @param {number} need 需要的个数
 * @returns {{picks:Array, outOfPool:Array, filled:number}}
 */
export function applySlack(list, poolNums, quota, need) {
  const pool = new Set((poolNums || []).map(norm))
  const cap = Math.max(0, Number(need) || 0)
  let slack = Math.max(0, Number(quota) || 0)
  const picks = []
  const outOfPool = []
  for (const raw of list || []) {
    if (picks.length >= cap) break
    if (raw == null || raw === '') continue
    const key = norm(raw)
    if (picks.some((x) => norm(x) === key)) continue
    if (pool.has(key)) {
      picks.push(raw)
      continue
    }
    if (slack > 0) {
      picks.push(raw)
      outOfPool.push(raw)
      slack--
    }
  }
  return { picks, outOfPool, filled: picks.length }
}

/** 从一组号码里挑出池外号（按额度截断），保持原顺序 */
export function outOfPoolOf(list, poolNums, quota) {
  const pool = new Set((poolNums || []).map(norm))
  const limit = Math.max(0, Number(quota) || 0)
  const out = []
  for (const raw of list || []) {
    if (out.length >= limit) break
    if (raw == null || raw === '') continue
    const key = norm(raw)
    if (pool.has(key)) continue
    if (!out.some((x) => norm(x) === key)) out.push(raw)
  }
  return out
}

/** 把池外补号拼成统一的诚实标注；没有补号时返回空串 */
export function slackNote(list) {
  const items = (list || [])
    .map((x) => {
      if (x && typeof x === 'object') {
        const v = x.value ?? x.n ?? ''
        const z = x.zone && x.zone !== 'picks' ? `${x.zone}:` : ''
        return `${z}${v}`
      }
      return String(x ?? '')
    })
    .filter(Boolean)
  if (!items.length) return ''
  return `池外补号 ${items.join('、')}（仅 AI 判断，无算法依据；不改变中奖概率）`
}
