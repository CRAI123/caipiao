// ============================================================
// POST /api/ai-deep —— 「Agent 多轮分析」
//
// 与单次 Agent 多轮选号的区别：
//   1. 样本外回测：对近 60 期做严格前推（只用当期之前的数据建池），
//      量化推荐池 / 排除池 / 结构选号的实际命中与随机期望的差距（含 z 值）
//   2. 第一轮 3 个模型 × 3 个温度 = 9 次独立分析，候选限定 v7 推荐池
//   3. 第二轮 3 个模型复核：拿到第一轮共识 + 回测结果后重给出最终号码
//   4. 加权投票 + 区间/奇偶结构约束聚合，输出最终一注
//
// 说明：轮次多、耗时久并不会改变「每号 25%」的独立随机性，回测数字就是证据。
// body: { draws, play }
// ============================================================
import {
  scoreBalls,
  pickBalanced,
  range,
  BALL_MAX,
  comb,
  isOdd,
} from '../src/lib/stats.js'
import { v7Recommend } from '../src/lib/kl8V7.js'
import { kl8PlayStats, KL8_PLAY_LABEL, KL8_RESULT_SCHEMA } from '../src/lib/kl8Math.js'
import { kl8Calibration } from '../src/lib/kl8Calib.js'
import { resolveLlmSettings } from './_lib/ai.js'
import { createMeter } from './_lib/meter.js'
import { applyCors } from './_lib/http.js'
import { getSql, ensureTables } from './_lib/neon.js'
import { loadLearning, persistPredictions } from './_lib/learning.js'
import { GAME_PROMPTS, REVIEW_PROMPT, PROMPT_VERSION } from '../src/lib/aiReviewKit/prompts.js'
import { verify, kl8Rates } from '../src/lib/aiReviewKit/audit.js'
import { applySlack, slackOf, slackNote } from '../src/lib/aiReviewKit/poolSlack.js'
import { parseReview } from '../src/lib/aiReviewKit/index.js'

export const config = { maxDuration: 60 }

// 快乐8 专属模型组合：不跟随全局主模型（gpt-6.1-terra）与复核模型（gpt-6-sol），
// 需要调整时只改这里的三行，不影响其它五个彩种。
const MODELS = [
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', weight: 1, role: '历史数据、冷热号、遗漏及趋势解读' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol', weight: 0.9, role: '统计逻辑、组合结构与异常检查' },
  { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', weight: 1, role: '独立视角交叉对照，不跟随前两者的结论' },
]
// 快乐8 的终审与第三阶段独立检查模型（与全局主/复核模型解耦）
const KL8_JUDGE_MODEL = 'gpt-6.1-terra'
const KL8_REVIEW_MODEL = 'gpt-6-sol'
// 让每个模型只按本轮分工侧重分析，减少三份答案同质化
const withRole = (messages, m) =>
  (messages || []).map((msg, i) =>
    i === 0 && msg.role === 'system' ? { ...msg, content: `${msg.content}

【本轮分工】${m.role}` } : msg,
  )
const TEMPS = [0.65, 0.85, 1.0]
const ROUND2_WEIGHT = 1.5
// 结果结构版本：v7 起允许限额内的池外补号（outOfPool），与推送端共用同一常量
const SCHEMA = KL8_RESULT_SCHEMA

const bandOf = (n) => Math.min(3, Math.floor((n - 1) / 20))
const pad = (n) => String(n).padStart(2, '0')
const maskId = (id) => (id ? `尾号${String(id).slice(-4)}` : '匿名设备')

