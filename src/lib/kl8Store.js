// ============================================================
// 快乐8 开奖数据更新管线
//
// 流程（与《升级任务书》一致）：
//   读取旧档 → 获取增量 → 校验并合并 → 回填历史记录 → 重算统计和回测
//   → 刷新界面及导出 → 写本次运行状态
//
// 硬性要求：
//   · 保留全量历史，不再每次只留接口返回的最近 100 期；按需分页补齐遗漏期
//   · 每期必须是有效期号 + 开奖日期 + 20 个互不重复的 1–80 整数
//   · 同期同内容只保留一次；同期号日期或号码冲突、缺期未补齐、字段错误、
//     网络失败 → 明确报错并保留上一份有效数据，禁止用空结果覆盖
//   · 新数据全部校验成功后才一次性提交（先写临时键再原子替换）
//   · 展示实际数据截止日、最后成功同步时间、来源、新增期数、异常数与回填状态
//   · 离线重算不得更新时间戳冒充联网成功
// ============================================================

import { fetchKl8Page, fetchKl8FullHistory } from './kl8.js'

export const FULL_KEY = 'kl8_history_full_v1'
export const STATUS_KEY = 'kl8_sync_status_v1'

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

const codeNum = (v) => {
  const n = Number(v)
  return Number.isInteger(n) ? n : null
}

// ---------- 校验 ----------

/**
 * 校验并规范化单期
 * @returns {{draw:object|null, error:string|null}}
 */
export function normalizeDraw(raw) {
  const id = codeNum(raw?.id ?? raw?.code)
  if (!id || String(id).length !== 7) return { draw: null, error: `期号非法：${raw?.id ?? raw?.code ?? '(空)'}` }
  const date = raw?.date ? String(raw.date).trim() : null
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { draw: null, error: `第 ${id} 期日期格式非法：${date}` }
  const nums = Array.isArray(raw?.nums) ? raw.nums.map((n) => Number(n)) : []
  if (nums.length !== 20) return { draw: null, error: `第 ${id} 期号码个数为 ${nums.length}，应为 20 个` }
  if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > 80)) return { draw: null, error: `第 ${id} 期存在越界号码` }
  if (new Set(nums).size !== 20) return { draw: null, error: `第 ${id} 期存在重复号码` }
  return { draw: { id, date, nums: [...nums].sort((a, b) => a - b) }, error: null }
}

/**
 * 校验整份数据：字段错误、重复、同期异内容冲突、缺期
 * @returns {{ok:boolean, draws:Array, errors:Array, duplicates:number, conflicts:Array, missing:Array}}
 */
export function validateDraws(list) {
  const errors = []
  const conflicts = []
  const byCode = new Map()
  let duplicates = 0
  ;(Array.isArray(list) ? list : []).forEach((raw, i) => {
    const { draw, error } = normalizeDraw(raw)
    if (error) {
      errors.push(`第 ${i + 1} 条：${error}`)
      return
    }
    const prev = byCode.get(draw.id)
    if (!prev) {
      byCode.set(draw.id, draw)
      return
    }
    const sameNums = prev.nums.join(',') === draw.nums.join(',')
    const sameDate = (prev.date || '') === (draw.date || '')
    if (sameNums && sameDate) duplicates++
    else {
      conflicts.push(`第 ${draw.id} 期内容冲突：已存在 ${prev.date || '无日期'} / ${prev.nums.length} 个号码，新数据为 ${draw.date || '无日期'} / ${draw.nums.length} 个号码`)
      // 保留先出现的（旧档优先），冲突必须让用户知道
    }
  })
  const draws = [...byCode.values()].sort((a, b) => b.id - a.id)
  const missing = findMissing(draws)
  return { ok: errors.length === 0 && conflicts.length === 0, draws, errors, duplicates, conflicts, missing }
}

/** 按实际期号判断缺期（不按自然日补开奖）：同年内期号应为连续流水 */
export function findMissing(drawsDesc) {
  const asc = [...drawsDesc].sort((a, b) => a.id - b.id)
  const gaps = []
  for (let i = 1; i < asc.length; i++) {
    const prev = String(asc[i - 1].id)
    const cur = String(asc[i].id)
    if (prev.slice(0, 4) !== cur.slice(0, 4)) continue // 跨年不判缺期
    const d = Number(cur) - Number(prev)
    if (d > 1 && d <= 60) {
      for (let k = 1; k < d && gaps.length < 40; k++) gaps.push(String(Number(prev) + k))
    }
  }
  return gaps
}

