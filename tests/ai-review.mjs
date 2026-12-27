// 六彩种 AI 结果校验 / 概率 / 复盘 自测
//   node tests/ai-review.mjs [examples.json]
//
// 覆盖：六个彩种的示例校验、理论概率表、开奖后结算（含待核与非法）、
//       复盘汇总（重复行、冲突行、待核期、replay 分离）、提示词注册表完整性。
import { readFileSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import { verify, settle, summarize, kl8Rates } from '../src/lib/aiReviewKit/audit.js'
import { GAME_PROMPTS, REVIEW_PROMPT, AFTER_DRAW_PROMPT, PROMPT_VERSION, THEORY_NOTE } from '../src/lib/aiReviewKit/prompts.js'
import { parseJsonLoose, parseReview, fmtRate, buildAuditInput } from '../src/lib/aiReviewKit/index.js'
import { applySlack } from '../src/lib/aiReviewKit/poolSlack.js'

const results = []
function check(name, fn) {
  try {
    const d = fn()
    results.push({ name, ok: true })
    console.log(`  ✅ ${name}${d ? ` — ${d}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, detail: e.message })
    console.log(`  ❌ ${name} — ${e.message}`)
  }
}

const examplesPath = process.argv[2] || 'C:/tmp/kl8pkg2/LotteryReview/examples.json'
const examples = existsSync(examplesPath) ? JSON.parse(readFileSync(examplesPath, 'utf8')) : null

console.log('\n[A] 六彩种示例校验')
if (!examples) {
  console.log('  （未找到 examples.json，跳过示例对账）')
} else {
  for (const ex of examples) {
    check(`${ex.game} 示例输出校验`, () => {
      const got = verify(ex.input, ex.mockOutput)
      assert.equal(got.ok, true, got.error)
      const e = ex.expected
      for (const k of ['game', 'issue']) assert.equal(got[k], e[k])
      if (e.tickets !== undefined) assert.equal(got.tickets, e.tickets)
      if (e.top) assert.equal(got.top.wins, e.top.wins, 'top.wins')
      if (e.singleAny) assert.equal(got.singleAny.wins, e.singleAny.wins, 'singleAny.wins')
      if (e.straight) assert.equal(got.straight.wins, e.straight.wins, 'straight.wins')
      if (e.distinctLast !== undefined) assert.equal(got.distinctLast, e.distinctLast)
      if (e.anyPrize) {
        assert.equal(got.anyPrize.wins, e.anyPrize.wins, 'anyPrize.wins')
        assert.equal(got.anyPrize.total, e.anyPrize.total, 'anyPrize.total')
        assert.ok(Math.abs(got.anyPrize.probability - e.anyPrize.probability) < 1e-12)
      } else {
        assert.equal(got.anyPrize, null)
        assert.ok(got.ifFuyunOn && got.ifFuyunOff, '福运奖两种状态必须并列给出')
      }
      if (e.overlap) assert.equal(got.overlap.join(), e.overlap.join())
      if (e.events) assert.equal(got.events.length, e.events.length)
      return `${got.anyPrize ? fmtRate(got.anyPrize) : '福运奖未知→双值'}`
    })
  }
}

