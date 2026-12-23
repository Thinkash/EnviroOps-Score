import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { sanitizeEvidence, validatePatrolTarget } from './envGuard.mjs'

const BROWSER_CANDIDATES = [
  process.env.SCORE_BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean)

function findBrowserExecutable() {
  for (const p of BROWSER_CANDIDATES) {
    if (p && fs.existsSync(p)) return p
  }
  throw new Error('未找到本机 Edge 或 Chrome 浏览器，请在 .env 中配置 SCORE_BROWSER_PATH')
}

function newScanId(now = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  const stamp = [
    now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate()),
    pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds()),
  ].join('')
  return `SCAN_${stamp}_${crypto.randomBytes(2).toString('hex')}`
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1))
  return Math.round(sortedNums[idx])
}

/**
 * 全站无头浏览器深度扫描器（仅允许测试环境）：
 *  1. 用专用测试账号走真实登录页登录（账号密码仅在本地浏览器内存使用，绝不入库、绝不传给 AI）
 *  2. 自动从侧边栏发现当前角色全部可达菜单路由，逐页访问
 *  3. 每页采集：真实加载耗时 / FCP / 白屏检测 / JS 控制台报错 / 4xx-5xx 接口失败 /
 *     悬浮球遮挡主按钮 / 顶栏胶囊竖排挤压 / 宽表横向裁切 / 未汉化英文报错 / 关键 KPI 数值快照 / 截图
 */
