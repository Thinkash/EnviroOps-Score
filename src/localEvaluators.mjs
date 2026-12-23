import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sanitizeEvidence } from './envGuard.mjs'

export const EVALUATOR_MODES = new Set(['claude', 'codex', 'dual'])

// 与基准 Markdown 对齐的 7 大评估维度（满分 10 分）
export const BENCHMARK_DIMENSIONS = [
  '整体视觉与 UI 质感',
  '小白上手门槛 / 易用性',
  '概览（全局看板 + 审批中心）',
  '「人」模块（档案/排班/考勤/复核）',
  '「事」模块（项目/入驻/撤场/汇报/合规）',
  '「物」模块（采购/记录/额度/设备台账）',
  '「财」模块（核定/薪酬/开票/凭证/费用）',
]

/**
 * 构造发给本地 Claude Code / Codex CLI 的深度评估 Prompt（仅含脱敏巡检证据，绝不含账号密码）。
 */
export function buildEvaluationPrompt({ patrolResult, overviewSnapshot, extraNotes = '' }) {
  const sanitizedCases = (patrolResult.cases || []).map(c => ({
    case_id: c.case_id,
    name: c.name,
    passed: c.passed,
    latency_ms: c.latency_ms,
    detail: sanitizeEvidence(c.detail),
  }))

  const metricsBrief = (overviewSnapshot?.metrics || []).map(m => ({
    cat: m.cat,
    module: m.module,
    axis: m.axis_label,
    metric: m.metric_name,
    issue: m.issue_title,
    current: m.current_display,
    target: m.target_display,
    status: m.status_label,
    tag: m.short_tag,
    route: m.route,
    evidence: sanitizeEvidence(m.raw_evidence),
  }))

  const sitePages = Array.isArray(patrolResult.pages)
    ? patrolResult.pages.map(p => ({
        path: p.path,
        label: p.label,
        title: p.title,
        load_ms: p.load_ms,
        fcp_ms: p.fcp_ms,
        passed: p.passed,
        white_screen: p.white_screen,
        page_overflow_x: p.page_overflow_x,
        clipped_tables: p.clipped_tables,
        overlaps: p.overlaps,
        squished_pills: p.squished_pills,
        raw_english_hits: p.raw_english_hits,
        console_errors: p.console_errors,
        api_failures: p.api_failures,
        kpi_snippets: p.kpi_snippets,
        defects: p.defects,
      }))
    : undefined

  const payload = {
    target_url: patrolResult.target_url,
    app_version: patrolResult.app_version,
    module_focus: {
      code: patrolResult.module_code,
      name: patrolResult.module_name,
      route: patrolResult.route,
      role_label: patrolResult.role_label || '',
      passed: patrolResult.passed,
      total: patrolResult.total,
      score_pct: patrolResult.score_pct,
      avg_latency_ms: patrolResult.avg_latency_ms,
      p75_ms: patrolResult.p75_ms ?? null,
      p95_ms: patrolResult.p95_ms ?? null,
      pages_scanned: patrolResult.pages_scanned ?? null,
      login_page_inspect: patrolResult.login_page_inspect ?? null,
    },
    fixed_cases: sanitizedCases,
    site_scan_pages: sitePages,
    current_board_metrics: metricsBrief,
    extra_observations: sanitizeEvidence(extraNotes),
  }

  return `你是一位严格的 B2B 环境服务数字化运营系统评审专家（站在综合环境服务企业老板与资深产品/技术视角）。
请严格基于下方提供的**脱敏固定用例巡检证据与测试端看板指标**进行深度评估，输出一份**纯 JSON**（不要包裹在 markdown 代码块以外的解释文字，只输出合法 JSON 对象）。

【硬性纪律】
1. 只能依据下方给出的真实证据评估，**严禁捏造未提供的 Bug 或把测试样本写成正式环境真实客户使用率**。
2. **阶段分打分口径（重要）**：
   - 只要某个维度在 \`site_scan_pages\` 或 \`fixed_cases\` 中有真实页面/接口实测证据（含加载耗时、FCP、白屏/遮挡/挤压/裁切检测、标题翻译键、KPI 片段、鉴权拦截等），就**必须给出客观的 0.0~10.0 阶段分**（\`score_10\` 填数字，\`verdict_tag\` 标为 \`"实测阶段分"\`），同时在 \`comment\` 中如实写明「已实测项」和「尚未覆盖的深度交互项」；并据此综合算出 \`overall_score_10\`（0.0~10.0）。
   - 仅当某维度在本次扫描中**完全没有任何关联页面或实测数据**时，\`score_10\` 才填 \`null\`，并注明「待核实：缺少该维度实测样本」。
3. 评分粒度必须达到「招标试用评估与需求反馈报告」级别的细致度：涵盖 7 大维度 10 分制点评、明显 Bug、数据口径矛盾、流程与上手门槛痛点、P0/P1 改造需求、业务场景新增建议与下一步推进计划。
4. \`one_line_suggestion\` 控制在 45 字以内，直接给出最关键的下一步排查动作。

【期望 JSON 结构】
{
  "overall_score_10": 7.2,
  "executive_summary": "一段 80~160 字的总体评价（客观指出骨架优势、当前定位、主要短板与数据边界）",
  "one_line_suggestion": "不超过 45 字的 1 句核心排查建议",
  "dimension_scores": [
    { "dimension": "整体视觉与 UI 质感", "score_10": 7.5, "verdict_tag": "示例/实测/待核实", "comment": "具体点评..." }
  ],
  "findings": {
    "bugs": [
      { "title": "问题标题", "location": "页面或路由", "detail": "具体现象、证据与影响" }
    ],
    "data_inconsistencies": [
      { "title": "口径矛盾标题", "detail": "具体前后矛盾的数据表现与风险" }
    ],
    "ux_friction": [
      { "title": "流程/门槛痛点", "detail": "对非技术管理者/一线人员的具体阻碍" }
    ]
  },
  "roadmap": {
    "p0": [
      { "title": "P0 立刻整改项", "detail": "具体整改目标与验收标准" }
    ],
    "p1": [
      { "title": "P1 体验优化项", "detail": "具体优化方案" }
    ]
  },
  "business_gaps": [
    { "category": "财务核心/业务核心/品质核心/物料核心/人力核心/老板专属", "title": "建议新增模块", "detail": "核心业务闭环说明" }
  ],
  "next_steps": [
    "1~2 周内可执行的第 1 步建议",
    "第 2 步建议"
  ]
}

【7 个必须全部列出的 dimension 名称】
${BENCHMARK_DIMENSIONS.map((d, i) => `${i + 1}. ${d}`).join('\n')}

【本次脱敏巡检与看板数据】
${JSON.stringify(payload, null, 2)}`
}