console.log('\n[B] 理论概率表')
check('快乐8 十种玩法任意奖/全中与速查一致', () => {
  const expAny = [25, 6.012658, 15.262902, 25.894675, 9.667232, 16.158209, 18.31602, 19.060404, 21.679905, 11.045058]
  const expTop = [25, 6.012658, 1.387537, 0.306339, 0.064492, 0.012898, 0.00244, 0.000435, 0.000072, 0.000011]
  for (let n = 1; n <= 10; n++) {
    const r = kl8Rates(n)
    assert.ok(Math.abs(+r.anyPrize.percent.toFixed(6) - expAny[n - 1]) < 2e-6, `选${n} 任意奖`)
    assert.ok(Math.abs(+r.top.percent.toFixed(6) - expTop[n - 1]) < 2e-6, `选${n} 全中`)
    assert.equal(r.expectedHits, n / 4)
    assert.equal(r.events.reduce((a, x) => a + x.ways, 0), r.anyPrize.total)
  }
  return '10/10 玩法一致'
})
check('快乐8 选七零命中仍记为中奖（保底），但不是盈利', () => {
  const r = kl8Rates(7)
  const zero = r.events.find((e) => e.hits === 0)
  assert.equal(zero.win, true)
  assert.ok(r.anyPrize.percent > r.top.percent)
  return `零命中计奖，任意奖 ${fmtRate(r.anyPrize)} / 全中 ${fmtRate(r.top)}`
})
check('理论概率说明文案存在且不含收益率承诺', () => {
  assert.ok(THEORY_NOTE.includes('8.146'))
  assert.ok(!/保证|稳赚|盈利承诺/.test(THEORY_NOTE))
  return THEORY_NOTE.split('\n').length + ' 行'
})

console.log('\n[C] 非法输入必须报错，不得静默改号')
check('池外号码 / 数量不足 / 排序错误 均报错', () => {
  const input = { game: 'dlt', issue: '26014', pool: { front: [1, 2, 3, 4, 5], back: [1, 2] } }
  const bad = verify(input, {
    front: [1, 2, 3, 4, 99],
    back: [1, 2],
    reasons: {},
    analysis: 'x',
    summary: 'x',
    risk: 'x',
  })
  assert.equal(bad.ok, false)
  const tooFew = verify(input, { front: [1, 2, 3], back: [1, 2], reasons: {}, analysis: 'x', summary: 'x', risk: 'x' })
  assert.equal(tooFew.ok, false)
  const unsorted = verify(input, { front: [5, 4, 3, 2, 1], back: [1, 2], reasons: {}, analysis: 'x', summary: 'x', risk: 'x' })
  assert.equal(unsorted.ok, false)
  return bad.error
})
check('历史期号泄漏（history_end ≥ 目标期）被拒绝', () => {
  const r = verify(
    { game: 'kl8', issue: '2026100', play: 6, pool: [1, 2, 3, 4, 5, 6], stage: 'final', history_end: '2026100' },
    { picks: [1, 2, 3, 4, 5, 6], summary: 'x' },
  )
  assert.equal(r.ok, false)
  assert.match(r.error, /泄漏|截止期/)
  return r.error
})
check('模型返回 error 对象时不得当作正常票面', () => {
  const r = verify({ game: 'kl8', issue: '2026100', play: 1, pool: [1], stage: 'final' }, { error: 'MISSING_INPUT', message: 'x' })
  assert.equal(r.ok, false)
  return r.error
})
check('双色球 fuyun 必须是布尔值或 null', () => {
  const r = verify(
    { game: 'ssq', issue: '2026050', fuyun: 'on', pool: { red: [1, 2, 3, 4, 5, 6], blue: [1] } },
    { red: [1, 2, 3, 4, 5, 6], blue: 1, reasons: {}, analysis: 'x', summary: 'x', risk: 'x' },
  )
  assert.equal(r.ok, false)
  assert.match(r.error, /fuyun/)
  return r.error
})

