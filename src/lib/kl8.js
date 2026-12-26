// ============================================================
// 在线抓取：中国福彩官网开奖公告接口（快乐8）
// - 浏览器模式：走 /cwl-api 代理（Vite dev/preview 或 Vercel vercel.json 反代）
// - Tauri 桌面模式：直接调用 Rust 命令 fetch_cwl 由服务端请求官网，绕开跨域
// 接口特点：name=kl8，每期 result.red 返回 20 个逗号分隔号码，无 blue。
// 支持分页：pageNo / pageSize，便于按需补齐遗漏期（保留全量历史）。
// ============================================================

import { isTauri, invoke } from './tauri.js'
import { apiUrl } from './api.js'

const CWL_BASE = 'https://www.cwl.gov.cn'
const API_PATH = '/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice'

const buildQuery = (pageNo, pageSize) =>
  `name=kl8&issueCount=${pageSize}&issueStart=&issueEnd=&dayStart=&dayEnd=&pageNo=${pageNo}&pageSize=${pageSize}`

// 实测结论：带 issueCount 时官网会忽略 pageNo（每页都返回最新 N 期）；
// 不带 issueCount 时一次返回全量历史（2020 年至今 2100+ 期）。补齐历史用后者。
const buildFullQuery = () =>
  'name=kl8&issueStart=&issueEnd=&dayStart=&dayEnd=&pageNo=1&pageSize=100'

function mapResult(data) {
  if (data.state !== 0 || !Array.isArray(data.result)) {
    throw new Error(data.message || '福彩官网接口返回异常')
  }
  const draws = data.result
    .map((r) => ({
      id: Number(r.code),
      date: (r.date || '').replace(/\(.*\)$/, '') || null,
      nums: String(r.red || '')
        .split(',')
        .map(Number)
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 80)
        .sort((a, b) => a - b),
    }))
    .filter((d) => Number.isInteger(d.id) && d.nums.length === 20)
    .sort((a, b) => b.id - a.id)
  if (!draws.length) throw new Error('未解析到有效开奖数据（快乐8 每期应为 20 个号码）')
  return draws
}

async function requestNotice(query) {
  if (isTauri()) {
    try {
      return await invoke('fetch_cwl', { path: `${API_PATH}?${query}` })
    } catch (e) {
      throw new Error(`桌面端抓取失败：${e?.message || e}`)
    }
  }
  const url = apiUrl(`/api/cwl-proxy?path=${encodeURIComponent(`${API_PATH}?${query}`)}`)
  let res
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } })
  } catch {
    throw new Error('网络请求失败：请确认网络连接正常。')
  }
  if (!res.ok) {
    throw new Error(
      res.status === 404
        ? '代理未生效（404）：线上请等待 Vercel 部署完成，本地请用 npm run dev 启动。'
        : `福彩官网接口返回 HTTP ${res.status}`,
    )
  }
  try {
    return await res.json()
  } catch {
    throw new Error('接口返回内容无法解析，可能被官网限流，请稍后重试。')
  }
}

/**
 * 抓取第 pageNo 页（每页 pageSize 期），返回 { id, date, nums[20] }，最新在前。
 * 失败时抛错，由调用方保留上一份有效数据。
 */
export async function fetchKl8Page(pageNo = 1, pageSize = 100) {
  const data = await requestNotice(buildQuery(pageNo, pageSize))
  return mapResult(data)
}

/**
 * 抓取全量历史（官网不带 issueCount 时返回 2020 年至今全部期次）。
 * 用于补齐遗漏期 / 首次建立全量历史；失败时抛错。
 */
export async function fetchKl8FullHistory() {
  const data = await requestNotice(buildFullQuery())
  return mapResult(data)
}

/**
 * 抓取最近 count 期快乐8开奖。
 * 返回 { id, date, nums: number[20] } 数组，最新在前；失败时抛错。
 */
export async function fetchKl8Draws(count = 100) {
  return fetchKl8Page(1, count)
}

export { CWL_BASE, API_PATH }
