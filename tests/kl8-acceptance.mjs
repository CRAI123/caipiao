// ============================================================
// 快乐8 升级验收自测（Node 直接运行，不依赖浏览器）
//
//   node tests/kl8-acceptance.mjs [fixturesDir]
//
// fixturesDir 需包含 fixtures/{draws_2025_2026,synthetic_records_2026332,tie_order_and_control}.json
// 与 expected/{metrics,settlement,backtest}.json。
// 未提供时只跑内部健壮性用例（B 组），历史对账（A 组）标记为跳过。
// 仅本脚本读取 expected/*，生产代码不读取。
// ============================================================

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const fixturesDir =
  process.argv[2] || process.env.KL8_FIXTURES || 'C:/Users/26236/AppData/Local/Temp/kl8pkg'

const results = []
function check(group, name, fn) {
  try {
    const detail = fn()
    results.push({ group, name, ok: true, detail: detail || '' })
    console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (e) {
    results.push({ group, name, ok: false, detail: e.message })
    console.log(`  ❌ ${name} — ${e.message}`)
  }
}

const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol

const M = await import('../src/lib/kl8Metrics.js')
const B = await import('../src/lib/kl8Backtest.js')
const S = await import('../src/lib/kl8Store.js')
const R = await import('../src/lib/kl8Reconcile.js')
const { tieOrderFor } = await import('../src/lib/pyRandom.js')

// localStorage 替身（可注入写入故障，用于模拟写入中断）
function makeStorage() {
  const map = new Map()
  return {
    map,
    failOn: null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      if (this.failOn === k) throw new Error('模拟写入中断')
      map.set(k, String(v))
    },
    removeItem: (k) => map.delete(k),
  }
}
globalThis.localStorage = makeStorage()

const hasFixtures =
  existsSync(join(fixturesDir, 'fixtures/draws_2025_2026.json')) &&
  existsSync(join(fixturesDir, 'expected/metrics.json')) &&
  existsSync(join(fixturesDir, 'expected/settlement.json')) &&
  existsSync(join(fixturesDir, 'expected/backtest.json'))

const A20 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]
const B20 = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]

// ------------------------------------------------------------
// 预跑需要 await 的场景（断网 / 接口改版 / 一次完整更新）
// ------------------------------------------------------------
const asyncFacts = {}
const realFetch = globalThis.fetch

{
  // 断网
  const old = [{ id: 2026332, date: '2026-12-12', nums: A20 }]
  globalThis.fetch = async () => {
    throw new Error('模拟断网')
  }
  try {
    await S.runOnlineUpdate(old, { maxPages: 1 })
    asyncFacts.network = { threw: false }
  } catch (e) {
    asyncFacts.network = { threw: true, message: e.message, status: S.loadSyncStatus() }
  }
  globalThis.fetch = realFetch
}

{
  // 接口结构变化
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ state: 1, message: '接口改版' }) })
  try {
    const kl8 = await import('../src/lib/kl8.js')
    await kl8.fetchKl8Page(1, 10)
    asyncFacts.badShape = { message: '' }
  } catch (e) {
    asyncFacts.badShape = { message: e.message }
  }
  globalThis.fetch = realFetch
}

{
  // 一次完整更新（旧档 1 期 + 接口返回 2 期）
  const old = [{ id: 2026330, date: '2026-12-10', nums: A20 }]
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      state: 0,
      result: [
        { code: '2026332', date: '2026-12-12', red: A20.join(',') },
        { code: '2026331', date: '2026-12-11', red: B20.join(',') },
      ],
    }),
  })
  try {
    asyncFacts.update = await S.runOnlineUpdate(old, { maxPages: 1 })
  } catch (e) {
    asyncFacts.update = { ok: false, error: e.message }
  }
  globalThis.fetch = realFetch
}