function extractJson(text) {
  const raw = String(text || '')
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fence ? fence[1] : raw
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  const slice = body.slice(start, end + 1)
  try {
    return JSON.parse(slice)
  } catch {
    /* 继续尝试修复 */
  }
  // 模型常把号码写成 09 / 07 这种带前导零的数字，JSON 不合法：去掉前导零再解析
  try {
    return JSON.parse(slice.replace(/(?<![\d."'\-])0+(\d+)/g, '$1'))
  } catch {
    return null
  }
}

/** 严格前推回测：每期只用「该期之前」的数据建池，统计实际命中 */
function walkForward(draws, { periods = 60, poolSize = 30, play = 10 }) {
  const rows = []
  const maxN = Math.min(periods, draws.length - 40)
  for (let i = 0; i < maxN; i++) {
    const target = draws[i]
    const history = draws.slice(i + 1)
    if (history.length < 30) break
    const { scores } = scoreBalls(history, { periods: 100, halfLife: 20, hotMode: 'mix' })
    const ranked = range(BALL_MAX)
      .map((n) => ({ n, score: scores[n] }))
      .sort((a, b) => b.score - a.score)
    const hit = new Set(target.nums)
    const pool = ranked.slice(0, poolSize)
    const kill = ranked.slice(-poolSize)
    const picks = pickBalanced(ranked, play)
    rows.push({
      id: target.id,
      poolHits: pool.filter((x) => hit.has(x.n)).length,
      killHits: kill.filter((x) => hit.has(x.n)).length,
      pickHits: picks.filter((x) => hit.has(x.n)).length,
    })
  }

  const avg = (key) => rows.reduce((s, r) => s + r[key], 0) / (rows.length || 1)
  const poolMean = avg('poolHits')
  const killMean = avg('killHits')
  const pickMean = avg('pickHits')
  const expPool = (poolSize * 20) / 80
  const expPick = (play * 20) / 80
  const sdPool = Math.sqrt((poolSize * 0.25 * 0.75 * (80 - poolSize)) / 79)
  const sdPick = Math.sqrt(play * 0.25 * 0.75 * ((80 - play) / 79))
  const z = rows.length ? (poolMean - expPool) / (sdPool / Math.sqrt(rows.length)) : 0
  const zPick = rows.length ? (pickMean - expPick) / (sdPick / Math.sqrt(rows.length)) : 0

  return {
    n: rows.length,
    poolMean: +poolMean.toFixed(2),
    poolExp: +expPool.toFixed(2),
    killMean: +killMean.toFixed(2),
    pickMean: +pickMean.toFixed(2),
    pickExp: +expPick.toFixed(2),
    z: +z.toFixed(2),
    zPick: +zPick.toFixed(2),
    significant: Math.abs(z) >= 1.96,
    rows: rows.slice(0, 8),
  }
}

function calibText(calib) {
  if (!calib) return '样本不足，未做分档校准'
  return (
    calib.buckets.map((b) => `${b.name}档 ${(b.rate * 100).toFixed(2)}%(n=${b.n})`).join('，') +
    `；动态分组 log-loss ${calib.logLossDyn.toFixed(6)} vs 恒定25% ${calib.logLossBase.toFixed(6)}（差 ${calib.diff >= 0 ? '+' : ''}${calib.diff.toFixed(6)}）`
  )
}

function buildContext(draws, play, v7, calib, bt) {
  const nextId = draws[0].id + 1
  const pool = v7.pool.map((x) => `${pad(x.n)}(分${x.score},遗${x.miss})`).join(' ')
  const kill = v7.kill.map((x) => pad(x.n)).join(' ')
  const recent = draws.slice(0, 10)
    .map((d) => `第${d.id}期：${d.nums.map(pad).join(' ')}`)
    .join('\n')
  const lines = [
    `目标：第 ${nextId} 期，玩法「${KL8_PLAY_LABEL[play] || `选${play}`}」，给出 ${play} 个号码。`,
    '',
    `推荐池 30 码（号码(综合分,当前遗漏)）：${pool}`,
    `排除池 30 码：${kill}`,
    '',
    `最近 10 期开奖：`,
    recent,
    '',
    `遗漏分档校准（严格前推）：${calibText(calib)}`,
    `样本外回测（近 ${bt.n} 期，逐期只用历史建池）：`,
    `  推荐池 30 码平均命中 ${bt.poolMean} 个（随机期望 ${bt.poolExp}，z=${bt.z}）`,
    `  排除池 30 码平均命中 ${bt.killMean} 个（随机期望 ${bt.poolExp}）`,
    `  结构选号 ${play} 码平均命中 ${bt.pickMean} 个（随机期望 ${bt.pickExp}，z=${bt.zPick}）`,
    `  结论：${bt.significant ? '达到 5% 显著性（仍需警惕多重比较）' : '与随机无显著差异'}`,
    '',
  ]
  lines.push('请在推荐池内选号并按格式输出 JSON。')
  return lines.join('\n')
}

function schemaPrompt(play) {
  return `硬性规则（与旧指令冲突时以本段为准）：
1. picks 必须正好 ${play} 个、互不重复、升序。优先使用推荐池 30 码里的号；若你判断池子确实漏掉了关键号码，最多可以补 ${slackOf('kl8')} 个池外号（1-80 内），其余仍从推荐池取。
2. 选一、选二、选三不强制覆盖四个区间；任何玩法都不需要用「区间均衡」凑号。
3. confidence 固定为「低」，它只是旧界面兼容字段，不能换算成中奖率或胜率。
4. 热度、遗漏、模型票数、温度、图表形状只作结构描述，不得解释为下一期概率。
5. 单注任意奖、头奖、整组至少一注中奖是三个不同事件；整组概率由程序核算，不要自己给百分比。
6. 只输出一个 JSON 对象，不要代码块、不要解释文字：
{"picks":[号码],"confidence":"低","key_points":["2-4 条可核实事实"],"risks":["1-3 条"],"review":"不超过 60 字"}`
}

function aggregate(pool, voteMap, play) {
  const bandLimit = Math.max(2, Math.ceil(play / 4) + 1)
  const oddLimit = Math.ceil(play / 2) + 1
  const ordered = [...pool].sort(
    (a, b) => (voteMap[b.n] || 0) - (voteMap[a.n] || 0) || b.score - a.score,
  )
  const picked = []
  const bandCount = [0, 0, 0, 0]
  let odd = 0
  for (const x of ordered) {
    if (picked.length >= play) break
    const b = bandOf(x.n)
    const oddFull = isOdd(x.n) ? odd >= oddLimit : picked.length - odd >= oddLimit
    if (bandCount[b] >= bandLimit || oddFull) continue
    picked.push(x.n)
    bandCount[b]++
    if (isOdd(x.n)) odd++
  }
  for (const x of ordered) {
    if (picked.length >= play) break
    if (!picked.includes(x.n)) picked.push(x.n)
  }
  return picked.sort((a, b) => a - b)
}

/**
 * 终选 10 码：底层算法分（v7 池内评分）× AI 投票分 融合后，再做结构约束收敛到 10 个
 * - ai：12 轮投票权重归一化
 * - algo：底层算法评分归一化
 * - total：mix[0] AI + mix[1] 算法（学习状态非冷启动时来自 state.mix，否则 0.55/0.45）
 */
function finalize10(pool, voteMap, hitsMap, play = 10, mix = [0.55, 0.45]) {
  const maxAi = Math.max(1, ...pool.map((x) => voteMap[x.n] || 0))
  const maxAlgo = Math.max(1, ...pool.map((x) => x.score || 0))
  const scored = pool.map((x) => {
    const ai = (voteMap[x.n] || 0) / maxAi
    const algo = (x.score || 0) / maxAlgo
    return {
      n: x.n,
      ai: Math.round(ai * 100),
      algo: Math.round(algo * 100),
      total: mix[0] * ai + mix[1] * algo,
      hits: hitsMap[x.n] || 0,
    }
  })
  const ordered = scored.sort((a, b) => b.total - a.total)
  const bandLimit = Math.max(2, Math.ceil(play / 4) + 1)
  const oddLimit = Math.ceil(play / 2) + 1
  const picked = []
  const bandCount = [0, 0, 0, 0]
  let odd = 0
  const tryPush = (x, strict) => {
    if (picked.some((p) => p.n === x.n)) return false
    const b = bandOf(x.n)
    if (strict && bandCount[b] >= bandLimit) return false
    if (strict) {
      const oddFull = isOdd(x.n) ? odd >= oddLimit : picked.length - odd >= oddLimit
      if (oddFull) return false
    }
    picked.push(x)
    bandCount[b]++
    if (isOdd(x.n)) odd++
    return true
  }
  // 先按结构约束取号，凑不满再放宽
  for (const x of ordered) {
    if (picked.length >= play) break
    tryPush(x, true)
  }
  for (const x of ordered) {
    if (picked.length >= play) break
    tryPush(x, false)
  }
  return picked.sort((a, b) => a.n - b.n)
}

/** 单次调用，解析失败降温度重试一次（请求次数由 meter 在真正发请求的位置统计） */
async function askOnce(meter, llm, model, messages, temperature, { maxTokens = 900, stage = 'round1' } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await meter.request({
      stage,
      model,
      settings: llm,
      messages,
      maxTokens,
      temperature: attempt ? Math.max(0.3, temperature - 0.4) : temperature,
      attempt,
      parse: (text) => {
        const obj = extractJson(text)
        return obj && Array.isArray(obj.picks) ? obj : null
      },
    })
    if (r.ok && r.parsed) return r.parsed
    // 未配置密钥属于环境问题，重试没有意义
    if (r.configError) return null
  }
  return null
}

/** 缓存复用时的调用统计：本次新增请求 0，原生成成本另列 */
export function cachedCallStats(result) {
  const prev = result?.callStats || null
  const original = prev && prev.requests != null ? prev.requests : typeof result?.calls === 'number' ? result.calls : null
  return {
    kind: 'workflow',
    game: 'kl8',
    issue: result?.nextId ?? null,
    play: result?.play ?? null,
    newRequests: 0,
    cached: 1,
    servedFromCache: true,
    originalRequests: original,
    originalUsage: prev?.usage || null,
    originalCost: prev?.cost || null,
    usage: { status: 'unknown', requestsWithUsage: 0, requestsWithoutUsage: 0 },
    cost: { status: 'unknown', amount: null, note: '缓存复用，本次未新增请求与费用' },
  }
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const started = Date.now()
  let sqlRef = null
  let claimedKey = null
  try {
    const { draws = [], play = 10, action = 'run', deviceId = '', drawId } = req.body || {}

    // ---- 只读：历史 Agent 多轮终选记录（用于方法体检的命中对照） ----
    if (action === 'audit') {
      const k = Math.min(10, Math.max(1, Number(play) || 10))
      let sql
      try {
        sql = getSql()
        await ensureTables(sql)
      } catch (e) {
        return res.status(200).json({ ok: false, runs: [], error: `共享数据库不可用：${e.message}` })
      }
      const rows = await sql`
        SELECT draw_id, result, updated_at
        FROM kl8_ai_deep_runs
        WHERE play = ${k} AND status = 'done' AND result IS NOT NULL
        ORDER BY draw_id DESC
        LIMIT 30`
      // 第五阶段：各模型自己号码的表现（开奖后按模型核对，用于事后复盘，不作事前成绩）
      let modelRuns = []
      try {
        const mrows = await sql`
          SELECT draw_id, source, picks
          FROM learning_predictions
          WHERE game = 'kl8' AND source LIKE 'ai:model:%'
          ORDER BY draw_id DESC
          LIMIT 120`
        modelRuns = mrows.map((r) => ({ drawId: Number(r.draw_id), source: r.source, picks: r.picks }))
      } catch {
        /* 老库可能没有该表，忽略 */
      }
      return res.status(200).json({
        ok: true,
        modelRuns,
        runs: rows.map((r) => ({
          drawId: Number(r.draw_id),
          final: Array.isArray(r.result.final10) ? r.result.final10 : [],
          algo: Array.isArray(r.result.algo10) ? r.result.algo10 : [],
          at: r.result.at || r.updated_at || null,
          schema: r.result.schema || 0,
        })),
      })
    }

    // ---- 只读：取本期已生成的解析（所有人可见） ----
    if (action === 'peek') {
      const id = Number(drawId)
      const k = Math.min(10, Math.max(1, Number(play) || 10))
      if (!Number.isInteger(id)) return res.status(400).json({ error: '缺少 drawId' })
      let sql
      try {
        sql = getSql()
        await ensureTables(sql)
      } catch (e) {
        return res.status(503).json({ error: `共享数据库不可用：${e.message}` })
      }
      const rows = await sql`
        SELECT status, device_id, result, created_at
        FROM kl8_ai_deep_runs
        WHERE draw_id = ${id} AND play = ${k}`
      const row = rows[0]
      if (!row) return res.status(200).json({ exists: false })
      return res.status(200).json({
        exists: true,
        status: row.status,
        owner: row.device_id,
        cachedAt: row.created_at,
        result: row.result || null,
      })
    }

    // ---- 分析：同一期同一玩法只允许首位用户触发 ----
    if (!Array.isArray(draws) || draws.length < 60) {
      return res.status(400).json({ error: '深度分析至少需要 60 期历史数据' })
    }
    const k = Math.min(10, Math.max(1, Number(play) || 10))
    const history = draws.slice(0, 200)
    const nextId = history[0].id + 1
    // 请求级计量：每一次真正发出的大模型请求都会在 meter 里记一行
    const meter = createMeter({ kind: 'workflow', game: 'kl8', issue: nextId, play: k })

    try {
      sqlRef = getSql()
      await ensureTables(sqlRef)
    } catch (e) {
      console.warn('ai-deep: 数据库不可用，跳过共享缓存', e.message)
      sqlRef = null
    }

    if (sqlRef) {
      const read = async () => {
        const rows = await sqlRef`
          SELECT status, device_id, result, created_at
          FROM kl8_ai_deep_runs
          WHERE draw_id = ${nextId} AND play = ${k}`
        return rows[0]
      }
      let row = await read()
      // 卡在 running 超过 5 分钟视为失败，允许重新领取
      if (row && row.status === 'running' && Date.now() - new Date(row.created_at).getTime() > 5 * 60 * 1000) {
        await sqlRef`DELETE FROM kl8_ai_deep_runs WHERE draw_id = ${nextId} AND play = ${k}`
        row = undefined
      }
      // 旧版结果（结构不符，或号码数与当前玩法不一致）直接重算
      if (
        row &&
        row.status === 'done' &&
        row.result &&
        (row.result.schema !== SCHEMA ||
          !Array.isArray(row.result.final10) ||
          row.result.final10.length !== k)
      ) {
        await sqlRef`DELETE FROM kl8_ai_deep_runs WHERE draw_id = ${nextId} AND play = ${k}`
        row = undefined
      }
      if (row) {
        if (row.status === 'done' && row.result) {
          return res.status(200).json({
            cached: true,
            owner: row.device_id,
            cachedAt: row.created_at,
            ...row.result,
            newRequests: 0,
            callStats: cachedCallStats(row.result),
          })
        }
        return res.status(409).json({
          error: '本期已有用户正在分析，请稍后刷新查看结果',
          running: true,
          owner: row.device_id,
        })
      }
      const claim = await sqlRef`
        INSERT INTO kl8_ai_deep_runs (draw_id, play, status, device_id)
        VALUES (${nextId}, ${k}, 'running', ${maskId(deviceId)})
        ON CONFLICT (draw_id, play) DO NOTHING
        RETURNING draw_id`
      if (!claim.length) {
        const again = await read()
        if (again?.status === 'done' && again.result) {
          return res.status(200).json({
            cached: true,
            owner: again.device_id,
            cachedAt: again.created_at,
            ...again.result,
            newRequests: 0,
            callStats: cachedCallStats(again.result),
          })
        }
        return res.status(409).json({
          error: '本期已有用户正在分析，请稍后刷新查看结果',
          running: true,
          owner: again?.device_id,
        })
      }
      claimedKey = { drawId: nextId, play: k }
    }

    // 读服务端学习状态（冷启动/读失败回退硬编码常量）；不读取任何往期 AI 生成内容
    let learnedKl8 = null
    try {
      const st = await loadLearning(sqlRef, 'kl8')
      if (st && !st.coldStart) learnedKl8 = st
    } catch (e) {
      console.warn('ai-deep: 读取学习状态失败，使用默认权重：', e.message)
    }
    const modelW =
      learnedKl8?.model?.weights?.length === MODELS.length
        ? learnedKl8.model.weights
        : MODELS.map((m) => m.weight)
    const tempW =
      learnedKl8?.temp?.weights?.length === TEMPS.length
        ? learnedKl8.temp.weights
        : TEMPS.map(() => 1)
    const mixW =
      learnedKl8?.mix?.weights?.length === 2 ? learnedKl8.mix.weights : [0.55, 0.45]
    const weightFor = (m, t) => modelW[MODELS.indexOf(m)] * tempW[TEMPS.indexOf(t)]

    const v7 = v7Recommend(history, { play: k, nextId })
    if (!v7) {
      if (sqlRef && claimedKey) {
        await sqlRef`DELETE FROM kl8_ai_deep_runs WHERE draw_id = ${claimedKey.drawId} AND play = ${claimedKey.play}`
      }
      return res.status(400).json({ error: '历史数据不足，无法生成推荐池' })
    }
    const calib = kl8Calibration(history, 300)
    const bt = walkForward(history, { periods: 60, play: k })
    const context = buildContext(history, k, v7, calib, bt)
    const poolSet = new Set(v7.pool.map((x) => x.n))

    const llm = await resolveLlmSettings()
    const system1 = `${GAME_PROMPTS.kl8}

【本软件本轮任务】你是快乐8（80 选 20）数据分析助手，正在为第 ${nextId} 期做一次独立分析。
${schemaPrompt(k)}`
    const messages1 = [
      { role: 'system', content: system1 },
      { role: 'user', content: context },
    ]

    // 第一轮：3 模型 × 3 温度 = 9 次独立分析，全部并行
    const round1Tasks = []
    for (const m of MODELS) {
      for (const t of TEMPS) {
        round1Tasks.push(
          askOnce(meter, llm, m.id, withRole(messages1, m), t, { stage: 'round1' }).then((obj) =>
            obj ? { model: m, obj, temp: t } : null,
          ),
        )
      }
    }
    const round1Raw = await Promise.all(round1Tasks)
    const round1 = round1Raw
      .filter(Boolean)
      .map(({ model, obj, temp }) => {
        const all = [...new Set(obj.picks.map(Number))]
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= BALL_MAX)
          .slice(0, k)
        // 有效性仍以「池内号够数」为准，防止模型完全无视候选池；池外号保留下来供补号计票
        return all.filter((n) => poolSet.has(n)).length >= Math.min(k, 3)
          ? { model, obj, picks: all, temp, weight: weightFor(model, temp) }
          : null
      })
      .filter(Boolean)
    if (!round1.length) {
      const failedStats = meter.summary()
      return res.status(502).json({
        error: '第一轮 9 次分析均未返回有效号码，请稍后重试',
        // 首轮全失败：只统计真正发出并失败/解析失败的请求，不计未执行的后续步骤
        calls: failedStats.requests,
        callStats: failedStats,
      })
    }

    // 第一轮共识（按模型×温度学习权重计票）
    const vote1 = {}
    round1.forEach(({ picks, weight }) => picks.forEach((n) => (vote1[n] = (vote1[n] || 0) + weight)))
    const consensus1 = Object.entries(vote1)
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.min(20, k * 2))
      .map(([n]) => Number(n))
      .sort((a, b) => a - b)
    const voteLines = round1
      .map(({ model, picks }) => `${model.label}：${picks.map(pad).join(' ')}`)
      .join('\n')

    // 第二轮：每个模型复核第一轮共识 + 回测，重新给最终号码
    const system2 = `${GAME_PROMPTS.kl8}

【本软件第二轮任务】现在是第二轮复核。第一轮已有多模型独立给号（下方列出）。
你的任务：对照第一轮共识与样本外回测结果，重新给出最终 ${k} 个号码；若认为共识票数虚高或结构失衡可以换号，但必须说明理由。
${schemaPrompt(k)}`
    const messages2 = [
      { role: 'system', content: system2 },
      {
        role: 'user',
        content: [
          context,
          '',
          `第一轮各模型给号：`,
          voteLines,
          `第一轮共识（票数前列）：${consensus1.map(pad).join(' ')}`,
          '',
          `请给出你的最终 ${k} 个号码。`,
        ].join('\n'),
      },
    ]
    const round2Raw = await Promise.all(
      MODELS.map((m) =>
        askOnce(meter, llm, m.id, withRole(messages2, m), 0.5, { stage: 'round2' }).then((obj) =>
          obj ? { model: m, obj } : null,
        ),
      ),
    )
    const round2 = round2Raw
      .filter(Boolean)
      .map(({ model, obj }) => {
        const all = [...new Set(obj.picks.map(Number))]
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= BALL_MAX)
          .slice(0, k)
        return all.filter((n) => poolSet.has(n)).length >= Math.min(k, 3)
          ? { model, obj, picks: all }
          : null
      })
      .filter(Boolean)

    // 合并计票：第二轮按学习到的模型权重 ×1.5
    const voteMap = { ...vote1 }
    round2.forEach(({ model, picks }) => {
      const w = modelW[MODELS.indexOf(model)] * ROUND2_WEIGHT
      picks.forEach((n) => (voteMap[n] = (voteMap[n] || 0) + w))
    })

    const finalPicks = aggregate(v7.pool, voteMap, k)
    const votes = finalPicks
      .map((n) => ({
        n,
        score: +(voteMap[n] || 0).toFixed(1),
        hits: round1.filter((x) => x.picks.includes(n)).length + round2.filter((x) => x.picks.includes(n)).length,
      }))
      .sort((a, b) => b.score - a.score)

    const best =
      [...round2, ...round1].sort(
        (a, b) =>
          b.picks.filter((n) => finalPicks.includes(n)).length -
          a.picks.filter((n) => finalPicks.includes(n)).length,
      )[0] || round1[0]

    const stats = kl8PlayStats(k)
    const hitsMap = {}
    for (const { picks } of [...round1, ...round2]) {
      for (const n of picks) hitsMap[n] = (hitsMap[n] || 0) + 1
    }
    // ---- 池外补号计票：同一池外号至少被 2 个模型选中，才允许在额度内补进终选 ----
    const slackLimit = slackOf('kl8')
    const outVotes = new Map()
    const countOut = (picks, modelId, w) => {
      picks
        .filter((n) => !poolSet.has(n))
        .forEach((n) => {
          const cur = outVotes.get(n) || { score: 0, models: new Set() }
          cur.score += w
          cur.models.add(modelId)
          outVotes.set(n, cur)
        })
    }
    round1.forEach(({ model, picks, weight }) => countOut(picks, model.id, weight))
    round2.forEach(({ model, picks }) =>
      countOut(picks, model.id, modelW[MODELS.indexOf(model)] * ROUND2_WEIGHT),
    )
    const slackCandidates = [...outVotes.entries()]
      .filter(([, v]) => v.models.size >= 2)
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, slackLimit)
      .map(([n]) => Number(n))
    // 第二次收敛：按目标玩法收敛到 k 个，另出一份 20 码候选供终审
    const ten = finalize10(v7.pool, voteMap, hitsMap, k, mixW)
    const wide = finalize10(v7.pool, voteMap, hitsMap, Math.max(20, k), mixW)
    // 算法池为主：池外补号只在额度内插到最前，额度外一律回退池内
    const tenSlack = applySlack(
      [...slackCandidates, ...ten.map((x) => x.n)],
      [...poolSet],
      slackLimit,
      k,
    )

    // 第三次：把 20 码算法候选交给 AI 终审，让它自己决定最终 k 码（失败则回退算法结果）
    const candLine = wide.map((x) => `${pad(x.n)}(算法${x.algo}/票${x.ai})`).join(' ')
    // JSON 示例必须给具体数字：用“号码”占位时模型会把字符串原样写回，导致解析后被全部过滤
    const demoPicks = Array.from({ length: k }, (_, i) => i + 1).join(',')
    const messages3 = [
      {
        role: 'system',
        content:
          '你是快乐8研究助手，现在做第 13 步终审。候选号已按「底层算法评分 × 12 轮模型投票」排好序。' +
          `任务：从这 ${wide.length} 个候选里挑出正好 ${k} 个（可以放弃算法排名靠后的号；若确有候选池漏掉的关键号，最多补 ${slackLimit} 个 1-80 内的池外号）。` +
          '只输出一行 JSON，不要代码块、不要逐号理由、不要任何解释：' +
          `{"picks":[${demoPicks}],"summary":"60 字内"}。` +
          `picks 必须正好 ${k} 个、不重复；不要承诺中奖。`,
      },
      {
        role: 'user',
        content: [context, '', `终审候选（算法分/票分）：${candLine}`, '', `请给出终审的 ${k} 个号码。`].join('\n'),
      },
    ]
    // 回退口径保持纯算法融合：只有 AI 终审真正返回号码时才可能带池外补号
    let finalTen = ten.map((x) => x.n)
    let outOfPool = []
    let finalTenSource = 'algo'
    let finalTenNote = ''
    try {
      // 终审用小模型即可（opus 在“只输出一行 JSON”上反而容易夹带解释，导致解析失败）
      const judgeModel = KL8_JUDGE_MODEL
      let judge = null
      let judgeRaw = ''
      for (let attempt = 0; attempt < 2 && !judge; attempt++) {
        const r = await meter.request({
          stage: 'judge',
          model: judgeModel,
          settings: llm,
          messages: messages3,
          maxTokens: 900,
          temperature: attempt ? 0.1 : 0.3,
          attempt,
          parse: (text) => {
            const obj = extractJson(text)
            return obj && Array.isArray(obj.picks) ? obj : null
          },
        })
        if (r.ok && r.parsed) judge = r.parsed
        else if (!r.ok) judgeRaw = r.error
        else judgeRaw = r.text
        if (r.configError) break
      }
      if (!judge) console.error('[ai-deep] 终审返回无法解析：', String(judgeRaw).slice(0, 300))
      const judgeAll = [...new Set((judge?.picks || []).map(Number))].filter(
        (n) => Number.isInteger(n) && n >= 1 && n <= BALL_MAX,
      )
      if (judgeAll.length) {
        // 终审不足 k 个时按算法融合顺序补齐；池外补号总量统一由 applySlack 控制在额度内
        const ordered = [...judgeAll, ...tenSlack.picks.filter((n) => !judgeAll.includes(n))]
        const merged = applySlack(ordered, [...poolSet], slackLimit, k)
        finalTen = [...merged.picks].sort((a, b) => a - b)
        outOfPool = merged.outOfPool
        finalTenSource = 'ai'
        const inPoolPicked = merged.picks.filter((n) => poolSet.has(n)).length
        const parts = [`AI 终审给出 ${inPoolPicked} 个池内号`]
        if (merged.outOfPool.length) parts.push(`${merged.outOfPool.length} 个池外补号`)
        if (k - merged.picks.length > 0) parts.push(`其余 ${k - merged.picks.length} 个按算法融合顺序补齐`)
        finalTenNote =
          inPoolPicked === k && !merged.outOfPool.length
            ? String(judge.summary || '').slice(0, 200)
            : parts.join('，')
      } else {
        finalTenNote = '终审未给出有效号码，已采用算法融合结果'
      }
    } catch (e) {
      finalTenNote = `终审调用失败（${e.message || e}），已回退到算法融合结果`
    }
    // 池外补号必须显式标注，不允许静默混入
    if (outOfPool.length) {
      finalTenNote = [finalTenNote, slackNote(outOfPool)].filter(Boolean).join('；')
    }

    // ---- 程序概率校验 + 独立复核（只核验与解释，不改动模型票面）----
    const auditPool = [...poolSet].sort((a, b) => a - b)
    const finalSummary = String(best?.obj?.review || '算法融合终选').slice(0, 60) || '算法融合终选'
    const audit = verify(
      { game: 'kl8', issue: String(nextId), play: k, pool: auditPool, stage: 'final' },
      { picks: finalTen, summary: finalSummary },
    )
    const probabilities = kl8Rates(k)
    let reviewAudit = null
    try {
      const r = await meter.request({
        stage: 'review',
        model: KL8_REVIEW_MODEL,
        settings: llm,
        messages: [
          { role: 'system', content: REVIEW_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({
              game: 'kl8',
              issue: String(nextId),
              play: k,
              pool: auditPool,
              previous: { picks: finalTen, summary: finalSummary },
              audit,
            }),
          },
        ],
        maxTokens: 700,
        temperature: 0,
      })
      if (!r.ok) throw new Error(r.error)
      reviewAudit = parseReview(r.text)
    } catch (e) {
      reviewAudit = { verdict: 'NEED_DATA', errors: [], note: `复核调用失败：${String(e.message || e).slice(0, 40)}` }
    }
    // 实际请求次数（首轮 9 + 复核 3 + 终审 1 + 独立复核 1 = 14；重试另行计入）
    const callStats = meter.summary()

    const payload = {
      mode: 'deep',
      schema: SCHEMA,
      promptVersion: PROMPT_VERSION,
      audit,
      reviewAudit,
      probabilities,
      confidenceLabel: '未验证预测优势',
      nextId,
      play: k,
      models: MODELS.map((m) => m.id),
      // calls 为本次实际发出的请求次数（保留数字，兼容既有调用方）；明细见 callStats
      calls: callStats.requests,
      callStats,
      round1: round1.length,
      round2: round2.length,
      elapsedMs: Date.now() - started,
      finalPicks,
      final10: finalTen,
      final10Source: finalTenSource,
      final10Note: finalTenNote,
      // 池外补号（仅 AI 判断，无算法依据）：额度由 poolSlack.js 统一给出，不改变中奖概率
      outOfPool,
      poolSlackLimit: slackLimit,
      algo10: ten.map((x) => x.n),
      final10Detail: finalTen
        .map((n) => {
          const w = wide.find((x) => x.n === n)
          if (w) return { n, ai: w.ai, algo: w.algo, total: Math.round(w.total * 100), hits: w.hits }
          return { n, ai: Math.round((voteMap[n] ? 1 : 0) * 100), algo: 0, total: 0, hits: hitsMap[n] || 0, outOfPool: true }
        }),
      votes,
      report: {
        confidence: best?.obj?.confidence || '低',
        key_points: Array.isArray(best?.obj?.key_points) ? best.obj.key_points.slice(0, 6) : [],
        risks: Array.isArray(best?.obj?.risks) ? best.obj.risks.slice(0, 4) : [],
        review: best?.obj?.review || '',
      },
      round1Picks: round1.map(({ model, temp, weight, picks }) => ({
        modelId: model.id,
        model: model.label,
        temp,
        weight: +weight.toFixed(4),
        picks,
      })),
      round2Picks: round2.map(({ model, picks }) => ({ model: model.label, picks })),
      learned: {
        mix: mixW.map((v) => +v.toFixed(4)),
        modelW: modelW.map((v) => +v.toFixed(4)),
        tempW: tempW.map((v) => +v.toFixed(4)),
      },
      backtest: bt,
      v7: {
        picks: v7.picks,
        primaryWindow: v7.primaryWindow,
        pool: v7.pool.map((x) => x.n),
      },
      calibration: calib
        ? {
            diff: +calib.diff.toFixed(6),
            logLossDyn: +calib.logLossDyn.toFixed(6),
            logLossBase: +calib.logLossBase.toFixed(6),
          }
        : null,
      stats: {
        label: KL8_PLAY_LABEL[k] || `选${k}`,
        ev: +stats.ev.toFixed(3),
        returnRate: +(stats.returnRate * 100).toFixed(2),
        firstPrize: Math.round(comb(BALL_MAX, k) / comb(20, k)),
      },
    }

    if (sqlRef && claimedKey) {
      await sqlRef`
        UPDATE kl8_ai_deep_runs
        SET status = 'done', result = ${JSON.stringify(payload)}::jsonb, updated_at = now()
        WHERE draw_id = ${claimedKey.drawId} AND play = ${claimedKey.play}`
    }

    // 本期站内 Agent 多轮终选 10 码写入学习预测表（draw_id=目标期号，次日由 daily-push 打分）
    try {
      if (sqlRef) {
        // 第五阶段：终选之外，把每个模型自己的号码也记录下来，开奖后按模型核对真实表现
        const byModel = new Map()
        for (const r of round1) {
          const id = r.model.id
          if (!byModel.has(id)) byModel.set(id, r.picks)
        }
        const rowsToStore = [{ source: 'ai:site', picks: finalTen, play: k }]
        for (const [id, picks] of byModel) {
          if (Array.isArray(picks) && picks.length)
            rowsToStore.push({
              source: `ai:model:${id}`,
              picks,
              play: k,
              // 留存口径：这是首轮该模型「第一次有效输出」的那次温度结果，不是三轮完整表现
              meta: { round: 1, recordedTemp: round1.find((r) => r.model.id === id)?.temp ?? null, schema: SCHEMA },
            })
        }
        await persistPredictions(sqlRef, 'kl8', nextId, rowsToStore, {
          play: k,
          snapshotVersion: `workflow-v${SCHEMA}`,
          meta: { at: new Date().toISOString(), schema: SCHEMA, promptVersion: PROMPT_VERSION, play: k },
        })
      }
    } catch (e) {
      console.warn('ai-deep: 写入学习预测失败：', e.message)
    }

    return res.status(200).json({ ...payload, cached: false, owner: maskId(deviceId) })
  } catch (e) {
    console.error('ai-deep error:', e)
    if (sqlRef && claimedKey) {
      try {
        await sqlRef`DELETE FROM kl8_ai_deep_runs WHERE draw_id = ${claimedKey.drawId} AND play = ${claimedKey.play} AND status = 'running'`
      } catch {
        /* 清理失败不阻塞报错 */
      }
    }
    return res.status(500).json({ error: e.message || 'Agent 多轮分析失败' })
  }
}
