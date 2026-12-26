// 服务端管理员鉴权：新增入口（手动执行 Agent）必须校验，不能用 POST/test 参数或设备号绕过
import { createHash } from 'node:crypto'
import { readConfig } from '../neon.js'

const TOKEN_KEY = 'admin_token_hash'

const sha256Hex = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex')

export function hashAdminToken(token) {
  return sha256Hex(`kl8-admin|${String(token || '')}`)
}

export function tokenFromRequest(req) {
  const auth = String(req?.headers?.authorization || '')
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  const header = String(req?.headers?.['x-admin-token'] || '').trim()
  if (header) return header
  return String(req?.body?.adminToken || '').trim()
}

/**
 * 校验请求是否具备管理员权限。
 * 数据库不可达或尚未设置令牌时一律关闭手动执行（返回 ok:false）。
 */
export async function verifyAdminRequest(req, sql) {
  if (!sql) return { ok: false, reason: '共享数据库不可用，手动执行已关闭' }
  let stored = null
  try {
    stored = await readConfig(sql, TOKEN_KEY)
  } catch {
    return { ok: false, reason: '无法读取管理员配置，手动执行已关闭' }
  }
  if (!stored) return { ok: false, reason: '尚未设置管理员令牌，手动执行已关闭' }
  const token = tokenFromRequest(req)
  if (!token) return { ok: false, reason: '缺少管理员令牌（Authorization: Bearer <令牌>）' }
  const hash = hashAdminToken(token)
  if (hash !== stored) return { ok: false, reason: '管理员令牌不正确' }
  return { ok: true, reason: null }
}