console.log('\n[C2] 池外补号额度（算法池为主，限额内可补，超限报错）')
const rk = (xs) => Object.fromEntries(xs.map((x) => [String(x), '示例理由']))
check('额度内池外补号通过，并被显式标注', () => {
  const input = { game: 'dlt', issue: '26014', pool: { front: [1, 2, 3, 4, 5], back: [1, 2] } }
  const out = {
    front: [1, 2, 3, 4, 20],
    back: [1, 2],
    reasons: rk([1, 2, 3, 4, 20]),
    analysis: 'x',
    summary: 'x',
    risk: 'x',
  }
  const r = verify(input, out)
  assert.equal(r.ok, true, r.error)
  assert.equal(r.poolSlack.used.length, 1)
  assert.equal(r.poolSlack.used[0].value, 20)
  assert.match(r.poolSlack.note, /池外补号/)
  assert.match(r.poolSlack.note, /不改变中奖概率/)
  return r.poolSlack.note
})
check('池外补号超额度报错（大乐透前区最多 1 个）', () => {
  const input = { game: 'dlt', issue: '26014', pool: { front: [1, 2, 3, 4, 5], back: [1, 2] } }
  const out = {
    front: [1, 2, 3, 20, 21],
    back: [1, 2],
    reasons: rk([1, 2, 3, 20, 21]),
    analysis: 'x',
    summary: 'x',
    risk: 'x',
  }
  const r = verify(input, out)
  assert.equal(r.ok, false)
  assert.match(r.error, /池外补号/)
  return r.error
})
check('快乐8 最多补 2 个池外号，超出报错', () => {
  const input = { game: 'kl8', issue: '2026100', play: 6, pool: [1, 2, 3, 4, 5, 6], stage: 'final' }
  const ok = verify(input, { picks: [1, 2, 3, 4, 5, 70], summary: 'x' })
  assert.equal(ok.ok, true, ok.error)
  assert.equal(ok.poolSlack.used.length, 1)
  const bad = verify(input, { picks: [70, 71, 72, 4, 5, 6], summary: 'x' })
  assert.equal(bad.ok, false)
  return ok.poolSlack.note
})
check('双色球蓝球允许 1 个池外号', () => {
  const input = { game: 'ssq', issue: '2026050', fuyun: false, pool: { red: [1, 2, 3, 4, 5, 6], blue: [1, 2, 3] } }
  const out = { red: [1, 2, 3, 4, 5, 6], blue: 9, reasons: rk([1, 2, 3, 4, 5, 6]), analysis: 'x', summary: 'x', risk: 'x' }
  const r = verify(input, out)
  assert.equal(r.ok, true, r.error)
  assert.equal(r.poolSlack.used[0].zone, 'blue')
  return r.poolSlack.note
})
check('福彩3D 每位最多补 1 注池外号', () => {
  const input = {
    game: 'fc3d',
    issue: '2026001',
    pool: { straight: ['012', '111', '222'], group: ['012', '345'], group3: ['001'] },
  }
  const out = {
    straight: ['012', '111', '777'],
    group: ['012', '345'],
    group3: ['001'],
    reasons: rk(['012', '111', '777', '345', '001']),
    analysis: 'x',
    summary: 'x',
    risk: 'x',
  }
  const r = verify(input, out)
  assert.equal(r.ok, true, r.error)
  assert.equal(r.poolSlack.used.length, 1)
  const bad = verify(input, {
    ...out,
    straight: ['012', '777', '888'],
    reasons: rk(['012', '777', '888', '345', '001']),
  })
  assert.equal(bad.ok, false)
  return r.poolSlack.note
})
check('applySlack：保持 AI 原顺序、池外号按额度截断', () => {
  const r = applySlack([7, 1, 88, 2, 99, 3], [1, 2, 3, 4], 1, 4)
  assert.deepEqual(r.picks, [7, 1, 2, 3])
  assert.deepEqual(r.outOfPool, [7])
  const r2 = applySlack([7, 1, 88, 2], [1, 2, 3, 4], 0, 4)
  assert.deepEqual(r2.picks, [1, 2])
  assert.deepEqual(r2.outOfPool, [])
  return '额度外自动回退池内'
})

