import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScoreStore, formatDateTime } from './store.mjs'
import { runFixedPatrol } from './patrolRunner.mjs'
import { runFullSiteScan } from './siteScanner.mjs'
import { runLocalEvaluation, EVALUATOR_MODES } from './localEvaluators.mjs'
import { renderDetailedMarkdownReport } from './reportRenderer.mjs'
import { getTargetUrl } from './envGuard.mjs'
import { loadDotEnv, getConfiguredAccounts } from './dotenv.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
loadDotEnv(ROOT_DIR)
const PUBLIC_DIR = path.join(ROOT_DIR, 'public')
const DATA_DIR = path.join(ROOT_DIR, 'data')

function readJSONBody(req) {
  return new Promise((resolve, reject) => {
    let buf = ''
    req.on('data', chunk => {
      buf += chunk.toString('utf8')
      if (buf.length > 2 * 1024 * 1024) {
        reject(new Error('请求体过大'))
      }
    })
    req.on('end', () => {
      if (!buf.trim()) return resolve({})
      try { resolve(JSON.parse(buf)) } catch { reject(new Error('无效的 JSON 请求体')) }
    })
    req.on('error', reject)
  })
}

function sendJSON(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

export function createServer({ dataDir = DATA_DIR, customInvokers = null } = {}) {
  const store = new ScoreStore(dataDir)

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = urlObj.pathname

    try {
      // Static single-page dashboard
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        const accounts = getConfiguredAccounts().map(a => ({ role: a.role, label: a.label }))
        return sendJSON(res, 200, {
          ok: true,
          service: 'enviroops-score',
          target_url: getTargetUrl(),
          evaluators: ['claude', 'codex', 'dual'],
          accounts_configured: accounts,
        })
      }

      if (req.method === 'POST' && pathname === '/api/scan/full') {
        const body = await readJSONBody(req)
        const accounts = getConfiguredAccounts()
        if (!accounts.length) {
          return sendJSON(res, 400, { error: '尚未配置测试端账号，请在 e:\\github\\EnviroOps-Score\\.env 填写 SCORE_LOGIN_USER 和 SCORE_LOGIN_PASS' })
        }
        const chosen = body.role ? (accounts.find(a => a.role === body.role) || accounts[0]) : accounts[0]
        const evaluatorMode = EVALUATOR_MODES.has(body.evaluator) ? body.evaluator : 'claude'
        const skipAI = body.skip_ai === true
        const patrolResult = await runFullSiteScan({
          targetUrl: body.target_url,
          account: chosen,
          screenshotsRoot: path.join(dataDir, 'screenshots'),
          maxPages: Number(body.max_pages || process.env.SCORE_MAX_PAGES || 28),
        })
        let evaluation = null
        let markdown = ''
        if (!skipAI) {
          evaluation = await runLocalEvaluation({
            mode: evaluatorMode,
            patrolResult,
            overviewSnapshot: store.getOverview(),
            extraNotes: body.extra_notes || '',
            customInvokers,
          })
          markdown = renderDetailedMarkdownReport({
            patrolResult,
            evaluation,
            createdAt: formatDateTime(new Date()),
          })
        }
        const saved = store.recordFullSiteScan({ patrolResult, evaluation, markdownReport: markdown })
        return sendJSON(res, 200, { patrol: patrolResult, evaluation, report: saved.report })
      }

      if (req.method === 'GET' && pathname === '/api/overview') {
        return sendJSON(res, 200, store.getOverview())
      }

      // Metrics routes
      if (pathname.startsWith('/api/metrics/')) {
        const parts = pathname.slice('/api/metrics/'.length).split('/').filter(Boolean).map(decodeURIComponent)
        const id = parts[0]
        if (!id) return sendJSON(res, 404, { error: 'not found' })

        if (parts.length === 1 && req.method === 'GET') {
          return sendJSON(res, 200, store.getMetric(id))
        }
        if (parts.length === 2 && parts[1] === 'handle' && req.method === 'POST') {
          const body = await readJSONBody(req)
          const updated = store.saveHandle(id, body, body.actor || '超管')
          return sendJSON(res, 200, updated)
        }
        if (parts.length === 2 && parts[1] === 'recheck' && req.method === 'POST') {
          const body = await readJSONBody(req)
          const metric = store.getMetric(id)
          if (metric.module_code !== 'emp_profile') {
            return sendJSON(res, 400, { error: '该模块暂未接入完整固定用例集，当前仅「人 · 员工档案」支持实测复查' })
          }
          const mod = store.getModule(metric.module_code)
          const evaluatorMode = EVALUATOR_MODES.has(body.evaluator) ? body.evaluator : 'claude'
          const patrolResult = await runFixedPatrol({ moduleRecord: mod, targetUrl: body.target_url })
          const evaluation = await runLocalEvaluation({
            mode: evaluatorMode,
            patrolResult,
            overviewSnapshot: store.getOverview(),
            extraNotes: body.extra_notes || '',
            customInvokers,
          })
          const markdown = renderDetailedMarkdownReport({
            patrolResult,
            evaluation,
            createdAt: formatDateTime(new Date()),
          })
          const saved = store.recordPatrolAndEvaluation({
            moduleCode: mod.code,
            patrolResult,
            evaluation,
            markdownReport: markdown,
            kind: '复查',
            actor: body.actor || '超管',
          })
          return sendJSON(res, 200, {
            metric: saved.metric,
            patrol: patrolResult,
            evaluation,
            report: saved.report,
          })
        }
      }

      // Modules routes
      if (pathname.startsWith('/api/modules/')) {
        const parts = pathname.slice('/api/modules/'.length).split('/').filter(Boolean).map(decodeURIComponent)
        const code = parts[0]
        if (!code) return sendJSON(res, 404, { error: 'not found' })

        if (parts.length === 1 && req.method === 'PUT') {
          const body = await readJSONBody(req)
          const updated = store.configureModule(code, body, body.actor || '超管')
          return sendJSON(res, 200, updated)
        }
        if (parts.length === 2 && parts[1] === 'enable' && req.method === 'POST') {
          const body = await readJSONBody(req)
          const updated = store.enableModule(code, body.actor || '超管')
          return sendJSON(res, 200, updated)
        }
        if (parts.length === 2 && parts[1] === 'trial' && req.method === 'POST') {
          const body = await readJSONBody(req)
          const mod = store.getModule(code)
          const evaluatorMode = EVALUATOR_MODES.has(body.evaluator) ? body.evaluator : 'claude'
          const skipAI = body.skip_ai === true
          const patrolResult = await runFixedPatrol({ moduleRecord: mod, targetUrl: body.target_url })
          let evaluation = null
          let markdown = null
          if (!skipAI) {
            evaluation = await runLocalEvaluation({
              mode: evaluatorMode,
              patrolResult,
              overviewSnapshot: store.getOverview(),
              extraNotes: body.extra_notes || '',
              customInvokers,
            })
            markdown = renderDetailedMarkdownReport({
              patrolResult,
              evaluation,
              createdAt: formatDateTime(new Date()),
            })
          }
          const saved = store.recordPatrolAndEvaluation({
            moduleCode: mod.code,
            patrolResult,
            evaluation,
            markdownReport: markdown,
            kind: '试跑',
            actor: body.actor || '超管',
          })
          return sendJSON(res, 200, {
            module: saved.module,
            metric: saved.metric,
            patrol: patrolResult,
            evaluation,
            report: saved.report,
          })
        }
      }

      // Detailed Markdown reports routes
      if (pathname.startsWith('/api/reports/')) {
        const parts = pathname.slice('/api/reports/'.length).split('/').filter(Boolean).map(decodeURIComponent)
        const runId = parts[0]
        if (!runId) return sendJSON(res, 404, { error: 'not found' })
        const rep = store.getReport(runId)
        if (parts.length === 1 && req.method === 'GET') {
          return sendJSON(res, 200, rep)
        }
        if (parts.length === 2 && parts[1] === 'markdown' && req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="${runId}_${rep.module_code}.md"`,
          })
          res.end(rep.markdown || '')
          return
        }
      }

      sendJSON(res, 404, { error: '接口不存在' })
    } catch (err) {
      const msg = String(err?.message || err)
      const status = msg.includes('不存在') ? 404 : msg.includes('ENV_GUARD_BLOCKED') ? 403 : 400
      sendJSON(res, status, { error: msg })
    }
  })

  return { server, store }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const port = Number(process.env.PORT || 4103)
  const host = process.env.HOST || '127.0.0.1'
  const { server } = createServer()
  server.listen(port, host, () => {
    console.log(`[enviroops-score] 独立系统评分看板已启动: http://${host}:${port}`)
    console.log(`[enviroops-score] 目标测试环境: ${getTargetUrl()}（正式域名 env.magispeed.com 已硬性禁用）`)
  })
}