/**
 * 容错提取模型返回的 JSON 对象（支持纯 JSON、markdown 代码块、或正文中嵌有的最大合法 JSON 对象）。
 */
export function extractJSONObject(rawText) {
  const text = String(rawText || '').trim()
  if (!text) throw new Error('模型返回空内容')
  try { return JSON.parse(text) } catch { /* continue */ }

  const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  for (const m of fencedMatches) {
    try { return JSON.parse(m[1].trim()) } catch { /* continue */ }
  }

  // 平衡大括号扫描，提取最完整的合法 JSON 对象
  let best = null
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') { inStr = true; continue }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          const cand = text.slice(start, i + 1)
          try {
            const obj = JSON.parse(cand)
            if (obj && typeof obj === 'object' && (!best || cand.length > best.len)) {
              best = { obj, len: cand.length }
            }
          } catch { /* continue */ }
          break
        }
      }
    }
  }
  if (best) return best.obj
  throw new Error('无法从模型输出中解析合法 JSON')
}

function runProcessWithStdin(command, args, stdinText, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32'
    const child = spawn(command, args, {
      shell: isWin,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      reject(new Error(`本地 CLI (${command}) 执行超时 (${Math.round(timeoutMs / 1000)}s)`))
    }, timeoutMs)

    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        const tail = sanitizeEvidence((stderr || stdout).trim()).slice(-300)
        reject(new Error(`本地 CLI (${command}) 退出码 ${code}: ${tail}`))
      } else {
        resolve({ stdout, stderr })
      }
    })

    child.stdin.write(stdinText)
    child.stdin.end()
  })
}

async function invokeClaudeCLI(prompt, timeoutMs) {
  const { stdout } = await runProcessWithStdin(
    'claude',
    ['-p', '--output-format', 'text', '--tools=""'],
    prompt,
    timeoutMs,
  )
  return extractJSONObject(stdout)
}

async function invokeCodexCLI(prompt, timeoutMs) {
  const outFile = path.join(os.tmpdir(), `enviroops-codex-eval-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`)
  const tier = String(process.env.SCORE_CODEX_SERVICE_TIER || 'fast').trim()
  const args = ['exec']
  if (tier) {
    args.push('-c', `service_tier="${tier}"`)
  }
  args.push('--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '-o', outFile, '-')
  try {
    const { stdout } = await runProcessWithStdin(
      'codex',
      args,
      prompt,
      timeoutMs,
    )
    const content = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : stdout
    return extractJSONObject(content)
  } finally {
    try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile) } catch { /* ignore */ }
  }
}