console.log('\n[D] 开奖后结算')
const rkeys = (xs) => Object.fromEntries(xs.map((x) => [String(x), '示例理由']))
const kl8Input = { game: 'kl8', issue: '2026100', play: 7, pool: [1, 2, 3, 4, 5, 6, 7], stage: 'final' }
const kl8Out = { picks: [1, 2, 3, 4, 5, 6, 7], summary: '示例' }
check('快乐8 零命中：选七记中奖，选六记未中', () => {
  const draw = { game: 'kl8', issue: '2026100', nums: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29] }
  const s7 = settle(kl8Input, kl8Out, draw)
  assert.equal(s7.status, 'ok')
  assert.equal(s7.winningTickets, 1)
  assert.equal(s7.rows[0].hit, 0)
  const s6 = settle({ ...kl8Input, play: 6, pool: [1, 2, 3, 4, 5, 6] }, { picks: [1, 2, 3, 4, 5, 6], summary: 'x' }, draw)
  assert.equal(s6.winningTickets, 0)
  return '零命中按奖级判定，不按盈亏'
})
check('开奖缺失 → pending（不是零命中）', () => {
  const r = settle(kl8Input, kl8Out, null)
  assert.equal(r.status, 'pending')
  assert.equal(r.winningTickets, null)
  return r.reason
})
check('双色球需核对福运奖状态时保持待核', () => {
  const r = settle(
    { game: 'ssq', issue: '2026050', fuyun: null, pool: { red: [1, 2, 3, 4, 5, 6], blue: [1, 2] } },
    { red: [1, 2, 3, 4, 5, 6], blue: 2, reasons: rkeys([1, 2, 3, 4, 5, 6]), analysis: 'x', summary: 'x', risk: 'x' },
    { game: 'ssq', issue: '2026050', red: [1, 2, 3, 7, 8, 9], blue: 9 },
  )
  assert.equal(r.status, 'pending')
  return r.reason
})
check('大乐透 2026014 期前使用旧奖级 → 待核', () => {
  const r = settle(
    { game: 'dlt', issue: '26013', pool: { front: [1, 2, 3, 4, 5], back: [1, 2] } },
    { front: [1, 2, 3, 4, 5], back: [1, 2], reasons: rkeys([1, 2, 3, 4, 5]), analysis: 'x', summary: 'x', risk: 'x' },
    { game: 'dlt', issue: '26013', front: [1, 2, 3, 9, 10], back: [1, 2] },
  )
  assert.equal(r.status, 'pending')
  return r.reason
})
check('三位数直选/组选按位核对，保留前导零', () => {
  const input = {
    game: 'fc3d',
    issue: '2026001',
    pool: { straight: ['012', '111', '222'], group: ['012', '345'], group3: ['001', '002'] },
  }
  const out = {
    straight: ['012', '111', '222'],
    group: ['012', '345'],
    group3: ['001'],
    reasons: rkeys(['012', '111', '222', '345', '001']),
    analysis: 'x',
    summary: 'x',
    risk: 'x',
  }
  const r = settle(input, out, { game: 'fc3d', issue: '2026001', digits: '012' })
  assert.equal(r.status, 'ok')
  assert.equal(r.tickets, 6)
  assert.equal(r.winningTickets, 2) // 直选 012 + 组选 012
  return '6 注中 2 注（直选 1 + 组选 1）'
})

