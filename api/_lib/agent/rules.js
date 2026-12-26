// ============================================================
// 开奖后复盘 Agent · 彩种规则与程序检查（纯函数，无网络、无数据库）
//
// 分工：程序负责「可核实的硬事实」——期号、数据新鲜度、回填、重复、玩法范围、
// 请求计数、快照来源；模型只负责在证据基础上判断与建议，不能改判程序确认的硬错误。
// 六个彩种各自用自己的期号位数、开奖安排与玩法规则。
// ============================================================

export const RULE_VERSION = 'rules-2026-12-27.1'
export const SNAPSHOT_VERSION = 'v1'

/**
 * 开奖安排只用于判断「未到开奖时间 / 正常休市 / 数据是否陈旧」，
 * 不参与任何选号与评分。days 为 0=周日 … 6=周六，null 表示每日开奖。
 */
export const GAME_RULES = {
  kl8: {
    label: '快乐8',
    issueDigits: 7,
    daily: true,
    days: null,
    time: '21:30',
    plays: [6],
    defaultPlay: 6,
    pickSize: 6,
    maxNumber: 80,
    note: '快乐8 固定选六口径（每日开奖）',
  },
  fc3d: {
    label: '福彩3D',
    issueDigits: 7,
    daily: true,
    days: null,
    time: '21:15',
    plays: [0],
    defaultPlay: 0,
    pickSize: 3,
    maxNumber: 999,
    note: '福彩3D 直选 / 组选3 / 组选6（每日开奖）',
  },
  pl3: {
    label: '排列三',
    issueDigits: 5,
    daily: true,
    days: null,
    time: '21:25',
    plays: [0],
    defaultPlay: 0,
    pickSize: 3,
    maxNumber: 999,
    note: '排列三 直选 / 组选3 / 组选6（每日开奖）',
  },
  qxc: {
    label: '七星彩',
    issueDigits: 5,
    daily: false,
    days: [0, 2, 5],
    time: '20:30',
    plays: [0],
    defaultPlay: 0,
    pickSize: 7,
    maxNumber: 14,
    note: '七星彩 7 位（前 6 位 0-9 + 末位 0-14，每周二、五、日）',
  },
  dlt: {
    label: '大乐透',
    issueDigits: 5,
    daily: false,
    days: [1, 3, 6],
    time: '21:25',
    plays: [0],
    defaultPlay: 0,
    pickSize: 7,
    maxNumber: 35,
    note: '大乐透 前区 5 + 后区 2（每周一、三、六）',
  },
  ssq: {
    label: '双色球',
    issueDigits: 5,
    daily: false,
    days: [0, 2, 4],
    time: '21:30',
    plays: [0],
    defaultPlay: 0,
    pickSize: 7,
    maxNumber: 33,
    note: '双色球 红球 6 + 蓝球 1（每周二、四、日）',
  },
}

export const GAME_KEYS = Object.keys(GAME_RULES)

export function playLabel(game, play) {
  if (game === 'kl8') return `选${play || GAME_RULES.kl8.defaultPlay}`
  return '默认玩法'
}

/** 某个日期（YYYY-MM-DD）是否该彩种开奖日 */
export function isDrawDay(game, dateText) {
  const g = GAME_RULES[game]
  if (!g) return false
  if (g.daily) return true
  const d = new Date(`${dateText}T12:00:00+08:00`)
  if (Number.isNaN(d.getTime())) return false
  return g.days.includes(d.getUTCDay())
}

