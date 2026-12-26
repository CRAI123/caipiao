// ============================================================
// 快乐8 选号记录回填（reconcile）—— 从新选号流程中独立出来
//
// 核心要求：
//   · 即使 pick=0、本次没有生成新号码、本次新增 0 期，也要检查所有待核记录
//   · 已存在的记录要能补算，绝不重复创建票面
//   · 兼容旧字段为空：玩法N缺失时只算交集，「是否全中」标为不适用并排除玩法成绩
//   · 以「目标期号 + 批次标识 + 注号」为联合键；同键异内容必须报冲突
//   · 目标期未入库时结果留空，并区分「等待开奖」与「历史数据缺失」
//   · 命中个数取两个号码集合的交集大小，实际零命中写数字 0
//
// ⚠️ 仅凭命中个数不能推断盈利；倍数不放大号码命中数；复式展开的多注
//    也不能当成多次独立开奖。
// ============================================================

export const BET_KEY = 'kl8_bet_records_v1'

let memory = null
function storage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    /* 隐私模式 */
  }
  if (!memory) memory = new Map()
  return {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => memory.set(k, v),
    removeItem: (k) => memory.delete(k),
  }
}

const pad2 = (n) => String(n).padStart(2, '0')

/** 号码清洗：去重、排序、剔除越界 */
export function cleanNums(list) {
  const out = (Array.isArray(list) ? list : [])
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 80)
  return [...new Set(out)].sort((a, b) => a - b)
}

/** 联合键：目标期号 + 批次标识 + 注号 */
export function recordKey(rec) {
  return `${rec.code}|${rec.batch}|${rec.no}`
}

/**
 * 把一条原始记录规范化为内部结构
 * 旧档没有批次标识时，用原记录时间代替
 */
export function normalizeBet(raw, index = 0) {
  const code = String(raw?.code ?? raw?.drawId ?? '').trim()
  const time = String(raw?.time ?? raw?.createdAt ?? raw?.date ?? '').trim()
  const batch = String(raw?.batch ?? time ?? `批-${index + 1}`)
  const no = Number(raw?.no ?? index + 1)
  const nums = cleanNums(raw?.nums ?? raw?.numbers ?? raw?.ticket)
  const pool = cleanNums(raw?.pool ?? raw?.poolNums ?? [])
  let n = raw?.n ?? raw?.play ?? null
  n = n === null || n === undefined || n === '' ? null : Number(n)
  if (n !== null && (!Number.isInteger(n) || n < 1 || n > 10)) n = null
  return {
    code,
    time,
    batch,
    no: Number.isInteger(no) ? no : index + 1,
    n,
    kind: String(raw?.kind ?? raw?.mode ?? '').trim() || '-',
    pool,
    mult: raw?.mult === null || raw?.mult === undefined ? null : Number(raw.mult) || 1,
    nums,
  }
}

export function loadBets() {
  try {
    const raw = storage().getItem(BET_KEY)
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list.map((r, i) => normalizeBet(r, i)) : []
  } catch {
    return []
  }
}

export function saveBets(list) {
  const clean = (list || []).map((r, i) => normalizeBet(r, i))
  storage().setItem(BET_KEY, JSON.stringify(clean))
  return clean
}

/** 解析导入文本：每行一条，支持 CSV（time,code,no,n,kind,pool,mult,nums） */
export function parseBetText(text) {
  const errors = []
  const rows = []
  const lines = String(text || '').split('\n')
  lines.forEach((line, i) => {
    const s = line.trim()
    if (!s) return
    // JSON 数组整体导入
    if (s.startsWith('{') || s.startsWith('[')) return
    const parts = s.split(/[,;\t]+/).map((x) => x.trim())
    if (parts.length < 3) {
      errors.push(`第 ${i + 1} 行字段不足：${s.slice(0, 40)}`)
      return
    }
    rows.push(parts)
  })
  return { rows, errors }
}

/** 从 JSON（数组或 {records:[...]}）导入 */
export function importBetsJson(text) {
  const data = JSON.parse(text)
  const list = Array.isArray(data) ? data : data.records
  if (!Array.isArray(list)) throw new Error('文件格式不正确：应为数组或 { records: [...] }')
  return list.map((r, i) => normalizeBet(r, i))
}

/**
 * 核心回填
 * @param {Array} records 选号记录
 * @param {Array} drawsAsc 升序开奖数据
 * @returns {{rows:Array, conflicts:Array, invalid:Array, stats:object}}
 */