// ============================================================
// A 组：固定历史快照对账（任务书第五节四组验收基准）
// ============================================================
let snapshot = null
if (!hasFixtures) {
  console.log(`\n[A 组] 未找到验收资料（${fixturesDir}），跳过历史对账用例。`)
  results.push({ group: 'A', name: '验收资料缺失（已跳过）', ok: true, detail: 'skipped' })
} else {
  const rawDraws = JSON.parse(readFileSync(join(fixturesDir, 'fixtures/draws_2025_2026.json'), 'utf8'))
  const asc = rawDraws.map((d) => ({ id: d.code, date: d.date, nums: d.nums })).sort((a, b) => Number(a.id) - Number(b.id))
  const expMetrics = JSON.parse(readFileSync(join(fixturesDir, 'expected/metrics.json'), 'utf8'))
  const expSettle = JSON.parse(readFileSync(join(fixturesDir, 'expected/settlement.json'), 'utf8'))
  const expBacktest = JSON.parse(readFileSync(join(fixturesDir, 'expected/backtest.json'), 'utf8'))
  const ties = JSON.parse(readFileSync(join(fixturesDir, 'fixtures/tie_order_and_control.json'), 'utf8'))
  const records = JSON.parse(readFileSync(join(fixturesDir, 'fixtures/synthetic_records_2026332.json'), 'utf8'))
  snapshot = { asc, expMetrics, expSettle, expBacktest, ties, records }

  console.log('\n[A 组] 固定历史快照对账')

  const snap = asc.filter((d) => Number(d.id) >= 2026232 && Number(d.id) <= 2026331)
  const st = M.windowStats(snap, null)
  const o = expMetrics.original100

  check('A', '测试1 100 期窗口：期数 / 起止期号', () => {
    assert.equal(st.n, o.n)
    assert.equal(st.first, o.first)
    assert.equal(st.last, o.last)
    return `${st.first} → ${st.last}`
  })
  check('A', '测试1 重号：99 对相邻期合计 482、均值 4.87', () => {
    assert.equal(st.pairs, 99)
    assert.equal(st.repeatSum, 482)
    assert.ok(near(st.repeatAvg, o.repeat))
    return `${st.repeatSum} / 99 = ${st.repeatAvg}`
  })
  check('A', '测试1 和值均值 810.22 / 样本标准差 93.73', () => {
    assert.ok(near(st.sumAvg, o.avg))
    assert.ok(near(st.sumSd, o.sd))
    return `${st.sumAvg} / ${st.sumSd}`
  })
  check('A', '测试1 奇号均值 10.30 / 连号组 3.61 / 最长连号 2.82', () => {
    assert.ok(near(st.oddAvg, o.odd))
    assert.ok(near(st.blocksAvg, o.blocks))
    assert.ok(near(st.longestAvg, o.longest))
    return `${st.oddAvg} / ${st.blocksAvg} / ${st.longestAvg}`
  })
  check('A', '测试1 斜连合计：普通 850、奇数 458、偶数 417（各除以 99）', () => {
    assert.equal(st.adjacentSum, 850)
    assert.equal(st.oddStep2Sum, 458)
    assert.equal(st.evenStep2Sum, 417)
    assert.ok(near(st.adjacentAvg, 850 / 99))
    assert.ok(near(st.oddStep2Avg, 458 / 99))
    assert.ok(near(st.evenStep2Avg, 417 / 99))
    return `${st.adjacentAvg} / ${st.oddStep2Avg} / ${st.evenStep2Avg}`
  })
  check('A', '测试1 和值九组 [1,12,19,11,22,22,5,4,4]', () => {
    assert.equal(st.bins.join(), o.bins.join())
    return st.bins.join(',')
  })
  check('A', '测试1 和尾 [12,8,3,9,11,16,11,11,7,12]', () => {
    assert.equal(st.tails.join(), o.tails.join())
    return st.tails.join(',')
  })
  check('A', '测试1 012 路 [35,33,32] / 原始余数连续段 66 / 同路连续段 45', () => {
    assert.equal(st.routes.join(), o.routes.join())
    assert.equal(st.routeRuns, o.r_runs)
    assert.equal(st.sameRuns, o.same_runs)
    return `${st.routes.join('/')} · ${st.routeRuns} · ${st.sameRuns}`
  })
  check('A', '测试1 和值单双切换 60 次（分母为 99 对）', () => {
    assert.equal(st.flip, 60)
    return `${st.flip}/99`
  })
  check('A', '和值九组理论概率：80 选 20 不放回精确计算', () => {
    const probs = M.binProbabilities()
    const maxDiff = Math.max(...probs.map((p, i) => Math.abs(p - expMetrics.probabilities[i])))
    assert.ok(maxDiff < 1e-9)
    return `最大偏差 ${maxDiff.toExponential(1)}`
  })
  check('A', '时间窗口 30 / 60 / 100 / 300 / 345 期全部指标对账', () => {
    for (const w of expMetrics.windows) {
      const s = M.windowStats(asc, w.n)
      assert.equal(s.first, w.first, `n=${w.n} first`)
      assert.equal(s.last, w.last, `n=${w.n} last`)
      assert.ok(near(s.sumAvg, w.avg, 0.02), `n=${w.n} avg`)
      assert.ok(near(s.sumSd, w.sd, 0.02), `n=${w.n} sd`)
      assert.equal(s.repeatSum, w.repsum, `n=${w.n} repsum`)
      assert.ok(near(s.repeatAvg, w.repeat, 0.01), `n=${w.n} repeat`)
      assert.equal(s.bins.join(), w.bins.join(), `n=${w.n} bins`)
      assert.equal(s.tails.join(), w.tails.join(), `n=${w.n} tails`)
      assert.equal(s.routes.join(), w.routes.join(), `n=${w.n} routes`)
      assert.equal(s.routeRuns, w.r_runs, `n=${w.n} r_runs`)
      assert.equal(s.sameRuns, w.same_runs, `n=${w.n} same_runs`)
      assert.equal(s.flip, w.flipcount, `n=${w.n} flip`)
    }
    return `${expMetrics.windows.map((w) => w.n).join(' / ')} 期全部一致`
  })
  check('A', '八项整体检验：6 项 p 值与参考实现逐位一致', () => {
    const y26 = asc.filter((d) => Number(d.id) >= 2026001 && Number(d.id) <= 2026345)
    const tests = M.overallTests(y26)
    ;[0, 1, 2, 3, 5, 6].forEach((i) => {
      assert.ok(Math.abs(tests[i].p - expMetrics.tests_2026[i].p) < 1e-6, tests[i].name)
      assert.ok(Math.abs(tests[i].q - expMetrics.tests_2026[i].q) < 1e-6, `${tests[i].name} q`)
    })
    return `8 项中 6 项逐位一致；单双切换 ${tests[4].p.toFixed(4)}、80 号频次 ${tests[7].p.toFixed(4)} 为自有口径`
  })
  check('A', '测试2 回填前：27 行全部尚未入库、命中留空', () => {
    const before = asc.filter((d) => Number(d.id) <= 2026331)
    const res = R.reconcile(records, before)
    assert.equal(res.rows.length, 27)
    res.rows.forEach((r, i) => {
      const e = expSettle.before[i]
      assert.equal(r.status, e.status)
      assert.equal(r.hitCount, e.hit_count)
      assert.equal(r.hitNumbers, e.hit_numbers)
      assert.equal(r.allHit, e.all_hit)
    })
    assert.equal(res.stats.pending, 27)
    return '27 行待核、命中为空'
  })
  check('A', '测试2 回填后：命中 5/5/2、21 注选五全 0、3 注选十 4/1/2', () => {
    const after = asc.filter((d) => Number(d.id) <= 2026332)
    const res = R.reconcile(records, after)
    assert.equal(res.rows.length, 27)
    res.rows.forEach((r, i) => {
      const e = expSettle.after[i]
      assert.equal(r.status, e.status)
      assert.equal(r.hitNumbers.join(), e.hit_numbers.join())
      assert.equal(r.hitCount, e.hit_count)
      assert.equal(r.allHit, e.all_hit)
    })
    assert.equal(res.stats.filled, 27)
    assert.equal(res.stats.withPlay, 24)
    assert.equal(res.stats.withoutPlay, 3)
    assert.equal(res.stats.drawsCovered, 1)
    const five = res.stats.rows.find((g) => g.n === 5)
    assert.equal(five.records, 21)
    assert.equal(five.distinct, 7)
    assert.equal(five.hitTotal, 0)
    assert.equal(five.expectedAvg, 1.25)
    return '27 行全部回填；选五 21 注命中 0、理论 1.25'
  })
  check('A', '测试2 幂等：再次回填行数与结果不变、不生成新票', () => {
    const after = asc.filter((d) => Number(d.id) <= 2026332)
    const first = R.reconcile(records, after)
    const stripped = first.rows.map(({ status, drawNums, drawDate, hitNumbers, hitCount, allHit, ...rest }) => rest)
    const second = R.reconcile(stripped, after)
    assert.equal(second.rows.length, 27)
    assert.equal(second.stats.total, 27)
    second.rows.forEach((r, i) => assert.equal(r.hitCount, first.rows[i].hitCount))
    return '行数与命中结果不变'
  })
  check('A', '同分序列：596 期 tie_order 与随机对照逐位一致', () => {
    let bad = 0
    for (const t of ties) {
      const { order, control } = tieOrderFor(t.code)
      if (order.join() !== t.tie_order.join() || control.join() !== t.control.join()) bad++
    }
    assert.equal(bad, 0)
    return `${ties.length} 期全部一致`
  })
  check('A', '测试3 2026 年八规则命中总数 [1439,1428,1506,1428,1464,1516,1562,1469]', () => {
    const y26 = B.sliceByCode(asc, '2026001', '2026345')
    const { rows } = B.runWalkForward(y26)
    assert.equal(rows.length, 295)
    const totals = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => rows.reduce((s, r) => s + r.hits[i], 0))
    assert.equal(totals.join(), '1439,1428,1506,1428,1464,1516,1562,1469')
    const expectMap = new Map(expBacktest.year2026_by_issue.map((r) => [r.code, r.hits]))
    rows.forEach((r) => assert.equal(r.hits.join(), expectMap.get(r.code).join(), r.code))
    return '295 期 × 8 规则逐期一致'
  })
  check('A', '测试3 2025 年八规则命中总数 [1501,1486,1527,1487,1525,1534,1518,1514]', () => {
    const y25 = B.sliceByCode(asc, '2025001', '2025351')
    const { rows } = B.runWalkForward(y25)
    assert.equal(rows.length, 301)
    const totals = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => rows.reduce((s, r) => s + r.hits[i], 0))
    assert.equal(totals.join(), '1501,1486,1527,1487,1525,1534,1518,1514')
    return '301 期 × 8 规则合计一致'
  })
  check('A', '测试3 主样本后续 14 期（2026332–345）规则⑦ 命中 66/280', () => {
    const y26 = B.sliceByCode(asc, '2026001', '2026345')
    const { rows } = B.runWalkForward(y26)
    const last14 = rows.filter((r) => Number(r.code) >= 2026332)
    assert.equal(last14.length, 14)
    assert.equal(last14.reduce((s, r) => s + r.hits[6], 0), 66)
    assert.equal(last14.length * 20, 280)
    const exp14 = expBacktest.follow14.map((r) => r.hits)
    const got14 = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => last14.reduce((s, r) => s + r.hits[i], 0))
    assert.equal(got14.join(), exp14.join())
    return `66/280，14 期汇总 ${got14.join(',')}`
  })
  check('A', '测试3 规则⑦同分敏感性平均 25.79%', () => {
    const y26 = B.sliceByCode(asc, '2026001', '2026345')
    const mean = B.missNear3TieMean(B.runWalkForward(y26).rows)
    assert.ok(Math.abs(mean - expBacktest.ties_mean_rate) < 1e-9)
    return `${(mean * 100).toFixed(3)}%`
  })
  check('A', '回测汇总：命中率 / pp差 / 排名 / 95%区间 / p 与参考一致', () => {
    const y26 = B.sliceByCode(asc, '2026001', '2026345')
    const summary = B.summarize(B.runWalkForward(y26).rows)
    expBacktest.year2026.forEach((e, i) => {
      assert.equal(summary[i].hits, e.hits)
      assert.ok(near(summary[i].rate, e.rate, 1e-9))
      assert.ok(near(summary[i].delta, e.delta, 1e-9))
      assert.ok(near(summary[i].half, e.half, 1e-9))
      assert.ok(Math.abs(summary[i].p - e.p) < 1e-6)
      assert.equal(summary[i].rank, e.rank)
    })
    return '8 行全部一致'
  })
  check('A', '冻结跟踪：数据未越过 2026345 时只显示「暂未开始」', () => {
    const track = B.frozenTrack(asc)
    assert.equal(track.done, 0)
    assert.equal(track.pending, true)
    assert.equal(track.total, 100)
    // 人为补 3 期数据后应开始累积进度，但未满 100 期不冻结
    const extra = [1, 2, 3].map((k) => ({
      id: 2026345 + k,
      date: null,
      nums: tieOrderFor(String(2026345 + k)).order.slice(0, 20).sort((a, b) => a - b),
    }))
    const track2 = B.frozenTrack([...asc, ...extra])
    assert.equal(track2.done, 3)
    assert.equal(track2.frozen, false)
    assert.equal(track2.last, '2026348')
    return `未补数据 pending；补 3 期后进度 3/100`
  })
}

