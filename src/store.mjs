import fs from 'node:fs'
import path from 'node:path'
import { defaultModules, defaultMetrics } from './seed.mjs'
import { categoryCodeOf, getTargetUrl, sanitizeEvidence } from './envGuard.mjs'

const ALLOWED_HANDLE_STATUSES = new Set(['未处理', '跟进中', '已处理，待复查', '已暂缓'])

export class ScoreStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.storePath = path.join(dataDir, 'store.json')
    this.reportsDir = path.join(dataDir, 'reports')
    fs.mkdirSync(this.dataDir, { recursive: true })
    fs.mkdirSync(this.reportsDir, { recursive: true })
    this.state = this._loadOrSeed()
  }

  _loadOrSeed() {
    if (fs.existsSync(this.storePath)) {
      const raw = fs.readFileSync(this.storePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed.reports)) parsed.reports = []
      return parsed
    }
    const now = new Date()
    const init = {
      app_version: 'staging',
      env: process.env.APP_ENV || 'staging',
      target_url: getTargetUrl(),
      updated_at: formatDateTime(now),
      modules: defaultModules(),
      metrics: defaultMetrics(now),
      reports: [], // 深度评估报告列表（按时间倒序追加，永不覆盖）
    }
    this._save(init)
    return init
  }

  _save(next = this.state) {
    const tmp = `${this.storePath}.tmp.${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    fs.renameSync(tmp, this.storePath)
  }

  getOverview() {
    const modules = this.state.modules
    const metrics = this.state.metrics
    let enabledMods = 0
    let failedMods = 0
    for (const m of modules) {
      if (m.state === 'enabled') enabledMods++
      else if (m.state === 'failed') failedMods++
    }
    const hasReal = metrics.some(m => m.short_tag === '实测')
    const lastTime = (this.state.updated_at || '').slice(11, 16) || '09:00'

    return {
      env: this.state.env,
      target_url: this.state.target_url,
      app_version: this.state.app_version,
      updated_at: this.state.updated_at,
      patrol_summary: {
        last_time: lastTime,
        enabled_mods: enabledMods,
        total_mods: modules.length,
        not_ready: modules.length - enabledMods - failedMods,
        failed_mods: failedMods,
        has_real_data: hasReal,
      },
      radar: calcRadar(metrics),
      metrics,
      modules,
      reports: this.state.reports.map(r => ({
        run_id: r.run_id,
        module_code: r.module_code,
        module_name: r.module_name,
        target_url: r.target_url,
        app_version: r.app_version,
        created_at: r.created_at,
        evaluator_mode: r.evaluator_mode,
        overall_score_10: r.overall_score_10,
        divergence_alert: r.divergence_alert,
        divergence_gap_10: r.divergence_gap_10,
        markdown_path: r.markdown_path,
      })),
    }
  }

  getMetric(id) {
    const m = this.state.metrics.find(x => x.id === id)
    if (!m) throw new Error(`指标不存在: ${id}`)
    return m
  }

  getModule(code) {
    const mod = this.state.modules.find(x => x.code === code)
    if (!mod) throw new Error(`模块不存在: ${code}`)
    return mod
  }

  getReport(runId) {
    const rep = this.state.reports.find(r => r.run_id === runId)
    if (!rep) throw new Error(`报告不存在: ${runId}`)
    return rep
  }

  saveHandle(id, { handle_status, owner = '', note = '' }, actor = 'admin') {
    const hs = String(handle_status || '').trim()
    if (!ALLOWED_HANDLE_STATUSES.has(hs)) {
      throw new Error('处理状态不在允许范围内')
    }
    const m = this.getMetric(id)
    const now = new Date()
    const cleanOwner = String(owner || '').trim()
    const cleanNote = sanitizeEvidence(note)
    // 严格分离处理状态与指标判定，不动 status / status_label / current_num / norm_score
    m.handle_status = hs
    m.owner = cleanOwner
    m.note = cleanNote
    const who = cleanOwner || actor
    const text = `${who ? `${who} ` : ''}标记「${hs}」${cleanNote ? `：${cleanNote}` : ''}（指标判定仍为「${m.status_label}」）`
    appendMetricLog(m, now, '处理', text)
    this._save()
    return m
  }

  configureModule(code, payload = {}, actor = 'admin') {
    const mod = this.getModule(code)
    const cat = String(payload.category || '').trim() || (mod.category === '待确认' ? '事' : mod.category)
    mod.category = cat
    mod.category_code = categoryCodeOf(cat)
    mod.roles = String(payload.roles || '').trim() || (mod.roles === '待确认' ? '已对照角色权限矩阵配置专用测试角色' : mod.roles)
    mod.rules = String(payload.rules || '').trim() || (mod.rules === '未配置' || mod.rules.startsWith('未归类') ? '已配置隔离测试角色与固定用例集' : mod.rules)
    mod.test_role = String(payload.test_role || '').trim() || mod.test_role || `test_${mod.code}_patrol`
    mod.missing = ''
    if (mod.state === 'need_config' || mod.state === 'unclassified' || mod.state === 'failed') {
      mod.state = 'ready_trial'
    }
    mod.updated_by = actor
    this._save()
    return mod
  }

  enableModule(code, actor = 'admin') {
    const mod = this.getModule(code)
    if (mod.state !== 'trial_passed' && mod.state !== 'enabled') {
      throw new Error('请先完成配置并试跑通过后再启用每日巡检')
    }
    mod.state = 'enabled'
    mod.missing = ''
    mod.updated_by = actor
    this._save()
    return mod
  }

  /**
   * 写入固定用例巡检结果 + 本地模型深度评估报告（按实际时间追加，永不覆盖历史记录）。
   */
  recordPatrolAndEvaluation({ moduleCode, patrolResult, evaluation, markdownReport, kind = '巡检', actor = 'runner' }) {
    const now = new Date()
    const mod = this.getModule(moduleCode)

    if (patrolResult.app_version) {
      this.state.app_version = patrolResult.app_version
    }
    if (patrolResult.target_url) {
      this.state.target_url = patrolResult.target_url
    }
    this.state.updated_at = formatDateTime(now)

    // 1. 更新模块状态
    const passedGate = patrolResult.total > 0 && (
      patrolResult.is_full_suite
        ? patrolResult.score_pct >= patrolResult.target_pct
        : patrolResult.passed === patrolResult.total
    )
    if (passedGate) {
      if (mod.state !== 'enabled') mod.state = 'trial_passed'
      mod.missing = ''
    } else {
      mod.state = 'failed'
      mod.missing = sanitizeEvidence(patrolResult.evidence).slice(0, 240)
    }
    mod.updated_by = actor

    // 2. 若有完整用例结果并关联百分比指标，更新指标快照并追加日志（永不覆盖旧日志）
    let updatedMetric = null
    if (patrolResult.is_full_suite && mod.linked_id) {
      const m = this.state.metrics.find(x => x.id === mod.linked_id)
      if (m && m.unit === 'percent' && m.status !== 'tbd') {
        const prevNorm = m.norm_score
        const newScore = patrolResult.score_pct
        const passedTarget = newScore >= patrolResult.target_pct
        m.prev_norm_score = prevNorm
        m.current_num = newScore
        m.norm_score = newScore
        m.current_display = Number.isInteger(newScore) ? `${newScore}%` : `${newScore.toFixed(1)}%`
        m.target_display = `${patrolResult.target_pct}%`
        m.target_num = patrolResult.target_pct
        m.short_tag = '实测'
        m.version = this.state.app_version
        m.basis_count = `${patrolResult.total} 条用例`
        m.source = `固定用例巡检（${this.state.env}）· ${patrolResult.run_id}`
        m.sample_desc = `${patrolResult.total} 条固定用例通过 ${patrolResult.passed} 条（${m.current_display}）；仅反映测试样本。`
        m.raw_evidence = sanitizeEvidence(patrolResult.evidence)
        m.last_patrol_at = formatDateTime(now)

        if (prevNorm !== null && typeof prevNorm === 'number') {
          const diff = Number((newScore - prevNorm).toFixed(1))
          if (diff > 0) { m.delta_text = `+${diff}%`; m.delta_type = 'up' }
          else if (diff < 0) { m.delta_text = `${diff}%`; m.delta_type = 'down' }
          else { m.delta_text = '0%'; m.delta_type = 'flat' }
        }

        if (passedTarget) {
          m.status = 'ok'
          m.issue_title = m.metric_name
          if (m.handle_status === '已处理，待复查' || m.handle_status === '跟进中' || kind === '复查') {
            m.status_label = '复查达标'
            m.handle_status = '复查达标'
          } else {
            m.status_label = '达标'
          }
          m.gap_text = `达标 +${(newScore - patrolResult.target_pct).toFixed(1)}%`
        } else {
          m.status = 'fail'
          m.status_label = '未达标'
          if (m.handle_status === '复查达标' || m.handle_status === '无需处理') {
            m.handle_status = '未处理'
          }
          const firstFailed = patrolResult.cases.find(c => !c.passed)
          if (firstFailed) m.issue_title = sanitizeEvidence(firstFailed.name)
          m.gap_text = `差 ${(patrolResult.target_pct - newScore).toFixed(1)}%`
        }

        // 更新本地模型评估摘要与多模型分歧记录
        if (evaluation) {
          m.suggestion = sanitizeEvidence(evaluation.one_line_suggestion || m.suggestion)
          m.suggestion_pending = Boolean(evaluation.pending)
          m.ai_scores = evaluation.model_results.map(r => ({
            engine: r.engine,
            score_10: r.overall_score_10,
            status: r.status,
            summary: sanitizeEvidence(r.executive_summary || r.error || ''),
          }))
        }

        appendMetricLog(
          m,
          now,
          kind,
          `${m.current_display} / ${m.target_display} · ${m.status_label}（${patrolResult.passed}/${patrolResult.total} 用例通过，批次 ${patrolResult.run_id}）。`,
        )
        if (evaluation) {
          const enginesLabel = evaluation.model_results.map(r => `${r.engine}:${r.overall_score_10 ?? '未出分'}`).join(' / ')
          appendMetricLog(
            m,
            now,
            '本地 AI 评估',
            `[${enginesLabel}] ${sanitizeEvidence(evaluation.one_line_suggestion)}（报告 ${patrolResult.run_id}）`,
          )
        }
        updatedMetric = m
      }
    }

    // 3. 保存完整 Markdown 深度评估报告（按 run_id 追加）
    let reportRecord = null
    if (evaluation && markdownReport) {
      const mdFilename = `${patrolResult.run_id}_${mod.code}.md`
      const mdFullPath = path.join(this.reportsDir, mdFilename)
      fs.writeFileSync(mdFullPath, markdownReport, 'utf8')
      reportRecord = {
        run_id: patrolResult.run_id,
        module_code: mod.code,
        module_name: `${mod.category} · ${mod.name}`,
        target_url: patrolResult.target_url,
        app_version: this.state.app_version,
        created_at: formatDateTime(now),
        evaluator_mode: evaluation.mode,
        overall_score_10: evaluation.overall_score_10,
        divergence_alert: evaluation.divergence_alert,
        divergence_gap_10: evaluation.divergence_gap_10,
        patrol_result: patrolResult,
        evaluation,
        markdown_path: mdFullPath,
        markdown: markdownReport,
      }
      this.state.reports.unshift(reportRecord)
      if (this.state.reports.length > 50) {
        this.state.reports = this.state.reports.slice(0, 50)
      }
    }

    this._save()
    return { module: mod, metric: updatedMetric, report: reportRecord }
  }

  /**
   * 写入全站浏览器扫描 + 本地模型深度评估报告（不依赖单个模块记录）。
   */
  recordFullSiteScan({ patrolResult, evaluation, markdownReport }) {
    const now = new Date()
    if (patrolResult.app_version) this.state.app_version = patrolResult.app_version
    if (patrolResult.target_url) this.state.target_url = patrolResult.target_url
    this.state.updated_at = formatDateTime(now)

    const mdFilename = `${patrolResult.run_id}_full_site.md`
    const mdFullPath = path.join(this.reportsDir, mdFilename)
    fs.writeFileSync(mdFullPath, markdownReport || '', 'utf8')

    const reportRecord = {
      run_id: patrolResult.run_id,
      module_code: 'full_site',
      module_name: patrolResult.module_name || '全站扫描',
      target_url: patrolResult.target_url,
      app_version: this.state.app_version,
      created_at: formatDateTime(now),
      evaluator_mode: evaluation?.mode || 'none',
      overall_score_10: evaluation?.overall_score_10 ?? null,
      divergence_alert: Boolean(evaluation?.divergence_alert),
      divergence_gap_10: evaluation?.divergence_gap_10 ?? null,
      patrol_result: patrolResult,
      evaluation,
      markdown_path: mdFullPath,
      markdown: markdownReport || '',
    }
    this.state.reports.unshift(reportRecord)
    if (this.state.reports.length > 50) {
      this.state.reports = this.state.reports.slice(0, 50)
    }
    this._save()
    return { report: reportRecord }
  }
}

export function calcRadar(metrics) {
  const calc = axis => {
    const valid = metrics.filter(m => m.axis === axis && typeof m.norm_score === 'number')
    if (!valid.length) return { score: null, prev: null }
    const avg = valid.reduce((s, x) => s + x.norm_score, 0) / valid.length
    const prevValid = valid.filter(x => typeof x.prev_norm_score === 'number')
    const prev = prevValid.length
      ? prevValid.reduce((s, x) => s + x.prev_norm_score, 0) / prevValid.length
      : null
    return {
      score: Number(avg.toFixed(1)),
      prev: prev !== null ? Number(prev.toFixed(1)) : null,
    }
  }
  return {
    product: calc('product'),
    business: calc('business'),
    tech: calc('tech'),
  }
}

function appendMetricLog(metric, dateObj, kind, text) {
  const dateStr = formatDate(dateObj)
  const timeStr = formatTime(dateObj)
  if (!Array.isArray(metric.logs)) metric.logs = []
  let day = metric.logs.find(d => d.date === dateStr)
  if (!day) {
    day = { date: dateStr, entries: [] }
    metric.logs.unshift(day)
  }
  day.entries.push({ time: timeStr, kind, text })
}

export function formatDate(d) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function formatTime(d) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function formatDateTime(d) {
  return `${formatDate(d)} ${formatTime(d)}`
}