export async function runFullSiteScan({
  targetUrl,
  account,
  screenshotsRoot,
  maxPages = Number(process.env.SCORE_MAX_PAGES || 28),
  pageTimeoutMs = 15000,
}) {
  const origin = validatePatrolTarget(targetUrl)
  if (!account || !account.user || !account.pass) {
    throw new Error('缺少测试端登录账号，请在 e:\\github\\EnviroOps-Score\\.env 中填写 SCORE_LOGIN_USER 与 SCORE_LOGIN_PASS')
  }

  const executablePath = findBrowserExecutable()
  const now = new Date()
  const runId = newScanId(now)
  const shotDir = path.join(screenshotsRoot, runId)
  fs.mkdirSync(shotDir, { recursive: true })

  // 先取测试端版本号
  let appVersion = 'staging'
  try {
    const hz = await fetch(`${origin}/healthz`)
    if (hz.ok) {
      const j = await hz.json()
      if (j?.data?.app_version) appVersion = String(j.data.app_version)
    }
  } catch { /* ignore */ }

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--disable-gpu', '--no-sandbox'],
  })

  const pageReports = []
  const cases = []
  let loginOk = false
  let loginDetail = ''
  let discoveredRoutes = []

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      ignoreHTTPSErrors: false,
    })
    const page = await context.newPage()

    // Step 1: 访问登录页并执行真实登录
    const tLogin0 = Date.now()
    await page.goto(`${origin}/login`, { waitUntil: 'networkidle', timeout: pageTimeoutMs })
    const loginLoadMs = Date.now() - tLogin0

    // 检查登录页脚部版本粘连等瑕疵
    const loginPageInspect = await page.evaluate(() => {
      const bodyText = document.body.innerText || ''
      const versionGlued = /有限公司[a-z]+-[0-9a-f]{6,}/i.test(bodyText)
      const hasDemoBtn = /体验|演示/.test(bodyText)
      return { versionGlued, hasDemoBtn }
    })

    // 填写账号密码（兼容常见 Element Plus / 原生登录表单）
    const userInput = page.locator('input[type="text"], input[autocomplete="username"], input[placeholder*="账号"], input[placeholder*="手机"]').first()
    const passInput = page.locator('input[type="password"]').first()
    await userInput.waitFor({ state: 'visible', timeout: 8000 })
    await userInput.fill(account.user)
    await passInput.fill(account.pass)

    const submitBtn = page.locator('button[type="submit"], button.el-button--primary, button:has-text("登录")').first()
    await submitBtn.click()

    try {
      await page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 12000 })
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
      loginOk = true
      loginDetail = `角色「${account.label}」登录成功，落地页 ${new URL(page.url()).pathname}（登录页加载 ${loginLoadMs}ms）`
    } catch {
      const errText = await page.evaluate(() => (document.body.innerText || '').slice(0, 200))
      loginDetail = `登录未跳转离开 /login：${sanitizeEvidence(errText)}`
    }

    cases.push({
      case_id: '#SCAN-LOGIN',
      name: `测试账号真实登录（${account.label}）`,
      passed: loginOk,
      latency_ms: loginLoadMs,
      detail: sanitizeEvidence(loginDetail),
    })

    if (!loginOk) {
      return buildScanSummary({
        runId, origin, appVersion, account, now, cases, pageReports, loginPageInspect,
      })
    }

    // Step 2: 从当前登录态侧边栏自动发现全部菜单路由
    const landingPath = new URL(page.url()).pathname
    discoveredRoutes = await page.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll('aside a[href], .sidebar a[href], nav a[href]'))
      const seen = new Set()
      const list = []
      for (const a of anchors) {
        const href = a.getAttribute('href') || ''
        if (!href.startsWith('/') || href.startsWith('/login') || seen.has(href)) continue
        seen.add(href)
        const label = (a.textContent || '').replace(/\s+/g, ' ').trim()
        list.push({ path: href, label: label || href })
      }
      return list
    })

    if (!discoveredRoutes.some(r => r.path === landingPath)) {
      discoveredRoutes.unshift({ path: landingPath, label: '落地首页' })
    }
    const targetRoutes = discoveredRoutes.slice(0, maxPages)

    // Step 3: 逐页巡检（采集性能、白屏、报错、UI 遮挡/挤压/裁切、未汉化文案、KPI 数值快照、截图）
    for (let i = 0; i < targetRoutes.length; i++) {
      const rt = targetRoutes[i]
      const consoleErrors = []
      const apiFailures = []
      let slowestApiMs = 0

      const onConsole = msg => {
        if (msg.type() === 'error') {
          const txt = msg.text() || ''
          const locUrl = msg.location()?.url || ''
          const isThirdParty = locUrl && !locUrl.startsWith(origin)
          if (isThirdParty || txt.includes('cloudflareinsights.com')) return
          // 忽略第三方 beacon 导致的裸 ERR_CONNECTION_CLOSED（无同源失败接口时）
          if (txt === 'Failed to load resource: net::ERR_CONNECTION_CLOSED' && !locUrl.startsWith(origin)) return
          consoleErrors.push(sanitizeEvidence(txt).slice(0, 200))
        }
      }
      const onPageError = err => {
        consoleErrors.push(sanitizeEvidence(err?.message || String(err)).slice(0, 200))
      }
      const onResponse = res => {
        const url = res.url()
        if (!url.startsWith(origin)) return
        if (res.status() >= 400) {
          const p = new URL(url).pathname
          apiFailures.push(`${res.status()} ${p}`)
        }
      }

      page.on('console', onConsole)
      page.on('pageerror', onPageError)
      page.on('response', onResponse)

      const t0 = Date.now()
      let navError = ''
      try {
        await page.goto(`${origin}${rt.path}`, { waitUntil: 'domcontentloaded', timeout: pageTimeoutMs })
        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
        await page.waitForTimeout(500)
      } catch (err) {
        navError = sanitizeEvidence(err?.message || String(err))
      }
      const loadMs = Date.now() - t0

      page.off('console', onConsole)
      page.off('pageerror', onPageError)
      page.off('response', onResponse)

      // DOM 与 UI 健康检查
      const domCheck = await page.evaluate(() => {
        const main = document.querySelector('main, .main, .eo-page, .page-body') || document.body
        const rawText = (main.innerText || '').trim()
        const textLen = rawText.length
        const hasVisual = Boolean(main.querySelector('table, canvas, svg, .el-card, .el-table, .el-empty, .amap-container'))
        const whiteScreen = textLen < 20 && !hasVisual

        // 横向溢出
        const pageOverflowX = document.documentElement.scrollWidth > window.innerWidth + 6

        // 宽表横向滚动裁切检测
        let clippedTables = 0
        for (const wrap of document.querySelectorAll('.el-table__body-wrapper, .ss-table-wrap, .table-wrap')) {
          if (wrap.scrollWidth > wrap.clientWidth + 16) clippedTables++
        }

        // 悬浮球 / 固定浮层遮挡主操作按钮或分页输入框检测
        const overlaps = []
        const fixedEls = Array.from(document.querySelectorAll('body *')).filter(el => {
          const cs = getComputedStyle(el)
          if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') return false
          const r = el.getBoundingClientRect()
          return r.width >= 24 && r.height >= 24 && r.width <= 120 && r.height <= 120
        })
        const primaryTargets = Array.from(document.querySelectorAll('.el-button--primary, button[type="submit"], .el-pagination__editor input'))
        for (const f of fixedEls) {
          const fr = f.getBoundingClientRect()
          for (const tgt of primaryTargets) {
            const tr = tgt.getBoundingClientRect()
            if (tr.width <= 0 || tr.height <= 0) continue
            const hit = !(fr.right <= tr.left || fr.left >= tr.right || fr.bottom <= tr.top || fr.top >= tr.bottom)
            if (hit) {
              overlaps.push(`悬浮元素遮挡「${(tgt.textContent || tgt.getAttribute('aria-label') || '按钮').trim().slice(0, 20)}」`)
            }
          }
        }

        // 顶栏胶囊竖排挤压检测（高度 > 44 且宽度 < 90）
        const squishedPills = []
        for (const el of document.querySelectorAll('header a, header button, .topbar a, .topbar button, .topbar .el-tag')) {
          const r = el.getBoundingClientRect()
          const txt = (el.textContent || '').trim()
          if (txt.length >= 4 && r.height > 44 && r.width > 0 && r.width < 95) {
            squishedPills.push(`「${txt.slice(0, 18)}」(${Math.round(r.width)}x${Math.round(r.height)}px)`)
          }
        }

        // 未汉化英文错误 / 内部代号 / 测试脏数据关键词扫描
        const rawEnglishHits = []
        const patterns = [
          /\b[a-z_]+\s+is required\b/i,
          /Request failed with status code/i,
          /\binternal server error\b/i,
          /\bundefined\b/,
          /\bNaN\b/,
          /\bhy3\b/,
        ]
        for (const re of patterns) {
          const m = rawText.match(re)
          if (m) rawEnglishHits.push(m[0])
        }

        // 提取页面 KPI / 摘要数字片段（供跨页口径一致性比对）
        const kpiSnippets = []
        for (const card of document.querySelectorAll('.kpi-card, .stat-card, .eo-kpi, .el-statistic, .card')) {
          const t = (card.innerText || '').replace(/\s+/g, ' ').trim()
          if (t && t.length <= 90 && /\d/.test(t)) {
            kpiSnippets.push(t)
          }
          if (kpiSnippets.length >= 6) break
        }

        // 真实浏览器 FCP
        let fcpMs = null
        const paints = performance.getEntriesByType('paint')
        const fcp = paints.find(p => p.name === 'first-contentful-paint')
        if (fcp) fcpMs = Math.round(fcp.startTime)

        return {
          title: (document.querySelector('header h2, header h1, .topbar h2, h1')?.textContent || '').trim(),
          textLen,
          whiteScreen,
          pageOverflowX,
          clippedTables,
          overlaps: overlaps.slice(0, 4),
          squishedPills: squishedPills.slice(0, 4),
          rawEnglishHits: [...new Set(rawEnglishHits)],
          kpiSnippets,
          fcpMs,
        }
      }).catch(() => ({
        title: '', textLen: 0, whiteScreen: true, pageOverflowX: false, clippedTables: 0,
        overlaps: [], squishedPills: [], rawEnglishHits: [], kpiSnippets: [], fcpMs: null,
      }))

      // 保存脱敏页面截图
      const safeName = rt.path.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '') || 'root'
      const shotPath = path.join(shotDir, `${String(i + 1).padStart(2, '0')}_${safeName}.png`)
      await page.screenshot({ path: shotPath, fullPage: false }).catch(() => {})

      const defects = []
      if (navError) defects.push(`导航异常: ${navError}`)
      if (domCheck.whiteScreen) defects.push('疑似白屏（主内容区无文本且无图表/表格）')
      if (apiFailures.length) defects.push(`接口报错 ${apiFailures.length} 处: ${apiFailures.slice(0, 3).join(', ')}`)
      if (consoleErrors.length) defects.push(`控制台报错 ${consoleErrors.length} 处: ${consoleErrors[0]}`)
      if (domCheck.overlaps.length) defects.push(`遮挡: ${domCheck.overlaps.join('；')}`)
      if (domCheck.squishedPills.length) defects.push(`顶栏挤压: ${domCheck.squishedPills.join('；')}`)
      if (domCheck.rawEnglishHits.length) defects.push(`未汉化/内部词: ${domCheck.rawEnglishHits.join(', ')}`)
      if (domCheck.pageOverflowX) defects.push('页面出现横向滚动溢出')

      const pagePassed = !navError && !domCheck.whiteScreen && apiFailures.length === 0 && consoleErrors.length === 0 && domCheck.overlaps.length === 0 && domCheck.squishedPills.length === 0

      const report = {
        path: rt.path,
        label: rt.label,
        title: sanitizeEvidence(domCheck.title),
        load_ms: loadMs,
        fcp_ms: domCheck.fcpMs,
        slowest_api_ms: slowestApiMs,
        passed: pagePassed,
        white_screen: domCheck.whiteScreen,
        page_overflow_x: domCheck.pageOverflowX,
        clipped_tables: domCheck.clippedTables,
        overlaps: domCheck.overlaps,
        squished_pills: domCheck.squishedPills,
        raw_english_hits: domCheck.rawEnglishHits,
        console_errors: consoleErrors.slice(0, 5),
        api_failures: apiFailures.slice(0, 5),
        kpi_snippets: domCheck.kpiSnippets.map(sanitizeEvidence),
        defects: defects.map(sanitizeEvidence),
        screenshot: shotPath,
      }
      pageReports.push(report)

      cases.push({
        case_id: `#PAGE-${String(i + 1).padStart(2, '0')}`,
        name: `${rt.label} (${rt.path})`,
        passed: pagePassed,
        latency_ms: loadMs,
        detail: pagePassed
          ? `加载 ${loadMs}ms${domCheck.fcpMs ? ` (FCP ${domCheck.fcpMs}ms)` : ''}，无报错/白屏/遮挡${domCheck.clippedTables ? `，宽表横向滚动 ${domCheck.clippedTables} 处` : ''}`
          : defects.join('；'),
      })
    }

    return buildScanSummary({
      runId, origin, appVersion, account, now, cases, pageReports, loginPageInspect,
    })
  } finally {
    await browser.close().catch(() => {})
  }
}

