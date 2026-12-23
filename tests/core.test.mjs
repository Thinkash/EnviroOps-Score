import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validatePatrolTarget, sanitizeEvidence } from '../src/envGuard.mjs'
import { ScoreStore, calcRadar } from '../src/store.mjs'
import { runLocalEvaluation, extractJSONObject } from '../src/localEvaluators.mjs'
import { renderDetailedMarkdownReport } from '../src/reportRenderer.mjs'

test('envGuard blocks prod domain and APP_ENV=prod', () => {
  assert.throws(() => validatePatrolTarget('https://env.magispeed.com'), /ENV_GUARD_BLOCKED/)
  assert.throws(() => validatePatrolTarget('https://env.magispeed.com.'), /ENV_GUARD_BLOCKED/)
  assert.throws(() => validatePatrolTarget('https://evil.example.com'), /ENV_GUARD_BLOCKED/)
  assert.equal(validatePatrolTarget('https://test.magispeed.com/admin/system-score'), 'https://test.magispeed.com')
  assert.equal(validatePatrolTarget('http://127.0.0.1:8081/healthz'), 'http://127.0.0.1:8081')

  const prev = process.env.APP_ENV
  try {
    process.env.APP_ENV = 'prod'
    assert.throws(() => validatePatrolTarget('https://test.magispeed.com'), /ENV_GUARD_BLOCKED/)
  } finally {
    if (prev === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = prev
  }
})

test('sanitizeEvidence redacts phone, idcard, bearer and secrets', () => {
  const raw = '手机号 13812345678 身份证 44030119900101123X Bearer eyJhbGciOiJIUzI1NiJ9 password=secret123'
  const out = sanitizeEvidence(raw)
  assert.ok(!out.includes('13812345678'))
  assert.ok(!out.includes('44030119900101123X'))
  assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'))
  assert.ok(!out.includes('secret123'))
  assert.ok(out.includes('138****5678'))
  assert.ok(out.includes('4403**********123X'))
})

test('runLocalEvaluation dual mode computes divergence alert and renders detailed Markdown', async () => {
  const patrolResult = {
    run_id: 'PSIM_20261223093000_abcd',
    module_code: 'emp_profile',
    module_name: '人 · 员工档案',
    route: '/hr/employees',
    target_url: 'https://test.magispeed.com',
    app_version: 'staging-2336621',
    is_full_suite: true,
    passed: 9,
    total: 10,
    score_pct: 90,
    target_pct: 95,
    avg_latency_ms: 320,
    cases: [
      { case_id: '#EMP-01', name: '健康检查', passed: true, latency_ms: 120, detail: 'HTTP 200' },
      { case_id: '#EMP-09', name: '登录页首屏耗时', passed: false, latency_ms: 1850, detail: '超过 1500ms' },
    ],
    evidence: '10 条用例通过 9 条',
  }

  const mockPayload = (score, summary) => ({
    overall_score_10: score,
    executive_summary: summary,
    one_line_suggestion: '优化登录页首屏加载耗时至 1500ms 内。',
    dimension_scores: [
      { dimension: '整体视觉与 UI 质感', score_10: 7.5, verdict_tag: '评估', comment: '配色沉稳，需关注窄屏表格裁切。' },
      { dimension: '「人」模块（档案/排班/考勤/复核）', score_10: score, verdict_tag: '实测', comment: '员工档案 10 用例通过 9 条。' },
    ],
    findings: {
      bugs: [{ title: '登录页首屏加载超阈值', location: '/login', detail: '实测 1850ms 超过 1500ms 目标线' }],
      data_inconsistencies: [{ title: '排班与考勤口径差异', detail: '需核对在职统计口径' }],
      ux_friction: [{ title: '术语偏专业', detail: '建议将技术术语改为大白话' }],
    },
    roadmap: {
      p0: [{ title: '压降首屏耗时', detail: '拆包与并发接口加载，确保 P95 <= 1500ms' }],
      p1: [{ title: '补齐批量导入导出', detail: '支持员工档案 Excel 一键导出' }],
    },
    business_gaps: [
      { category: '财务核心', title: '单项目盈亏核算', detail: '自动归集项目收入与人工耗材成本' },
    ],
    next_steps: ['1 周内完成 P0 性能优化并复测'],
  })

  const evaluation = await runLocalEvaluation({
    mode: 'dual',
    patrolResult,
    overviewSnapshot: { metrics: [] },
    customInvokers: {
      claude: async () => mockPayload(7.6, 'Claude 评估：整体可用但首屏耗时偏高。'),
      codex: async () => mockPayload(6.2, 'Codex 评估：首屏与数据一致性均需收口。'),
    },
  })

  assert.equal(evaluation.pending, false)
  assert.equal(evaluation.overall_score_10, 6.9)
  assert.equal(evaluation.divergence_gap_10, 1.4)
  assert.equal(evaluation.divergence_alert, true)

  const md = renderDetailedMarkdownReport({ patrolResult, evaluation, createdAt: '2026-12-23 09:30' })
  assert.ok(md.includes('## 一、各模块、功能、界面与 UI 综合打分（满分 10 分）'))
  assert.ok(md.includes('## 三、明确改造需求（分优先级）'))
  assert.ok(md.includes('## 五、本地双模型独立评分对比（Claude Code vs Codex CLI）'))
  assert.ok(md.includes('多模型分歧预警'))
})

test('runLocalEvaluation returns pending without calling models when patrol has 0 cases', async () => {
  let called = false
  const res = await runLocalEvaluation({
    mode: 'dual',
    patrolResult: { total: 0, passed: 0, cases: [] },
    customInvokers: {
      claude: async () => { called = true; return {} },
      codex: async () => { called = true; return {} },
    },
  })
  assert.equal(called, false)
  assert.equal(res.pending, true)
  assert.ok(res.one_line_suggestion.includes('待核实'))
})

test('ScoreStore separates handle status from verdict and enforces enableModule gate', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eo-score-test-'))
  try {
    const store = new ScoreStore(tmpDir)
    assert.throws(() => store.enableModule('schedule_manage'), /试跑通过/)

    const before = store.getMetric('emp-save')
    const after = store.saveHandle('emp-save', { handle_status: '已处理，待复查', owner: '香月', note: '修复中' })
    assert.equal(after.handle_status, '已处理，待复查')
    assert.equal(after.status, before.status)

    const radar = calcRadar(store.getOverview().metrics)
    assert.equal(typeof radar.product.score, 'number')
    assert.equal(extractJSONObject('```json\n{"ok":true}\n```').ok, true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