console.log('\n[E] 复盘汇总')
const mk = (issue, hitNums, extra = {}) => {
  const draw = {
    game: 'kl8',
    issue,
    nums: Array.from({ length: 20 }, (_, i) => (i < hitNums ? i + 1 : i + 41)),
  }
  return {
    id: `r-${issue}`,
    version: 'p1',
    input: { game: 'kl8', issue, play: 6, pool: [1, 2, 3, 4, 5, 6], stage: 'final' },
    output: { picks: [1, 2, 3, 4, 5, 6], summary: 'x' },
    draw,
    locked: true,
    ...extra,
  }
}
check('同期多注不算多个独立期；待核期不进分母', () => {
  const rows = [mk('2026100', 3), mk('2026101', 0), { ...mk('2026102', 6), draw: null }]
  const s = summarize(rows)
  assert.equal(s.settled_issues, 2)
  assert.equal(s.pending_issues, 1)
  assert.equal(s.settled_tickets, 2)
  assert.equal(s.winning_issues, 1)
  assert.ok(Math.abs(s.issue_rate - 0.5) < 1e-12)
  assert.ok(Math.abs(s.ticket_rate - 0.5) < 1e-12)
  return `已核 ${s.settled_issues} 期 / 待核 ${s.pending_issues} 期`
})
check('replay 行不计入事前成绩', () => {
  const s = summarize([mk('2026100', 3), mk('2026101', 0, { locked: false })])
  assert.equal(s.replay_rows, 1)
  assert.equal(s.settled_issues, 1)
  return `replay ${s.replay_rows} 行已排除`
})
check('重复行不加次数，内容冲突直接抛错', () => {
  const a = mk('2026100', 3)
  const s = summarize([a, a])
  assert.equal(s.settled_tickets, 1)
  let threw = false
  try {
    summarize([a, { ...a, output: { picks: [1, 2, 3, 4, 5, 6], summary: 'y' } }])
  } catch {
    threw = true
  }
  assert.ok(threw)
  return '重复不计数、冲突抛错'
})
check('跨版本/跨玩法混在一组会被拒绝', () => {
  let threw = false
  try {
    summarize([mk('2026100', 3), { ...mk('2026101', 0), version: 'p2' }])
  } catch {
    threw = true
  }
  assert.ok(threw)
  return '按彩种/玩法/版本拆组'
})

console.log('\n[F] 提示词与解析')
check('六个彩种提示词齐全且互不相同', () => {
  const keys = Object.keys(GAME_PROMPTS)
  assert.equal(keys.join(), 'kl8,fc3d,pl3,qxc,dlt,ssq')
  const set = new Set(keys.map((k) => GAME_PROMPTS[k]))
  assert.equal(set.size, 6)
  keys.forEach((k) => {
    assert.ok(GAME_PROMPTS[k].length > 1000, `${k} 提示词过短`)
    assert.ok(GAME_PROMPTS[k].includes(k === 'qxc' ? '七星彩' : ''), `${k} 未声明彩种`)
  })
  return `版本 ${PROMPT_VERSION}`
})
check('快乐8 提示词不再要求强制覆盖四个区间', () => {
  assert.ok(/不能强制覆盖四个区间|不得.*四区/.test(GAME_PROMPTS.kl8))
  assert.ok(!/每区至少 1 个/.test(GAME_PROMPTS.kl8))
  return '已取消四区硬约束'
})
check('独立复核与开奖后复盘提示词存在', () => {
  assert.ok(REVIEW_PROMPT.includes('独立复核员'))
  assert.ok(AFTER_DRAW_PROMPT.includes('开奖后统计员'))
  return '2 条'
})
check('复核结论解析：非法 verdict 归为 NEED_DATA', () => {
  assert.equal(parseReview('{"verdict":"PASS","errors":[],"note":"ok"}').verdict, 'PASS')
  assert.equal(parseReview('不是 JSON').verdict, 'NEED_DATA')
  assert.equal(parseReview('{"verdict":"MAYBE"}').verdict, 'NEED_DATA')
  return '解析稳健'
})
check('buildAuditInput 规整期号与阶段', () => {
  const i = buildAuditInput({ game: 'kl8', issue: 2026100, pool: [1, 2], play: '6' })
  assert.equal(i.issue, '2026100')
  assert.equal(i.play, 6)
  assert.equal(i.stage, 'final')
  return 'ok'
})
check('模型输出带代码围栏也能解析出 JSON', () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 })
  return 'ok'
})

const total = results.length
const passed = results.filter((r) => r.ok).length
console.log(`\n==== AI 校验自测：${passed}/${total} 通过 ====`)
if (passed !== total) {
  results.filter((r) => !r.ok).forEach((r) => console.log(` - ${r.name}: ${r.detail}`))
  process.exit(1)
}