function buildScanSummary({ runId, origin, appVersion, account, now, cases, pageReports, loginPageInspect }) {
  const passed = cases.filter(c => c.passed).length
  const total = cases.length
  const scorePct = total > 0 ? Math.round((passed / total) * 1000) / 10 : 0
  const loadTimes = pageReports.map(p => p.load_ms).filter(n => typeof n === 'number').sort((a, b) => a - b)
  const avgLatencyMs = loadTimes.length ? Math.round(loadTimes.reduce((a, b) => a + b, 0) / loadTimes.length) : null
  const p75Ms = percentile(loadTimes, 75)
  const p95Ms = percentile(loadTimes, 95)

  const defectPages = pageReports.filter(p => !p.passed)
  let evidence = `全站扫描 ${runId}（角色 ${account.label}，版本 ${appVersion}，共扫 ${pageReports.length} 页）：${passed}/${total} 项通过（${scorePct}%）`
  if (p95Ms !== null) evidence += `，页面加载 P75 ${p75Ms}ms / P95 ${p95Ms}ms`
  evidence += '。'
  if (defectPages.length) {
    evidence += ` 异常页（${defectPages.length}）：${defectPages.slice(0, 5).map(p => `${p.label}(${p.defects[0]})`).join('；')}`
  }

  return {
    run_id: runId,
    module_code: 'full_site',
    module_name: `全站扫描（${account.label} · ${pageReports.length} 页）`,
    route: pageReports[0]?.path || '/',
    target_url: origin,
    app_version: appVersion,
    is_full_suite: true,
    is_full_site_scan: true,
    role_label: account.label,
    passed,
    total,
    score_pct: scorePct,
    target_pct: 95,
    avg_latency_ms: avgLatencyMs,
    p75_ms: p75Ms,
    p95_ms: p95Ms,
    login_page_inspect: loginPageInspect,
    pages_scanned: pageReports.length,
    pages: pageReports,
    cases,
    evidence: sanitizeEvidence(evidence),
    executed_at: now.toISOString(),
  }
}
