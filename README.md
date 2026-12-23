# EnviroOps-Score · 独立系统评分与本地 AI 深度评估平台

将 EnviroOps「系统评分」从主业务仓库拆分出的独立全栈仓库，沿用现有单页看板与巡检闭环逻辑，并将评估引擎升级为**固定用例确定性测试 + 本地 CLI 模型（Claude Code / Codex CLI）深度评估**，完全不依赖系统内模型。

## 核心架构

```text
固定用例巡检器（patrolRunner.mjs，确定性算分）
  → 环境硬闸（仅允许 test.magispeed.com / localhost，严禁 env.magispeed.com）
  → 证据强制脱敏（手机号 / 身份证 / Bearer / 密钥）
  → 本地 CLI 深度评估器（claude -p / codex exec read-only / 双模型并跑对比）
  → 结构化 10 分制深度报告（7 维度打分 + Bug / 数据矛盾 / 流程痛点 + P0/P1 改造 + 业务建议）
  → 原子化持久化（data/store.json + data/reports/*.md）
  → 独立单页 Web 看板（http://127.0.0.1:4103）
```

## 快速启动

无需安装任何第三方依赖（Node.js >= 20 原生运行）：

```bash
# 1. 启动独立 Web 看板与 API（默认 http://127.0.0.1:4103）
npm start

# 2. 命令行一键跑「固定用例 + 本地双模型（Claude Code + Codex CLI）深度评估」
npm run cli -- --module emp_profile --evaluator dual

# 3. 指定单模型（claude 或 codex）并导出 Markdown 报告
npm run cli -- --module emp_profile --evaluator claude --out "E:\兼职\Enviroops\深度评估报告.md"

# 4. 运行单元测试
npm test
```

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `4103` | Web 看板与 API 监听端口 |
| `SCORE_TARGET_URL` | `https://test.magispeed.com` | 巡检目标测试地址（严禁指向 `env.magispeed.com`） |
| `SCORE_ALLOWED_HOSTS` | `test.magispeed.com,localhost,127.0.0.1` | 额外测试域名白名单（始终阻断 `env.magispeed.com`） |
| `SCORE_STAGING_TOKEN` | 空 | 可选：测试环境专用账号 JWT，用于 `#EMP-10` 鉴权只读探活 |
| `SCORE_CLI_TIMEOUT_MS` | `120000` | 本地 `claude` / `codex` CLI 单次评估超时时间（毫秒） |

## 沿用的系统评分铁律

1. **环境硬隔离**：任何情况下拒绝访问 `env.magispeed.com`（含末尾点号）或在 `APP_ENV=prod` 下运行。
2. **固定用例先于 AI**：先用确定性固定用例算出通过率，再把脱敏证据交给本地 Claude Code / Codex CLI 输出老板级细致点评与改造方案；缺证据标「待核实」且不调用模型、不捏造结论。
3. **处理状态与指标判定分离**：标记「已处理，待复查」不改写「未达标」判定；新一轮复查按实际时间追加，永不覆盖历史记录。
4. **双模型分歧提示**：选择 `dual` 模式同时调度 Claude Code 与 Codex CLI 独立打分，分差 `≥ 1.0 / 10` 自动标出分歧预警。