function normalizeEvalPayload(engine, parsed, durationMs) {
  const rawScore = typeof parsed?.overall_score_10 === 'number' && Number.isFinite(parsed.overall_score_10)
    ? Math.max(0, Math.min(10, Number(parsed.overall_score_10.toFixed(1))))
    : null

  const dims = BENCHMARK_DIMENSIONS.map(dimName => {
    const found = Array.isArray(parsed?.dimension_scores)
      ? parsed.dimension_scores.find(d => d && String(d.dimension || '').includes(dimName.slice(0, 4)))
      : null
    const sc = typeof found?.score_10 === 'number' && Number.isFinite(found.score_10)
      ? Math.max(0, Math.min(10, Number(found.score_10.toFixed(1))))
      : null
    return {
      dimension: dimName,
      score_10: sc,
      verdict_tag: sanitizeEvidence(found?.verdict_tag || (sc === null ? '待核实' : '评估')),
      comment: sanitizeEvidence(found?.comment || '待核实：当前缺少该维度的直接实测样本。'),
    }
  })

  return {
    engine,
    status: 'ok',
    duration_ms: durationMs,
    overall_score_10: rawScore,
    executive_summary: sanitizeEvidence(parsed?.executive_summary || ''),
    one_line_suggestion: sanitizeEvidence(parsed?.one_line_suggestion || ''),
    dimension_scores: dims,
    findings: {
      bugs: Array.isArray(parsed?.findings?.bugs) ? parsed.findings.bugs : [],
      data_inconsistencies: Array.isArray(parsed?.findings?.data_inconsistencies) ? parsed.findings.data_inconsistencies : [],
      ux_friction: Array.isArray(parsed?.findings?.ux_friction) ? parsed.findings.ux_friction : [],
    },
    roadmap: {
      p0: Array.isArray(parsed?.roadmap?.p0) ? parsed.roadmap.p0 : [],
      p1: Array.isArray(parsed?.roadmap?.p1) ? parsed.roadmap.p1 : [],
    },
    business_gaps: Array.isArray(parsed?.business_gaps) ? parsed.business_gaps : [],
    next_steps: Array.isArray(parsed?.next_steps) ? parsed.next_steps : [],
  }
}

/**
 * 调度本地模型评估器（claude / codex / dual），不调用任何系统内模型。
 * 支持注入 customInvokers 以便单元测试 mock。
 */
export async function runLocalEvaluation({
  mode = 'dual',
  patrolResult,
  overviewSnapshot,
  extraNotes = '',
  timeoutMs = Number(process.env.SCORE_CLI_TIMEOUT_MS || 120000),
  customInvokers = null,
}) {
  const safeMode = EVALUATOR_MODES.has(mode) ? mode : 'claude'

  // 缺证据硬规则：绝不调用模型、绝不捏造结论
  if (!patrolResult || !patrolResult.total) {
    return {
      mode: safeMode,
      pending: true,
      overall_score_10: null,
      divergence_alert: false,
      divergence_gap_10: null,
      one_line_suggestion: '待核实：缺少本轮有效巡检样本，未调用本地模型，请检查测试环境后重试。',
      primary: null,
      model_results: [],
    }
  }

  const prompt = buildEvaluationPrompt({ patrolResult, overviewSnapshot, extraNotes })
  const invokers = customInvokers || {
    claude: invokeClaudeCLI,
    codex: invokeCodexCLI,
  }

  const engines = safeMode === 'dual' ? ['claude', 'codex'] : [safeMode]
  const results = await Promise.all(
    engines.map(async engine => {
      const t0 = Date.now()
      try {
        const parsed = await invokers[engine](prompt, timeoutMs)
        return normalizeEvalPayload(engine, parsed, Date.now() - t0)
      } catch (err) {
        return {
          engine,
          status: 'error',
          duration_ms: Date.now() - t0,
          overall_score_10: null,
          error: sanitizeEvidence(err?.message || String(err)),
          executive_summary: '',
          one_line_suggestion: '',
          dimension_scores: [],
          findings: { bugs: [], data_inconsistencies: [], ux_friction: [] },
          roadmap: { p0: [], p1: [] },
          business_gaps: [],
          next_steps: [],
        }
      }
    }),
  )

  const okResults = results.filter(r => r.status === 'ok')
  if (!okResults.length) {
    const errSummary = results.map(r => `${r.engine}: ${r.error}`).join('；')
    return {
      mode: safeMode,
      pending: true,
      overall_score_10: null,
      divergence_alert: false,
      divergence_gap_10: null,
      one_line_suggestion: `待核实：本地模型调用未完成（${errSummary.slice(0, 90)}），固定用例分已落库。`,
      primary: null,
      model_results: results,
    }
  }

  // 计算双模型分歧（满分 10 分制下分差 >= 1.0 即触发分歧预警）
  const validScores = okResults.map(r => r.overall_score_10).filter(s => typeof s === 'number')
  let overallScore10 = null
  let divergenceGap10 = null
  let divergenceAlert = false
  if (validScores.length === 1) {
    overallScore10 = validScores[0]
  } else if (validScores.length >= 2) {
    overallScore10 = Number((validScores.reduce((a, b) => a + b, 0) / validScores.length).toFixed(1))
    divergenceGap10 = Number((Math.max(...validScores) - Math.min(...validScores)).toFixed(1))
    divergenceAlert = divergenceGap10 >= 1.0
  }

  const primary = okResults[0]
  return {
    mode: safeMode,
    pending: false,
    overall_score_10: overallScore10,
    divergence_alert: divergenceAlert,
    divergence_gap_10: divergenceGap10,
    one_line_suggestion: primary.one_line_suggestion || '查看完整本地模型深度评估报告以跟进整改项。',
    primary,
    model_results: results,
  }
}