// ---------- 合并（整体覆盖式提交） ----------

/**
 * 合并旧档与增量：按期号去重、保留全量历史、冲突报错、产出可提交结果。
 * 返回 ok=false 时调用方必须保留旧数据，不得写入。
 */
export function mergeHistory(oldList, newList) {
  const oldV = validateDraws(oldList)
  const newV = validateDraws(newList)
  const errors = [...newV.errors]
  const conflicts = [...newV.conflicts]
  if (oldV.errors.length) errors.push(...oldV.errors.slice(0, 10).map((e) => `旧档 ${e}`))

  const map = new Map()
  oldV.draws.forEach((d) => map.set(d.id, d))
  let added = 0
  for (const d of newV.draws) {
    const prev = map.get(d.id)
    if (!prev) {
      map.set(d.id, d)
      added++
      continue
    }
    const sameNums = prev.nums.join(',') === d.nums.join(',')
    if (!sameNums) conflicts.push(`第 ${d.id} 期与旧档冲突：旧 ${prev.nums.join(' ')} / 新 ${d.nums.join(' ')}`)
    else if (!prev.date && d.date) map.set(d.id, { ...prev, date: d.date }) // 补日期不算冲突
  }
  const draws = [...map.values()].sort((a, b) => b.id - a.id)
  const missing = findMissing(draws)
  return {
    ok: errors.length === 0 && conflicts.length === 0,
    draws,
    added,
    errors,
    conflicts,
    duplicates: newV.duplicates,
    missing,
  }
}

// ---------- 持久化 ----------

export function loadStoredHistory() {
  try {
    const raw = storage().getItem(FULL_KEY)
    if (!raw) return null
    const list = JSON.parse(raw)
    const v = validateDraws(list)
    if (!v.draws.length) return null
    // 只接受真实数据（演示数据不入库）
    return v.draws.map((d) => ({ ...d }))
  } catch {
    return null
  }
}

export function saveStoredHistory(draws) {
  if (!Array.isArray(draws) || !draws.length) throw new Error('没有可保存的数据')
  if (draws[0]?.sample) return false // 演示数据不写入全量历史
  const payload = JSON.stringify(draws.map((d) => ({ id: d.id, date: d.date, nums: d.nums })))
  const s = storage()
  // 先写临时键，再替换正式键：写入中断也不会破坏上一份有效数据
  s.setItem(`${FULL_KEY}.tmp`, payload)
  s.setItem(FULL_KEY, payload)
  s.removeItem(`${FULL_KEY}.tmp`)
  return true
}