export function reconcile(records, drawsAsc) {
  const drawMap = new Map()
  ;(drawsAsc || []).forEach((d) => drawMap.set(String(d.id), d))
  const latestCode = (drawsAsc || []).length ? String(drawsAsc[drawsAsc.length - 1].id) : null

  const seen = new Map()
  const conflicts = []
  const invalid = []
  const unique = []

  ;(records || []).forEach((raw, i) => {
    const rec = normalizeBet(raw, i)
    if (!rec.code || String(rec.code).length !== 7) {
      invalid.push(`第 ${i + 1} 行目标期号非法：${rec.code || '(空)'}`)
      return
    }
    if (!rec.nums.length) {
      invalid.push(`第 ${i + 1} 行号码为空`)
      return
    }
    const key = recordKey(rec)
    const prev = seen.get(key)
    if (prev) {
      const same = prev.nums.join(',') === rec.nums.join(',') && (prev.n ?? null) === (rec.n ?? null)
      if (same) return // 完全重复：只保留一次，不重复创建票面
      conflicts.push(`同键异内容：${key}，已有 ${prev.nums.join(' ')}，新为 ${rec.nums.join(' ')}`)
      return
    }
    seen.set(key, rec)
    unique.push(rec)
  })

  const rows = unique.map((rec, idx) => {
    const draw = drawMap.get(String(rec.code)) || null
    const base = {
      row: idx + 1,
      key: recordKey(rec),
      code: String(rec.code),
      time: rec.time,
      batch: rec.batch,
      no: rec.no,
      n: rec.n,
      kind: rec.kind,
      pool: rec.pool,
      mult: rec.mult,
      nums: rec.nums,
    }
    if (!draw) {
      const waiting = latestCode ? Number(rec.code) > Number(latestCode) : true
      return {
        ...base,
        status: waiting ? '尚未入库' : '历史数据缺失',
        drawNums: null,
        hitNumbers: null,
        hitCount: null,
        allHit: null,
      }
    }
    const hitSet = new Set(draw.nums)
    const hitNumbers = rec.nums.filter((n) => hitSet.has(n))
    const allHit = rec.n === null ? null : hitNumbers.length === rec.n
    return {
      ...base,
      status: '已回填',
      drawNums: draw.nums,
      drawDate: draw.date,
      hitNumbers,
      hitCount: hitNumbers.length,
      allHit,
    }
  })

  return { rows, conflicts, invalid, stats: reconcileStats(rows) }
}

/**
 * 分组统计：按「开奖期 + 玩法 + 号码池」分组
 * 展示记录数、批次数、覆盖的不同号码数、池内命中、逐行命中总数、每注平均、理论 N/4
 */
export function reconcileStats(rows) {
  const groups = new Map()
  for (const r of rows) {
    const poolKey = r.pool.length ? r.pool.join(',') : `单式#${r.batch}`
    const key = `${r.code}|${r.n ?? '-'}|${poolKey}`
    if (!groups.has(key)) {
      groups.set(key, {
        code: r.code,
        n: r.n,
        pool: r.pool,
        records: 0,
        batches: new Set(),
        nums: new Set(),
        hitTotal: 0,
        hitRows: 0,
        pending: 0,
        allHit: 0,
      })
    }
    const g = groups.get(key)
    g.records++
    g.batches.add(r.batch)
    r.nums.forEach((x) => g.nums.add(x))
    if (r.hitCount === null) g.pending++
    else {
      g.hitTotal += r.hitCount
      g.hitRows++
      if (r.allHit) g.allHit++
    }
  }
  const list = [...groups.values()].map((g) => ({
    code: g.code,
    n: g.n,
    pool: g.pool,
    records: g.records,
    batches: g.batches.size,
    distinct: g.nums.size,
    hitTotal: g.hitTotal,
    hitRows: g.hitRows,
    pending: g.pending,
    allHit: g.allHit,
    avgHit: g.hitRows ? g.hitTotal / g.hitRows : null,
    expectedAvg: g.n ? g.n / 4 : null, // 理论每注命中 N/4
  }))
  const filled = rows.filter((r) => r.hitCount !== null)
  const byCode = new Set(rows.map((r) => r.code))
  return {
    rows: list,
    total: rows.length,
    withPlay: rows.filter((r) => r.n !== null).length,
    withoutPlay: rows.filter((r) => r.n === null).length,
    filled: filled.length,
    pending: rows.length - filled.length,
    hitTotal: filled.reduce((s, r) => s + r.hitCount, 0),
    allHit: filled.filter((r) => r.allHit).length,
    drawsCovered: byCode.size,
    batches: new Set(rows.map((r) => r.batch)).size,
    conflicts: 0,
  }
}

/** 回填结果 CSV（导出格式与界面共用同一套计算结果） */
export function reconRowsCsv(rows) {
  const head = '行号,目标期号,记录时间,批次,注号,玩法N,投注方式,号码池,倍数,号码,命中号码,命中个数,是否全中,状态'
  const body = rows.map((r) =>
    [
      r.row,
      r.code,
      r.time,
      r.batch,
      r.no,
      r.n ?? '',
      r.kind,
      r.pool.map(pad2).join(' '),
      r.mult ?? '',
      r.nums.map(pad2).join(' '),
      r.hitNumbers ? r.hitNumbers.map(pad2).join(' ') : '',
      r.hitCount === null ? '' : r.hitCount,
      r.allHit === null ? '不适用' : r.allHit ? '是' : '否',
      r.status,
    ].join(','),
  )
  return [head, ...body].join('\n')
}
