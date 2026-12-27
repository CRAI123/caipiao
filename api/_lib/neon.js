// 服务端 Neon 连接（Vercel Serverless Functions）
// 连接串来自环境变量 DATABASE_URL（Vercel 项目设置里配置）
import { neon } from '@neondatabase/serverless'

let _sql = null
export function getSql() {
  if (!_sql) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('DATABASE_URL 环境变量未设置')
    _sql = neon(url)
  }
  return _sql
}

/** 建表（幂等）—— 账本、预测、每日复盘 */
export async function ensureTables(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS kl8_journal (
      date text PRIMARY KEY,
      payload jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`
  await sql`
    CREATE TABLE IF NOT EXISTS kl8_predictions (
      draw_id integer PRIMARY KEY,
      play integer NOT NULL DEFAULT 10,
      mode text NOT NULL DEFAULT 'mix',
      picks jsonb NOT NULL,
      dans jsonb DEFAULT '[]'::jsonb,
      tuos jsonb DEFAULT '[]'::jsonb,
      ai_picks jsonb DEFAULT '[]'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    )`
  await sql`
    CREATE TABLE IF NOT EXISTS kl8_daily_reviews (
      date text PRIMARY KEY,
      draw_id integer NOT NULL,
      predicted jsonb,
      actual jsonb,
      hits integer NOT NULL DEFAULT 0,
      won boolean NOT NULL DEFAULT false,
      prize numeric NOT NULL DEFAULT 0,
      ai_summary text,
      created_at timestamptz NOT NULL DEFAULT now()
    )`
  // Agent 多轮分析：同一期同一玩法只允许首位用户触发，结果全站共享
  await sql`
    CREATE TABLE IF NOT EXISTS kl8_ai_deep_runs (
      draw_id integer NOT NULL,
      play integer NOT NULL DEFAULT 10,
      status text NOT NULL DEFAULT 'running',
      device_id text,
      result jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (draw_id, play)
    )`
  // 3D / 排列三 AI 解读：同一期同一彩种只允许首位用户触发，结果全站共享
  await sql`
    CREATE TABLE IF NOT EXISTS digit_ai_runs (
      game text NOT NULL,
      draw_id integer NOT NULL,
      status text NOT NULL DEFAULT 'running',
      device_id text,
      result jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (game, draw_id)
    )`
  // ── AI 自主学习体系 ──
  // 学习状态：各彩种当前权重（模型/温度/混合比/专家权重），写者唯一=daily-push
  await sql`
    CREATE TABLE IF NOT EXISTS learning_state (
      game text NOT NULL,
      param_key text NOT NULL,
      value jsonb NOT NULL,
      version integer NOT NULL DEFAULT 1,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (game, param_key)
    )`
  // 预测-命中记录：每期每来源的 picks，开奖后回填命中与损失（学习中心曲线数据源）
  await sql`
    CREATE TABLE IF NOT EXISTS learning_predictions (
      game text NOT NULL,
      draw_id integer NOT NULL,
      source text NOT NULL,
      picks jsonb NOT NULL,
      meta jsonb,
      scored boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (game, draw_id, source)
    )`
  await sql`
    CREATE INDEX IF NOT EXISTS lp_scored_idx
      ON learning_predictions (game, scored, draw_id DESC)`
  // AI 经验笔记：自我复盘产物，学习中心展示 + 精简后作方向提示，每彩种最多 12 条 active
  await sql`
    CREATE TABLE IF NOT EXISTS ai_experience_notes (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      game text NOT NULL,
      content text NOT NULL,
      meta jsonb,
      active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    )`
  await sql`
    CREATE INDEX IF NOT EXISTS aen_active_idx
      ON ai_experience_notes (game, active, created_at DESC)`
  // 权重演化历史：每期打分后各参数族新状态的按天快照（学习中心近60天曲线数据源）
  await sql`
    CREATE TABLE IF NOT EXISTS learning_history (
      game text NOT NULL,
      param_key text NOT NULL,
      day date NOT NULL,
      value jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (game, param_key, day)
    )`
  // 共享配置表：服务端也要保证存在（周复盘门控时间戳依赖；DDL 与前端 access.js 一致）
  await sql`
    CREATE TABLE IF NOT EXISTS admin_config (
      key text PRIMARY KEY,
      value text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`
  // 大乐透官方开奖+销售数据：一等奖/二等奖注数是唯一公开的真实“购买集中度”信号
  await sql`
    CREATE TABLE IF NOT EXISTS dlt_draw_stats (
      draw_id integer PRIMARY KEY,
      issue5 text NOT NULL,
      date date,
      front jsonb NOT NULL,
      back jsonb NOT NULL,
      sales bigint,
      first_prize integer,
      second_prize integer,
      pool bigint,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`
  // 双色球官方开奖+销售数据：一等奖/二等奖注数是唯一公开的真实「购买集中度」信号
  await sql`
    CREATE TABLE IF NOT EXISTS ssq_draw_stats (
      draw_id integer PRIMARY KEY,
      issue5 text NOT NULL,
      date date,
      red jsonb NOT NULL,
      blue integer NOT NULL,
      sales bigint,
      first_prize integer,
      second_prize integer,
      pool bigint,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`
  // ── 只读复盘 Agent 的数据底座 ──
  // 审计快照：按「彩种 + 期号 + 玩法 + 来源」独立留存原始预测，避免 learning_predictions
  // 以 (game, draw_id, source) 为键时同期不同玩法互相覆盖（play=0 表示该彩种无玩法维度）。
  await sql`
    CREATE TABLE IF NOT EXISTS audit_prediction_snapshots (
      game text NOT NULL,
      draw_id integer NOT NULL,
      play integer NOT NULL DEFAULT 0,
      source text NOT NULL,
      picks jsonb NOT NULL,
      meta jsonb,
      snapshot_version text NOT NULL DEFAULT 'v1',
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (game, draw_id, play, source)
    )`
  // 规则检查结果：每期每玩法一条，无异常也保存（证明检查跑过）
  await sql`
    CREATE TABLE IF NOT EXISTS agent_rule_results (
      game text NOT NULL,
      draw_id integer NOT NULL,
      play integer NOT NULL DEFAULT 0,
      snapshot_version text NOT NULL,
      audit_version text NOT NULL,
      status text NOT NULL DEFAULT 'ok',
      checks jsonb NOT NULL,
      issues jsonb NOT NULL DEFAULT '[]'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (game, draw_id, play, snapshot_version, audit_version)
    )`
  // 调查事件：同一彩种/期号/玩法/异常类型/快照版本/审计版本只处理一次（唯一约束）
  await sql`
    CREATE TABLE IF NOT EXISTS agent_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      game text NOT NULL,
      draw_id integer NOT NULL,
      play integer NOT NULL DEFAULT 0,
      kind text NOT NULL,
      event_key text NOT NULL UNIQUE,
      status text NOT NULL DEFAULT 'pending',
      snapshot_version text NOT NULL,
      audit_version text NOT NULL,
      snapshot jsonb NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      lease_until timestamptz,
      worker text,
      result jsonb,
      stop_reason text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`
  await sql`
    CREATE INDEX IF NOT EXISTS agent_events_scope_idx
      ON agent_events (game, draw_id DESC, play, status)`
  // 证据：模型只能引用这里真实存在的编号
  await sql`
    CREATE TABLE IF NOT EXISTS agent_evidence (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      event_id bigint NOT NULL,
      evidence_id text NOT NULL,
      source text NOT NULL,
      summary text NOT NULL,
      payload jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (event_id, evidence_id)
    )`
  // 调用账本：每次模型请求与工具执行都记一行（含失败与耗时）
  await sql`
    CREATE TABLE IF NOT EXISTS agent_ledger (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      event_id bigint,
      game text NOT NULL,
      draw_id integer NOT NULL,
      play integer NOT NULL DEFAULT 0,
      action text NOT NULL,
      name text,
      ok boolean NOT NULL DEFAULT false,
      latency_ms integer NOT NULL DEFAULT 0,
      usage jsonb,
      cost jsonb,
      detail text,
      created_at timestamptz NOT NULL DEFAULT now()
    )`
  await sql`
    CREATE INDEX IF NOT EXISTS agent_ledger_day_idx ON agent_ledger (created_at DESC)`
  // 每日额度：先原子预留、完成后按可核实用量结算
  await sql`
    CREATE TABLE IF NOT EXISTS agent_budget (
      day date PRIMARY KEY,
      requests integer NOT NULL DEFAULT 0,
      tokens integer NOT NULL DEFAULT 0,
      reserved_requests integer NOT NULL DEFAULT 0,
      reserved_tokens integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`
  // 每日全彩种巡检：一条记录 = 一天的巡检编排（程序基线 + 可选模型编排）
  await sql`
    CREATE TABLE IF NOT EXISTS agent_patrols (
      day date PRIMARY KEY,
      status text NOT NULL DEFAULT 'program_only',
      brief jsonb NOT NULL,
      plan jsonb,
      model text,
      model_calls integer NOT NULL DEFAULT 0,
      tool_calls integer NOT NULL DEFAULT 0,
      elapsed_ms integer NOT NULL DEFAULT 0,
      usage jsonb,
      cost jsonb,
      stop_reason text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`
}

/** 读取 admin_config 表的共享配置 */
export async function readConfig(sql, key) {
  const rows = await sql`SELECT value FROM admin_config WHERE key = ${key}`
  return rows[0]?.value || null
}

/** 写入 admin_config 表的共享配置（不存在则插入） */
export async function writeConfig(sql, key, value) {
  await sql`
    INSERT INTO admin_config (key, value)
    VALUES (${key}, ${value})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
}