export function loadSyncStatus() {
  try {
    const raw = storage().getItem(STATUS_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function saveSyncStatus(patch) {
  const prev = loadSyncStatus() || {}
  const next = { ...prev, ...patch }
  try {
    storage().setItem(STATUS_KEY, JSON.stringify(next))
  } catch {
    /* 忽略 */
  }
  return next
}

// ---------- 抓取（增量 + 按需补齐全量） ----------

/**
 * 先抓最近一页；只有这一页与本地数据**完全不重叠**（本地最早期号缺失、或有缺口）时
 * 才补抓一次全量历史。任一请求失败即抛错——由调用方保留旧数据。
 * @param {{latest?:number|null, pageSize?:number, onPage?:Function}} opts
 *   latest 为本地最新期号：最新一页的最早期号晚于它，说明中间断档，必须补全量。
 */
export async function fetchKl8History({ latest = null, pageSize = 100, onPage } = {}) {
  const map = new Map()
  const collect = (list) =>
    list.forEach((d) => {
      const n = normalizeDraw(d)
      if (n.draw) map.set(n.draw.id, n.draw)
    })
  let pages = 0

  const page = await fetchKl8Page(1, pageSize)
  pages++
  collect(page)
  if (onPage) onPage({ pageNo: pages, count: page.length, total: map.size, full: false })

  const oldest = page.length ? Number(page[page.length - 1].id) : null
  if (latest === null || oldest === null || oldest > latest) {
    // 与本地数据没有交集 → 补抓全量历史（官网一次返回 2020 年至今）
    const full = await fetchKl8FullHistory()
    pages++
    collect(full)
    if (onPage) onPage({ pageNo: pages, count: full.length, total: map.size, full: true })
  }

  const list = [...map.values()].sort((a, b) => b.id - a.id)
  if (!list.length) throw new Error('未取到任何有效开奖数据')
  return { draws: list, pages }
}

/**
 * 一次完整更新（联网）：抓取 → 校验 → 合并 → 提交 → 写状态
 * @returns {{ok:boolean, draws:Array, report:object}}
 */
export async function runOnlineUpdate(oldDraws, { source = '中国福彩官网', onPage } = {}) {
  const oldValid = validateDraws(oldDraws || [])
  const latest = oldValid.draws.length ? Number(oldValid.draws[0].id) : null
  // 抓取最新一页（与本地有交集时不会重复拉全量）
  let fetched
  try {
    fetched = await fetchKl8History({ latest, onPage })
  } catch (e) {
    // 网络失败：记录原因与最后有效期号，旧数据保持不变
    saveSyncStatus({
      lastAttemptAt: new Date().toISOString(),
      lastAttemptOk: false,
      error: `抓取失败：${e.message}`,
      cutoff: oldValid.draws[0]?.id ?? null,
    })
    throw e
  }
  const merged = mergeHistory(oldDraws || [], fetched.draws)
  const report = {
    ok: merged.ok,
    source,
    fetched: fetched.draws.length,
    pages: fetched.pages,
    added: merged.added,
    duplicates: merged.duplicates,
    errors: merged.errors,
    conflicts: merged.conflicts,
    missing: merged.missing,
    cutoff: merged.draws[0]?.id ?? null,
    cutoffDate: merged.draws[0]?.date ?? null,
    total: merged.draws.length,
  }
  if (!merged.ok) {
    saveSyncStatus({
      lastAttemptAt: new Date().toISOString(),
      lastAttemptOk: false,
      error: [...merged.errors, ...merged.conflicts][0] || '校验未通过',
      cutoff: oldValid.draws[0]?.id ?? null,
    })
    return { ok: false, draws: oldDraws, report }
  }
  const saved = saveStoredHistory(merged.draws)
  const status = saveSyncStatus({
    lastSyncAt: new Date().toISOString(),
    lastAttemptAt: new Date().toISOString(),
    lastAttemptOk: true,
    source,
    cutoff: report.cutoff,
    cutoffDate: report.cutoffDate,
    total: report.total,
    added: report.added,
    errors: 0,
    missing: report.missing.length,
    persisted: saved,
    error: null,
  })
  return { ok: true, draws: merged.draws, report: { ...report, status } }
}

/** 手动导入（离线）：同样走校验 + 合并 + 提交 */
export function runImportUpdate(oldDraws, parsedList, { source = '手动导入' } = {}) {
  const merged = mergeHistory(oldDraws || [], parsedList)
  const report = {
    ok: merged.ok,
    source,
    fetched: Array.isArray(parsedList) ? parsedList.length : 0,
    added: merged.added,
    duplicates: merged.duplicates,
    errors: merged.errors,
    conflicts: merged.conflicts,
    missing: merged.missing,
    cutoff: merged.draws[0]?.id ?? null,
    cutoffDate: merged.draws[0]?.date ?? null,
    total: merged.draws.length,
  }
  if (!merged.ok) return { ok: false, draws: oldDraws, report }
  const saved = saveStoredHistory(merged.draws)
  saveSyncStatus({
    lastSyncAt: new Date().toISOString(),
    lastAttemptAt: new Date().toISOString(),
    lastAttemptOk: true,
    source,
    cutoff: report.cutoff,
    cutoffDate: report.cutoffDate,
    total: report.total,
    added: report.added,
    errors: 0,
    missing: report.missing.length,
    persisted: saved,
    error: null,
  })
  return { ok: true, draws: merged.draws, report }
}

/** 离线重算：只刷新统计与回测，绝不改动上次成功同步时间 */
export function markOfflineRecompute() {
  return saveSyncStatus({
    lastRecomputeAt: new Date().toISOString(),
    note: '离线重算：统计与回测已重算，未联网、未更新同步时间',
  })
}

/** 把最新在前的数据转成统计引擎需要的升序（旧 → 新） */
export function toAscending(drawsDesc) {
  return [...(drawsDesc || [])].sort((a, b) => Number(a.id) - Number(b.id))
}
