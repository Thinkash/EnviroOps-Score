import { sanitizeEvidence } from './envGuard.mjs'

/**
 * 按基准 Markdown 颗粒度渲染完整的系统评估报告：
 *   - 头部元信息 + 综合评分（满分 10 分）+ 总体评价
 *   - 一、各模块、功能、界面与 UI 综合打分（7 维度 × 10 分制）
 *   - 二、固定用例执行明细与发现的具体问题（1. 明显 Bug / 2. 数据逻辑矛盾 / 3. 流程与易用性痛点）
 *   - 三、明确改造需求（P0 / P1）
 *   - 四、系统未涉及但业务急需的新增功能建议
 *   - 五、双模型评估分歧对比（Claude Code vs Codex CLI，仅 dual 模式或有多引擎时展示）
 *   - 六、下一步推进建议
 */
export function renderDetailedMarkdownReport({ patrolResult, evaluation, createdAt }) {
  const primary = evaluation?.primary
  const scoreDisplay = evaluation?.overall_score_10 !== null && evaluation?.overall_score_10 !== undefined
    ? `**${evaluation.overall_score_10} / 10 分**`
    : '**待核实（缺有效评估分）**'

  const engineDesc = (evaluation?.model_results || [])
    .map(r => `${r.engine === 'claude' ? 'Claude Code CLI' : 'Codex CLI'}（${r.status === 'ok' ? `${r.overall_score_10 ?? '待核实'}/10` : '未完成'}）`)
    .join(' + ') || '未调用'

  const lines = []
  lines.push(`# 锟燊科技「EnviroOps」系统评分与深度评估报告`)
  lines.push('')
  lines.push(`- **评估对象**：EnviroOps 测试端（\`${patrolResult.target_url}\`，版本 \`${patrolResult.app_version}\`）`)
  lines.push(`- **本次聚焦模块**：${patrolResult.module_name}（路由 \`${patrolResult.route}\`）`)
  lines.push(`- **固定用例结果**：\`${patrolResult.passed} / ${patrolResult.total}\` 通过（**${patrolResult.score_pct}%**，批次 \`${patrolResult.run_id}\`）`)
  lines.push(`- **本地评估引擎**：${engineDesc}（不调用系统内模型，仅读脱敏证据）`)
  lines.push(`- **评估时间**：${createdAt}`)
  lines.push(`- **综合评分**：${scoreDisplay}`)
  if (evaluation?.divergence_alert) {
    lines.push(`- **多模型分歧预警**：Claude Code 与 Codex CLI 综合分差达到 **${evaluation.divergence_gap_10} 分**（≥ 1.0），建议人工复核口径或抽查证据。`)
  }
  lines.push('')

  const summary = primary?.executive_summary || evaluation?.one_line_suggestion || '待核实：本轮未产出模型综合评价。'
  lines.push(`> **总体评价**：${sanitizeEvidence(summary)}`)
  lines.push('')
  lines.push(`---`)
  lines.push('')

  // 一、7 大维度综合打分
  lines.push(`## 一、各模块、功能、界面与 UI 综合打分（满分 10 分）`)
  lines.push('')
  lines.push(`| 评估维度 / 模块 | 得分 | 口径 | 现状与点评 |`)
  lines.push(`| :--- | :---: | :---: | :--- |`)
  const dims = primary?.dimension_scores || []
  if (dims.length) {
    for (const d of dims) {
      const sc = typeof d.score_10 === 'number' ? `**${d.score_10.toFixed(1)} / 10**` : '未测'
      lines.push(`| **${d.dimension}** | ${sc} | ${d.verdict_tag || '评估'} | ${sanitizeEvidence(d.comment)} |`)
    }
  } else {
    lines.push(`| 综合评估 | 待核实 | 待核实 | 缺少模型维度明细输出 |`)
  }
  lines.push(`| **综合总评** | ${scoreDisplay} | ${evaluation?.pending ? '待核实' : '综合'} | ${sanitizeEvidence(evaluation?.one_line_suggestion || '—')} |`)
  lines.push('')
  lines.push(`---`)
  lines.push('')

  // 二、固定用例与具体问题
  lines.push(`## 二、固定用例执行明细与发现的具体问题`)
  lines.push('')
  lines.push(`### 0. 固定用例实测明细（确定性可复算）`)
  lines.push('')
  lines.push(`| 用例编号 | 检查项 | 结果 | 耗时 | 脱敏证据 |`)
  lines.push(`| :--- | :--- | :---: | :---: | :--- |`)
  for (const c of patrolResult.cases || []) {
    const ms = typeof c.latency_ms === 'number' ? `${c.latency_ms} ms` : '—'
    lines.push(`| \`${c.case_id}\` | ${c.name} | ${c.passed ? '通过' : '**未通过**'} | ${ms} | ${sanitizeEvidence(c.detail)} |`)
  }
  lines.push('')

  const bugs = primary?.findings?.bugs || []
  const dataIssues = primary?.findings?.data_inconsistencies || []
  const uxIssues = primary?.findings?.ux_friction || []

  lines.push(`### 1. 影响正常使用的明显 Bug`)
  if (bugs.length) {
    bugs.forEach((b, idx) => {
      lines.push(`${idx + 1}. **${sanitizeEvidence(b.title)}**${b.location ? `（\`${sanitizeEvidence(b.location)}\`）` : ''}：${sanitizeEvidence(b.detail)}`)
    })
  } else {
    lines.push(`- 本轮固定用例与脱敏证据中未检出新增阻断性 Bug（待人工结合实机页面复查）。`)
  }
  lines.push('')

  lines.push(`### 2. 数据逻辑自相矛盾（账实不符）`)
  if (dataIssues.length) {
    dataIssues.forEach((d, idx) => {
      lines.push(`${idx + 1}. **${sanitizeEvidence(d.title)}**：${sanitizeEvidence(d.detail)}`)
    })
  } else {
    lines.push(`- 本轮脱敏样本未发现新增数据口径矛盾。`)
  }
  lines.push('')

  lines.push(`### 3. 流程偏重、对非技术管理者不够友好`)
  if (uxIssues.length) {
    uxIssues.forEach((u, idx) => {
      lines.push(`${idx + 1}. **${sanitizeEvidence(u.title)}**：${sanitizeEvidence(u.detail)}`)
    })
  } else {
    lines.push(`- 暂无新增流程门槛记录。`)
  }
  lines.push('')
  lines.push(`---`)
  lines.push('')

  // 三、明确改造需求
  lines.push(`## 三、明确改造需求（分优先级）`)
  lines.push('')
  const p0 = primary?.roadmap?.p0 || []
  const p1 = primary?.roadmap?.p1 || []
  lines.push(`### P0｜立刻整改（进入复审的底线要求）`)
  if (p0.length) {
    p0.forEach((item, idx) => {
      lines.push(`${idx + 1}. **${sanitizeEvidence(item.title)}**：${sanitizeEvidence(item.detail)}`)
    })
  } else {
    lines.push(`- 本轮无新增 P0 立刻整改项。`)
  }
  lines.push('')

  lines.push(`### P1｜体验优化（降低上手门槛）`)
  if (p1.length) {
    p1.forEach((item, idx) => {
      lines.push(`${idx + 1}. **${sanitizeEvidence(item.title)}**：${sanitizeEvidence(item.detail)}`)
    })
  } else {
    lines.push(`- 本轮无新增 P1 体验优化项。`)
  }
  lines.push('')
  lines.push(`---`)
  lines.push('')

  // 四、业务急需新增功能
  lines.push(`## 四、系统未涉及但业务急需的新增功能建议`)
  lines.push('')
  const gaps = primary?.business_gaps || []
  if (gaps.length) {
    gaps.forEach((g, idx) => {
      lines.push(`### ${idx + 1}. 【${sanitizeEvidence(g.category || '业务建议')}】${sanitizeEvidence(g.title)}`)
      lines.push(`- ${sanitizeEvidence(g.detail)}`)
      lines.push('')
    })
  } else {
    lines.push(`- 本轮聚焦已有模块巡检，未额外列出新增业务模块。`)
    lines.push('')
  }

  // 五、双模型对比（当存在 >= 2 个模型结果时）
  if ((evaluation?.model_results || []).length > 1) {
    lines.push(`---`)
    lines.push('')
    lines.push(`## 五、本地双模型独立评分对比（Claude Code vs Codex CLI）`)
    lines.push('')
    lines.push(`| 本地引擎 | 状态 | 综合分（满分 10） | 耗时 | 核心建议 / 备注 |`)
    lines.push(`| :--- | :---: | :---: | :---: | :--- |`)
    for (const r of evaluation.model_results) {
      const name = r.engine === 'claude' ? 'Claude Code CLI' : 'Codex CLI'
      const sc = typeof r.overall_score_10 === 'number' ? `**${r.overall_score_10.toFixed(1)}**` : '未出分'
      const sec = `${(r.duration_ms / 1000).toFixed(1)}s`
      const note = r.status === 'ok' ? sanitizeEvidence(r.one_line_suggestion || r.executive_summary) : `调用异常：${sanitizeEvidence(r.error)}`
      lines.push(`| ${name} | ${r.status === 'ok' ? '完成' : '未完成'} | ${sc} | ${sec} | ${note} |`)
    }
    lines.push('')
  }

  // 六、下一步推进建议
  lines.push(`---`)
  lines.push('')
  lines.push(`## 六、下一步推进建议`)
  lines.push('')
  const steps = primary?.next_steps || []
  if (steps.length) {
    steps.forEach((st, idx) => {
      lines.push(`${idx + 1}. ${sanitizeEvidence(st)}`)
    })
  } else {
    lines.push(`1. 先排查本轮未通过固定用例，修复部署测试端后点击「执行下轮复查」验证闭环。`)
  }
  lines.push('')
  lines.push(`> *注：本报告由独立仓库 \`EnviroOps-Score\` 基于测试端脱敏样本与本地 CLI 模型生成，不代表正式环境真实客户数据。*`)
  lines.push('')

  return lines.join('\n')
}
