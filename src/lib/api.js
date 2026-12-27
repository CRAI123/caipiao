// 服务端 API 调用封装（Vercel Serverless Functions）
// - 浏览器部署在 Vercel 上时，用相对路径 /api
// - Tauri 桌面端（本地 iframe）时，用线上域名 https://cai.rayzo.cn
import { isTauri } from './tauri.js'

const WEB_BASE = 'https://cai.rayzo.cn'

/** 解析 API 基础地址 */
export function apiBase() {
  // 桌面端（含 iframe 嵌套）：直接走线上域名的 Serverless 接口
  if (isTauri()) return WEB_BASE
  if (typeof window === 'undefined') return WEB_BASE
  // 本地开发 / file:// 等非线上环境：也只能调用线上接口
  const host = window.location?.hostname || ''
  if (!host || host === 'localhost' || host === '127.0.0.1') return WEB_BASE
  // 线上部署：同域相对路径
  return ''
}

/** 拼接 API 完整地址（APK / 桌面端等非本站环境会自动补线上域名） */
export function apiUrl(path) {
  return `${apiBase()}${path}`
}

/** 通用 fetch 封装 */
async function apiFetch(path, options = {}) {
  const url = apiUrl(path)
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}

/** Agent 多轮分析：3 模型 × 3 温度 + 复核轮 + 60 期样本外回测（每期每玩法仅首位用户可触发）；不传任何往期生成内容 */
export async function aiDeep({ draws, play = 10, deviceId = '' }) {
  return apiFetch('/api/ai-deep', {
    method: 'POST',
    body: JSON.stringify({ draws, play, deviceId, action: 'run' }),
  })
}

/** 读取本期已有的深度解析（所有人可看） */
export async function peekDeep({ drawId, play = 10 }) {
  return apiFetch('/api/ai-deep', {
    method: 'POST',
    body: JSON.stringify({ action: 'peek', drawId, play }),
  })
}

/** 3D / 排列三 AI 解读：每期每彩种仅首位用户触发，结果全站共享 */
export async function runDigitAi({ game, drawId, label, messages, algo, deviceId = '' }) {
  return apiFetch('/api/digit-ai', {
    method: 'POST',
    body: JSON.stringify({ action: 'run', game, drawId, label, messages, algo, deviceId }),
  })
}

/** 读取 3D / 排列三 本期已生成的共享解析 */
export async function peekDigitAi({ game, drawId }) {
  return apiFetch('/api/digit-ai', {
    method: 'POST',
    body: JSON.stringify({ action: 'peek', game, drawId }),
  })
}

/** 历史 AI 推荐（用于前端回测命中率） */
export async function auditDigitAi({ game }) {
  return apiFetch('/api/digit-ai', {
    method: 'POST',
    body: JSON.stringify({ action: 'audit', game }),
  })
}

/** 快乐8 历史 Agent 多轮终选（用于方法体检命中对照） */
export async function auditKl8Ai({ play = 10 } = {}) {
  return apiFetch('/api/ai-deep', {
    method: 'POST',
    body: JSON.stringify({ action: 'audit', play }),
  })
}

/** 快乐8 加奖 / 派奖监控（抓取福彩官网通知公告） */
export async function fetchPromo() {
  return apiFetch('/api/kl8-promo')
}

/** 存储一期预测号码（供每日 cron 复盘对比） */
export async function storePrediction({ drawId, play, mode, picks, dans = [], tuos = [], aiPicks = [] }) {
  return apiFetch('/api/store-prediction', {
    method: 'POST',
    body: JSON.stringify({ drawId, play, mode, picks, dans, tuos, aiPicks }),
  })
}

/** 拉取每日 AI 复盘记录 */
export async function getReviews(limit = 30) {
  return apiFetch(`/api/get-reviews?limit=${limit}`)
}

/** 学习中心：读取自主学习状态 {state, runs(近60期scored), notes(近12条active)}；无库时 {error:'no_db'} */
export async function getLearning(game) {
  return apiFetch(`/api/get-reviews?learning=1&game=${encodeURIComponent(game)}`)
}

/** 大乐透避挤：官方销售/中奖注数校准的购买偏好（只影响奖金分摊，不影响中奖概率） */
export async function getDltCrowding() {
  return apiFetch('/api/dlt-proxy?crowding=1')
}

/** 回补官方历史销售/中奖注数并重拟合偏好（幂等，首次初始化用） */
export async function syncDltOfficial() {
  return apiFetch('/api/dlt-proxy?crowding=1', {
    method: 'POST',
    body: JSON.stringify({ action: 'backfill' }),
  })
}

/** 双色球避挤：官方销售/中奖注数校准的购买偏好（只影响奖金分摊，不影响中奖概率） */
export async function getSsqCrowding(issue) {
  return apiFetch(`/api/dlt-proxy?game=ssq&crowding=1${issue ? `&issue=${encodeURIComponent(issue)}` : ''}`)
}

/** 回补双色球官方历史销售/中奖注数并重拟合偏好（幂等，首次初始化用） */
export async function syncSsqOfficial() {
  return apiFetch('/api/dlt-proxy?game=ssq&crowding=1', {
    method: 'POST',
    body: JSON.stringify({ action: 'backfill' }),
  })
}

// ── 开奖后复盘 Agent（只读）──────────────────────────────────────────
/** 复盘 Agent 状态：开关、最近规则检查、最近事件、待处理数 */
export async function getAgentReview(game) {
  return apiFetch(`/api/get-reviews?agent=1&game=${encodeURIComponent(game)}`)
}

/** 事件时间线 / 证据 / 调用账本（需管理员令牌） */
export async function getAgentEvent({ game, eventId, token }) {
  return apiFetch(
    `/api/get-reviews?agent=1&game=${encodeURIComponent(game)}&event=${encodeURIComponent(eventId)}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  )
}

/** 手动消费待处理事件（需管理员令牌；未授权时服务端直接拒绝） */
export async function runAgentNow({ game, token, limit = 1 }) {
  return apiFetch('/api/daily-review', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ agent: 'run', game, limit }),
  })
}

/** 保存复盘 Agent 配置（需管理员令牌）：总开关 / 分彩种开关 / 每日额度 */
export async function setAgentConfig({ patch, token }) {
  return apiFetch('/api/daily-review', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ agent: 'config', patch, adminToken: token || '' }),
  })
}

/** 立即执行一次全彩种巡检编排（需管理员令牌；只读，不改任何数据） */
export async function runAgentPatrol({ token }) {
  return apiFetch('/api/daily-review', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ agent: 'patrol', adminToken: token || '' }),
  })
}
