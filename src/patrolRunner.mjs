import crypto from 'node:crypto'
import { sanitizeEvidence, validatePatrolTarget } from './envGuard.mjs'

function newRunId(now = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('')
  const rand = crypto.randomBytes(2).toString('hex')
  return `PSIM_${stamp}_${rand}`
}

async function timedFetch(url, options = {}, timeoutMs = 10000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const t0 = Date.now()
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal })
    const text = await res.text()
    return {
      ok: true,
      status: res.status,
      elapsedMs: Date.now() - t0,
      text,
      headers: Object.fromEntries(res.headers.entries()),
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      elapsedMs: Date.now() - t0,
      error: err?.name === 'AbortError' ? `请求超时 (${timeoutMs}ms)` : String(err?.message || err),
      text: '',
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 固定用例巡检执行器（确定性可复算，不依赖大模型算分）。
 * 1. 先过 validatePatrolTarget 硬闸（严禁访问正式域 env.magispeed.com）。
 * 2. 对 emp_profile 执行 10 条固定用例；其他模块执行 4 条只读连通性与配置核对用例。
 */
export async function runFixedPatrol({ moduleRecord, targetUrl, authToken = process.env.SCORE_STAGING_TOKEN || '' }) {
  const origin = validatePatrolTarget(targetUrl)
  const now = new Date()
  const runId = newRunId(now)
  const isFullSuite = moduleRecord.code === 'emp_profile'

  const cases = []
  const latencies = []
  let appVersion = 'staging'

  const addCase = (caseId, name, passed, detail, latencyMs = null) => {
    cases.push({
      case_id: caseId,
      name,
      passed: Boolean(passed),
      detail: sanitizeEvidence(detail),
      latency_ms: latencyMs,
    })
    if (typeof latencyMs === 'number') latencies.push(latencyMs)
  }

  // 共用探活：/healthz
  const health = await timedFetch(`${origin}/healthz`)
  let healthJSON = null
  if (health.ok && health.status === 200) {
    try { healthJSON = JSON.parse(health.text) } catch { /* ignore */ }
  }
  if (healthJSON?.data?.app_version) {
    appVersion = String(healthJSON.data.app_version)
  }

  if (isFullSuite) {
    // #EMP-01 健康检查
    const hOk = health.ok && health.status === 200 && healthJSON?.data?.ok === true
    addCase(
      '#EMP-01',
      '测试环境健康检查 (/healthz)',
      hOk,
      hOk
        ? `HTTP 200, app_version=${appVersion}, state=${healthJSON?.data?.state}, 耗时 ${health.elapsedMs}ms`
        : `健康检查异常: status=${health.status} ${health.error || ''}`,
      health.elapsedMs,
    )

    // #EMP-02 非生产版本标识核验
    const isStagingVer = appVersion.startsWith('staging') || appVersion.startsWith('dev') || origin.includes('localhost') || origin.includes('127.0.0.1')
    addCase(
      '#EMP-02',
      '测试环境版本与隔离标识校验',
      hOk && isStagingVer,
      `当前版本标识 ${appVersion}（目标 ${origin}）`,
    )

    // #EMP-03 Web 首页入口与首包响应
    const rootRes = await timedFetch(`${origin}/`)
    const rootOk = rootRes.ok && rootRes.status === 200 && rootRes.text.includes('id="app"')
    addCase(
      '#EMP-03',
      'Web 前端入口可达性与首包耗时',
      rootOk,
      rootOk
        ? `HTTP 200, 包含 #app 挂载点, 耗时 ${rootRes.elapsedMs}ms`
        : `入口异常: status=${rootRes.status} ${rootRes.error || ''}`,
      rootRes.elapsedMs,
    )

    // #EMP-04 员工档案接口未登录拦截校验（防越权泄露）
    const empUnauth = await timedFetch(`${origin}/api/hr/employees`)
    const empAuthBlocked = empUnauth.ok && (empUnauth.status === 401 || empUnauth.status === 403)
    addCase(
      '#EMP-04',
      '员工档案接口未鉴权拦截校验',
      empAuthBlocked,
      empAuthBlocked
        ? `未登录请求返回 HTTP ${empUnauth.status}，未泄露人员数据（${empUnauth.elapsedMs}ms）`
        : `预期 401/403，实际 status=${empUnauth.status} ${empUnauth.error || ''}`,
      empUnauth.elapsedMs,
    )

    // #EMP-05 系统评分接口未登录拦截校验
    const ssUnauth = await timedFetch(`${origin}/api/admin/system-score/overview`)
    const ssBlocked = ssUnauth.ok && (ssUnauth.status === 401 || ssUnauth.status === 403)
    addCase(
      '#EMP-05',
      '超管系统评分接口鉴权边界校验',
      ssBlocked,
      ssBlocked
        ? `未登录请求返回 HTTP ${ssUnauth.status}（${ssUnauth.elapsedMs}ms）`
        : `预期 401/403，实际 status=${ssUnauth.status} ${ssUnauth.error || ''}`,
      ssUnauth.elapsedMs,
    )

    // #EMP-06 模块路由与角色权限矩阵完整度
    const cfgOk = Boolean(moduleRecord.route && moduleRecord.roles && moduleRecord.roles !== '待确认')
    addCase(
      '#EMP-06',
      '模块路由与角色权限矩阵核对',
      cfgOk,
      cfgOk ? `已登记路由 ${moduleRecord.route}；角色范围：${moduleRecord.roles}` : '路由或角色范围缺失',
    )

    // #EMP-07 证据脱敏边界自检
    const sample = sanitizeEvidence('phone=13800138000 id=440301199001011234 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9 password=abc')
    const redactOk = !sample.includes('13800138000') && !sample.includes('440301199001011234') && !sample.includes('eyJhbGciOiJIUzI1NiJ9') && !sample.includes('=abc')
    addCase(
      '#EMP-07',
      '巡检证据脱敏边界校验',
      redactOk,
      redactOk ? '手机号、身份证号、Bearer 令牌与密码字面量均已拦截脱敏' : '脱敏规则存在漏网字段',
    )

    // #EMP-08 正式域名 env.magispeed.com 拦截自检
    let prodBlocked = false
    try {
      validatePatrolTarget('https://env.magispeed.com')
    } catch {
      prodBlocked = true
    }
    addCase(
      '#EMP-08',
      '正式域名硬隔离白名单自检',
      prodBlocked,
      prodBlocked ? 'env.magispeed.com 已被执行端硬闸拒绝' : '正式域名拦截失效',
    )

    // #EMP-09 登录页路由响应与耗时目标（<= 1500ms）
    const loginRes = await timedFetch(`${origin}/login`)
    const loginOk = loginRes.ok && loginRes.status === 200 && loginRes.elapsedMs <= 1500
    addCase(
      '#EMP-09',
      '登录入口响应与首屏耗时达标校验',
      loginOk,
      loginRes.ok
        ? `HTTP ${loginRes.status}, 耗时 ${loginRes.elapsedMs}ms（目标 <= 1500ms）`
        : `请求异常: ${loginRes.error}`,
      loginRes.elapsedMs,
    )

    // #EMP-10 鉴权态员工列表只读探活（若提供测试 token 则真查列表，否则校验登录接口结构）
    if (authToken) {
      const authed = await timedFetch(`${origin}/api/admin/employees?page=1&page_size=5`, {
        headers: { Authorization: `Bearer ${authToken}` },
      })
      const authedOk = authed.ok && authed.status === 200 && authed.elapsedMs <= 2000
      addCase(
        '#EMP-10',
        '专用测试账号员工档案只读接口校验',
        authedOk,
        authedOk
          ? `HTTP 200, 耗时 ${authed.elapsedMs}ms（响应已脱敏，未写入业务表）`
          : `鉴权查询未通过: status=${authed.status} ${authed.error || ''}`,
        authed.elapsedMs,
      )
    } else {
      const metaRes = await timedFetch(`${origin}/api/public/brand`)
      const metaOk = metaRes.ok && (metaRes.status === 200 || metaRes.status === 401 || metaRes.status === 404)
      addCase(
        '#EMP-10',
        '只读公开元数据与无凭证安全边界校验',
        metaOk,
        `未配置 SCORE_STAGING_TOKEN，走只读安全探活：HTTP ${metaRes.status}（${metaRes.elapsedMs}ms），未触发写操作`,
        metaRes.elapsedMs,
      )
    }
  } else {
    // 通用只读试跑（4 条）
    addCase('#GEN-01', '环境与目标白名单校验', true, `目标 ${origin} 位于测试白名单内`)
    addCase('#GEN-02', '模块路由登记校验', Boolean(moduleRecord.route), `路由 ${moduleRecord.route || '缺失'}`)
    addCase(
      '#GEN-03',
      '角色权限范围配置校验',
      Boolean(moduleRecord.roles && moduleRecord.roles !== '待确认'),
      moduleRecord.roles || '未配置',
    )
    const hOk = health.ok && health.status === 200
    addCase(
      '#GEN-04',
      '测试服务健康探活 (/healthz)',
      hOk,
      hOk ? `HTTP 200, app_version=${appVersion}, 耗时 ${health.elapsedMs}ms` : `探活未连通: status=${health.status} ${health.error || ''}`,
      health.elapsedMs,
    )
  }

  const passed = cases.filter(c => c.passed).length
  const total = cases.length
  const scorePct = total > 0 ? Math.round((passed / total) * 1000) / 10 : 0
  const failedList = cases.filter(c => !c.passed).map(c => `${c.case_id} ${c.name}（${c.detail}）`)
  const avgLatencyMs = latencies.length
    ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
    : null

  let evidence = `批次 ${runId}（目标 ${origin}，版本 ${appVersion}）：固定用例 ${total} 条通过 ${passed} 条（${scorePct}%）`
  if (avgLatencyMs !== null) evidence += `，平均响应 ${avgLatencyMs}ms`
  evidence += '。'
  if (failedList.length) {
    evidence += ` 未通过项：${failedList.join('；')}`
  }

  return {
    run_id: runId,
    module_code: moduleRecord.code,
    module_name: `${moduleRecord.category} · ${moduleRecord.name}`,
    route: moduleRecord.route,
    target_url: origin,
    app_version: appVersion,
    is_full_suite: isFullSuite,
    passed,
    total,
    score_pct: scorePct,
    target_pct: 95,
    avg_latency_ms: avgLatencyMs,
    cases,
    evidence: sanitizeEvidence(evidence),
    executed_at: now.toISOString(),
  }
}