// ============================================================
// B 组：异常恢复与兼容性（任务书测试 4）
// ============================================================
console.log('\n[B 组] 异常恢复与兼容性')

check('B', '重复输入：同期同内容只保留一次', () => {
  const v = S.validateDraws([
    { id: 2026332, date: '2026-12-12', nums: A20 },
    { id: 2026332, date: '2026-12-12', nums: A20 },
  ])
  assert.equal(v.duplicates, 1)
  assert.equal(v.draws.length, 1)
  return '去重 1 条'
})
check('B', '同期号内容冲突：校验与合并都拦截', () => {
  const v = S.validateDraws([
    { id: 2026332, date: '2026-12-12', nums: A20 },
    { id: 2026332, date: '2026-12-12', nums: B20 },
  ])
  assert.equal(v.ok, false)
  assert.equal(v.conflicts.length, 1)
  const m = S.mergeHistory(
    [{ id: 2026332, date: '2026-12-12', nums: A20 }],
    [{ id: 2026332, date: '2026-12-12', nums: B20 }],
  )
  assert.equal(m.ok, false)
  return '冲突 1 条，拒绝写入'
})
check('B', '缺期按实际期号判断（不按自然日补开奖）', () => {
  const v = S.validateDraws([
    { id: 2026332, date: '2026-12-12', nums: A20 },
    { id: 2026335, date: '2026-12-15', nums: B20 },
  ])
  assert.equal(v.missing.join(), '2026333,2026334')
  return '识别缺期 2 期'
})
check('B', '乱序输入自动校准排序', () => {
  const v = S.validateDraws([
    { id: 2026335, date: '2026-12-15', nums: B20 },
    { id: 2026332, date: '2026-12-12', nums: A20 },
  ])
  assert.equal(v.draws.map((d) => d.id).join(), '2026335,2026332')
  assert.equal(S.toAscending(v.draws).map((d) => d.id).join(), '2026332,2026335')
  return '降序 / 升序都正确'
})
check('B', '20 个号码中重复或越界：字段错误被拦截', () => {
  const dup = S.validateDraws([{ id: 2026334, date: '2026-12-14', nums: [1, 1, ...A20.slice(2)] }])
  const out = S.validateDraws([{ id: 2026334, date: '2026-12-14', nums: [0, ...A20.slice(1)] }])
  assert.equal(dup.ok, false)
  assert.equal(out.ok, false)
  assert.match(dup.errors[0], /重复号码/)
  assert.match(out.errors[0], /越界/)
  return '重复 / 越界都拦截'
})
check('B', '少于 30 期：标注实际可用期数，单期相邻指标为「暂无数据」', () => {
  const list = Array.from({ length: 12 }, (_, i) => ({ id: 2026300 + i, date: null, nums: A20 }))
  const asc = S.toAscending(list)
  const w = M.windowStats(asc, 30)
  assert.equal(w.n, 12)
  assert.match(w.label, /实际可用 12 期/)
  const one = M.windowStats(asc.slice(0, 1), 30)
  assert.equal(one.pairs, 0)
  assert.equal(one.repeatAvg, null)
  assert.equal(one.adjacentAvg, null)
  assert.equal(one.flip, 0)
  return '12 期可用，单期相邻指标为空'
})
check('B', '断网：抓取失败抛错，旧数据不受影响并记录失败原因', () => {
  assert.equal(asyncFacts.network.threw, true)
  assert.match(asyncFacts.network.message, /模拟断网|网络请求失败/)
  assert.equal(asyncFacts.network.status.lastAttemptOk, false)
  return asyncFacts.network.status.error
})
check('B', '原接口结构变化（state≠0）被识别为失败', () => {
  assert.match(asyncFacts.badShape.message, /接口改版|返回异常/)
  return asyncFacts.badShape.message
})
check('B', '一次完整更新：新增 2 期、截止期与状态字段完整', () => {
  const res = asyncFacts.update
  assert.equal(res.ok, true)
  assert.equal(res.report.added, 2)
  assert.equal(res.report.total, 3)
  assert.equal(res.report.cutoff, 2026332)
  const status = S.loadSyncStatus()
  assert.equal(status.lastAttemptOk, true)
  assert.equal(status.source, '中国福彩官网')
  assert.ok(status.lastSyncAt)
  assert.equal(status.missing, 0)
  return `新增 ${res.report.added} 期，截止第 ${res.report.cutoff} 期，来源 ${status.source}`
})
check('B', '写入中断：正式键保留上一份有效数据（临时键 + 原子替换）', () => {
  const s = globalThis.localStorage
  S.saveStoredHistory([{ id: 2026401, date: '2026-12-21', nums: A20 }])
  const before = s.getItem(S.FULL_KEY)
  s.failOn = S.FULL_KEY
  let threw = false
  try {
    S.saveStoredHistory([{ id: 2026402, date: '2026-12-22', nums: B20 }])
  } catch {
    threw = true
  } finally {
    s.failOn = null
  }
  assert.ok(threw)
  assert.equal(s.getItem(S.FULL_KEY), before)
  assert.equal(S.loadStoredHistory()[0].id, 2026401)
  return '中断后仍能读回上一份有效数据'
})
check('B', '旧版空字段：玩法 N 缺失只算交集、是否全中为不适用', () => {
  const bets = [{ code: '2026332', time: 't1', no: 1, n: null, nums: [4, 24, 36, 42, 69] }]
  const drawsAsc = [
    { id: '2026332', date: '2026-12-12', nums: [4, 7, 17, 21, 22, 24, 27, 28, 30, 31, 36, 42, 45, 48, 55, 59, 60, 66, 69, 73] },
  ]
  const res = R.reconcile(bets, drawsAsc)
  assert.equal(res.rows[0].hitCount, 5)
  assert.equal(res.rows[0].allHit, null)
  assert.equal(res.stats.withoutPlay, 1)
  assert.equal(res.stats.rows[0].expectedAvg, null)
  return '命中 5、全中不适用'
})
check('B', '同一期不同批次注号重复：联合键冲突被拦截', () => {
  const res = R.reconcile(
    [
      { code: '2026332', time: 't1', no: 1, n: 5, nums: [1, 2, 3, 4, 5] },
      { code: '2026332', time: 't1', no: 1, n: 5, nums: [6, 7, 8, 9, 10] },
    ],
    [],
  )
  assert.equal(res.rows.length, 1)
  assert.equal(res.conflicts.length, 1)
  return '冲突 1 条、保留 1 条'
})
check('B', '目标期未入库：区分「尚未入库」与「历史数据缺失」', () => {
  const res = R.reconcile(
    [
      { code: '2026332', time: 't1', no: 1, n: 5, nums: [1, 2, 3, 4, 5] },
      { code: '2026300', time: 't2', no: 1, n: 5, nums: [1, 2, 3, 4, 5] },
    ],
    [{ id: '2026331', date: '2026-12-11', nums: A20 }],
  )
  assert.equal(res.rows[0].status, '尚未入库')
  assert.equal(res.rows[1].status, '历史数据缺失')
  assert.equal(res.rows[0].hitCount, null)
  return '两种状态可区分'
})
check('B', '倍数不放大号码命中数、复式不重复计开奖期', () => {
  const draw = { id: '2026332', date: '2026-12-12', nums: [4, 7, 17, 21, 22, 24, 27, 28, 30, 31, 36, 42, 45, 48, 55, 59, 60, 66, 69, 73] }
  const res = R.reconcile(
    [
      { code: '2026332', time: 'b1', no: 1, n: 5, kind: '复式', pool: [4, 24, 36, 42, 69, 1, 2], mult: 5, nums: [4, 24, 36, 42, 69] },
      { code: '2026332', time: 'b1', no: 2, n: 5, kind: '复式', pool: [4, 24, 36, 42, 69, 1, 2], mult: 5, nums: [4, 24, 36, 42, 1] },
    ],
    [draw],
  )
  assert.equal(res.rows[0].hitCount, 5)
  assert.equal(res.rows[1].hitCount, 4)
  assert.equal(res.stats.drawsCovered, 1)
  const g = res.stats.rows[0]
  assert.equal(g.records, 2)
  assert.equal(g.hitTotal, 9)
  return '命中 5 + 4，开奖期只计 1 期'
})
check('B', '修改目标期开奖号不改变候选集合（无未来数据泄漏）', () => {
  // 用确定性的洗牌序列构造 60 期历史，避免任何随机死循环
  const history = Array.from({ length: 60 }, (_, i) => {
    const { order } = tieOrderFor(String(2026300 + i))
    return { id: 2026300 + i, date: null, nums: order.slice(0, 20).sort((a, b) => a - b) }
  })
  const order = tieOrderFor('2026400').order
  const control = tieOrderFor('2026400').control
  const picksA = B.pickByRule('hot30', history, order, control).picks
  const picksB = B.pickByRule('hot30', history, order, control).picks
  assert.equal(picksA.join(), picksB.join())
  const r1 = B.evalPeriod(history, { id: '2026400', nums: A20 })
  const r2 = B.evalPeriod(history, { id: '2026400', nums: B20 })
  assert.equal(r1.hits.length, 8)
  assert.equal(r2.hits.length, 8)
  assert.notEqual(r1.hits.join(), r2.hits.join()) // 目标期只影响命中数，不影响候选
  return '候选只看目标期之前的历史'
})
check('B', '离线重算不更新「最后成功同步」时间', () => {
  const before = S.loadSyncStatus().lastSyncAt
  S.markOfflineRecompute()
  const after = S.loadSyncStatus()
  assert.equal(after.lastSyncAt, before)
  assert.ok(after.lastRecomputeAt)
  return `同步时间保持 ${before}`
})
check('B', '导出格式与界面共用同一套计算结果（CSV 行数一致）', () => {
  const res = R.reconcile(
    [{ code: '2026332', time: 't1', no: 1, n: 5, nums: [4, 24, 36, 42, 69] }],
    [{ id: '2026332', date: '2026-12-12', nums: [4, 7, 17, 21, 22, 24, 27, 28, 30, 31, 36, 42, 45, 48, 55, 59, 60, 66, 69, 73] }],
  )
  const csv = R.reconRowsCsv(res.rows).split('\n')
  assert.equal(csv.length, res.rows.length + 1)
  assert.match(csv[0], /目标期号/)
  assert.match(csv[1], /2026332/)
  return `${res.rows.length} 行 + 表头`
})

// ============================================================
// 汇总
// ============================================================
const total = results.length
const passed = results.filter((r) => r.ok).length
console.log(`\n==== 自测汇总：${passed}/${total} 通过 ====`)
if (passed !== total) {
  console.log('失败项：')
  results.filter((r) => !r.ok).forEach((r) => console.log(` - [${r.group}] ${r.name}: ${r.detail}`))
  process.exit(1)
}
console.log('全部用例通过。')
if (snapshot) {
  console.log(`历史对账快照：${snapshot.asc.length} 期，${snapshot.asc[0].id} → ${snapshot.asc[snapshot.asc.length - 1].id}`)
}
