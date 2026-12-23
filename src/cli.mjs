#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScoreStore, formatDateTime } from './store.mjs'
import { runFixedPatrol } from './patrolRunner.mjs'
import { runLocalEvaluation, EVALUATOR_MODES } from './localEvaluators.mjs'
import { renderDetailedMarkdownReport } from './reportRenderer.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const out = { module: 'emp_profile', evaluator: 'dual', target: '', out: '', notes: '', skipAI: false }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === '--module' && v) { out.module = v; i++ }
    else if (k === '--evaluator' && v) { out.evaluator = v; i++ }
    else if (k === '--target' && v) { out.target = v; i++ }
    else if (k === '--out' && v) { out.out = v; i++ }
    else if (k === '--notes' && v) { out.notes = v; i++ }
    else if (k === '--skip-ai') { out.skipAI = true }
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!EVALUATOR_MODES.has(args.evaluator)) {
    console.error(`无效的 --evaluator 值 "${args.evaluator}"，仅支持 claude | codex | dual`)
    process.exit(1)
  }

  const store = new ScoreStore(path.join(ROOT_DIR, 'data'))
  const mod = store.getModule(args.module)

  console.log(`[1/3] 正在执行固定用例巡检：${mod.category} · ${mod.name} (${mod.code})...`)
  const patrolResult = await runFixedPatrol({ moduleRecord: mod, targetUrl: args.target || undefined })
  console.log(`      固定用例结果：${patrolResult.passed}/${patrolResult.total} 通过 (${patrolResult.score_pct}%)，批次 ${patrolResult.run_id}`)

  let evaluation = null
  let markdown = ''
  if (!args.skipAI) {
    console.log(`[2/3] 正在调用本地 CLI 模型评估（模式: ${args.evaluator}，不使用系统内模型）...`)
    evaluation = await runLocalEvaluation({
      mode: args.evaluator,
      patrolResult,
      overviewSnapshot: store.getOverview(),
      extraNotes: args.notes,
    })
    markdown = renderDetailedMarkdownReport({
      patrolResult,
      evaluation,
      createdAt: formatDateTime(new Date()),
    })
  } else {
    console.log(`[2/3] 已指定 --skip-ai，跳过本地模型评估。`)
  }

  const saved = store.recordPatrolAndEvaluation({
    moduleCode: mod.code,
    patrolResult,
    evaluation,
    markdownReport: markdown,
    kind: '巡检',
    actor: 'cli',
  })

  if (args.out && markdown) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
    fs.writeFileSync(args.out, markdown, 'utf8')
    console.log(`[3/3] 完整评估报告已导出：${path.resolve(args.out)}`)
  } else if (saved.report?.markdown_path) {
    console.log(`[3/3] 完整评估报告已保存：${saved.report.markdown_path}`)
  }

  if (evaluation) {
    console.log(`      综合评分：${evaluation.overall_score_10 ?? '待核实'} / 10`)
    if (evaluation.divergence_alert) {
      console.log(`      ⚠️ 双模型分歧预警：Claude 与 Codex 分差 ${evaluation.divergence_gap_10} 分（≥ 1.0）`)
    }
    console.log(`      核心建议：${evaluation.one_line_suggestion}`)
  }
}

main().catch(err => {
  console.error('[enviroops-score] 执行中止:', err?.message || err)
  process.exit(1)
})