/** 北京时间日期/时间文本（服务端统一口径） */
export function beijingNow(now = Date.now()) {
  const t = new Date(now + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return {
    date: `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`,
    time: `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`,
    iso: new Date(now).toISOString(),
    weekday: t.getUTCDay(),
  }
}

/** 事件类型：只有这些程序检查结论才生成调查事件 */
export const EVENT_KINDS = {
  BACKFILL_MISSING: { level: 'error', title: '已开奖但未回填' },
  PLAY_SCOPE_CONFLICT: { level: 'error', title: '同期不同玩法记录冲突' },
  SNAPSHOT_MISMATCH: { level: 'warn', title: '快照与当前统计不一致' },
  CALL_COUNT_MISMATCH: { level: 'warn', title: '调用计数与阶段不符' },
  DUPLICATE_RECORDS: { level: 'warn', title: '存在重复记录' },
}

const CHECK = {
  ok: 'ok',
  info: 'info',
  warn: 'warn',
  error: 'error',
}

/**
 * 程序规则检查（纯函数）
 * snapshot 由 buildSnapshot 生成；缺失字段按「未知」处理，不猜测、不补造。
 * 返回 { checks, issues, hardError, status }
 */
export function evaluateRules(snapshot = {}) {
  const checks = []
  const add = (code, level, text, detail = null) => checks.push({ code, level, text, detail })

  const g = GAME_RULES[snapshot.game]
  if (!g) {
    return {
      checks: [{ code: 'UNKNOWN_GAME', level: CHECK.error, text: `未注册的彩种：${snapshot.game}`, detail: null }],
      issues: [],
      hardError: true,
      status: 'error',
    }
  }

  // 1) 期号与数据新鲜度
  const latest = snapshot.latest || null
  if (!latest || !latest.issue) {
    add('NO_DRAW_DATA', CHECK.warn, '本次没有取得该彩种的开奖数据，无法核对当期')
  } else {
    if (latest.prevIssue != null && Number(latest.issue) - Number(latest.prevIssue) !== 1) {
      add('ISSUE_SEQUENCE', CHECK.info, `最新两期期号不连续：${latest.prevIssue} → ${latest.issue}`, {
        prev: latest.prevIssue,
        current: latest.issue,
      })
    } else {
      add('ISSUE_SEQUENCE', CHECK.ok, `最新期号连续：${latest.prevIssue ?? '—'} → ${latest.issue}`)
    }
    const now = snapshot.now || beijingNow()
    const drawDayToday = isDrawDay(snapshot.game, now.date)
    if (!drawDayToday) {
      add('MARKET_CLOSED', CHECK.info, `${now.date} 不是${g.label}开奖日（${g.note}），无新开奖属正常`)
    } else if (latest.date && latest.date < now.date) {
      add(
        'DATA_STALE',
        CHECK.warn,
        `今天应开奖，但最新开奖日期为 ${latest.date}（数据源可能未更新）`,
        { latestDate: latest.date, today: now.date },
      )
    } else {
      add('DATA_STALE', CHECK.ok, `最新开奖日期 ${latest.date || '未知'} 与开奖安排一致`)
    }
  }

  // 2) 预测留存与回填
  const preds = Array.isArray(snapshot.predictions) ? snapshot.predictions : []
  const backfill = snapshot.backfill || { total: preds.length, scored: 0, missing: [] }
  if (!preds.length) {
    add('NO_PREDICTION', CHECK.info, `第 ${snapshot.drawId} 期没有留存任何预测记录，属「当期未生成预测」，不是回填故障`)
  } else if ((backfill.missing || []).length) {
    add(
      'BACKFILL_MISSING',
      CHECK.error,
      `第 ${snapshot.drawId} 期已开奖，但 ${backfill.missing.length} 条预测未回填打分：${backfill.missing.join('、')}`,
      { missing: backfill.missing, total: backfill.total, scored: backfill.scored },
    )
  } else {
    add('BACKFILL_COMPLETE', CHECK.ok, `${backfill.total} 条预测已全部回填打分`)
  }

  // 3) 玩法范围：快照按玩法拆分，统计表只有一个键时要能看出覆盖关系
  const predPlays = [...new Set(preds.map((p) => Number(p.play ?? 0)))]
  const snapPlays = [...new Set((snapshot.snapshots || []).map((s) => Number(s.play ?? 0)))]
  if (snapPlays.length > 1 && predPlays.length === 1) {
    add(
      'PLAY_SCOPE_CONFLICT',
      CHECK.error,
      `审计快照存在 ${snapPlays.join('、')} 个玩法，但统计表只保留 1 个玩法，同期不同玩法可能互相覆盖`,
      { snapPlays, predPlays },
    )
  } else if (snapshot.playScopeUnknown) {
    add('PLAY_SCOPE_UNKNOWN', CHECK.warn, '旧记录没有玩法字段，无法判断是否被同期其它玩法覆盖（标为待核）')
  } else {
    add('PLAY_SCOPE', CHECK.ok, `玩法范围一致：${snapPlays.length ? snapPlays.join('、') : playLabel(snapshot.game, snapshot.play)}`)
  }

  // 4) 快照与统计表一致性（缓存统计不一致）
  const mismatch = preds.filter((p) => p.snapshotMatch === false).map((p) => p.source)
  if (mismatch.length) {
    add('SNAPSHOT_MISMATCH', CHECK.warn, `快照与当前统计不一致的来源：${mismatch.join('、')}`, {
      sources: mismatch,
    })
  } else if (preds.length) {
    add('SNAPSHOT_MATCH', CHECK.ok, '已留存的预测与当前统计一致')
  }

  // 5) 重复记录
  const dup = Array.isArray(snapshot.duplicates) ? snapshot.duplicates : []
  if (dup.length) {
    add('DUPLICATE_RECORDS', CHECK.warn, `发现重复记录：${dup.map((d) => `${d.source}×${d.count}`).join('、')}`, {
      duplicates: dup,
    })
  } else {
    add('DUPLICATE_RECORDS', CHECK.ok, '未发现重复记录')
  }

  // 6) 请求计数
  const cs = snapshot.callStats || null
  if (!cs) {
    add('CALL_COUNT_UNKNOWN', CHECK.info, '没有找到本期的调用统计（旧版本未记录），无法核对实际请求次数')
  } else {
    const expected = snapshot.expectedRequests
    const actual = Number(cs.requests)
    if (Number.isFinite(expected) && Number.isFinite(actual) && expected !== actual) {
      add(
        'CALL_COUNT_MISMATCH',
        CHECK.warn,
        `本期记录 ${actual} 次实际请求，但按当前流程应为 ${expected} 次（首轮 9 + 复核 3 + 终审 1 + 独立复核 1）`,
        { expected, actual, retries: cs.retries ?? null, cached: cs.cached ?? null },
      )
    } else if (Number.isFinite(actual) && actual > (expected ?? Infinity)) {
      add('CALL_COUNT_RETRY', CHECK.info, `本期实际请求 ${actual} 次，高于基准 ${expected} 次（含重试）`)
    } else {
      add('CALL_COUNT', CHECK.ok, `实际请求 ${actual} 次${cs.cached ? '（缓存复用）' : ''}`)
    }
  }

  // 7) 来源可核验性
  const unverified = preds.filter((p) => !p.snapAt)
  if (unverified.length) {
    add(
      'UNVERIFIED_ORIGIN',
      CHECK.warn,
      `${unverified.length} 条记录缺少原始快照时间，无法证明是开奖前固定（单列待核，不当作零命中）`,
      { sources: unverified.map((p) => p.source) },
    )
  } else if (preds.length) {
    add('ORIGIN_VERIFIED', CHECK.ok, '所有留存记录都有原始快照时间，可核验为开奖前固定')
  }

  // 8) 版本
  const stale = preds.filter((p) => p.versionStale)
  if (stale.length) {
    add('VERSION_STALE', CHECK.warn, `部分记录使用旧结构版本：${stale.map((p) => p.source).join('、')}`)
  }

  // 只有「注意 / 异常」等级的检查才生成调查事件；ok/info 只作展示
  const issues = checks.filter((c) => EVENT_KINDS[c.code] && (c.level === CHECK.warn || c.level === CHECK.error))
  const hardError = issues.some((c) => c.level === CHECK.error) || checks.some((c) => c.level === CHECK.error && c.code === 'UNKNOWN_GAME')
  return {
    checks,
    issues,
    hardError,
    status: hardError ? 'error' : issues.length ? 'warn' : 'ok',
  }
}

/** 事件键：同彩种/期号/玩法/异常类型/快照版本/审计版本只处理一次 */
export function eventKey({ game, drawId, play, kind, snapshotVersion = SNAPSHOT_VERSION, auditVersion }) {
  return [game, drawId, Number(play || 0), kind, snapshotVersion, auditVersion].join('|')
}
