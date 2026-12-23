import fs from 'node:fs'
import path from 'node:path'

/**
 * 轻量 .env 加载器（零依赖），仅填充未在 process.env 中设置的键。
 */
export function loadDotEnv(rootDir) {
  const envPath = path.join(rootDir, '.env')
  if (!fs.existsSync(envPath)) return false
  const content = fs.readFileSync(envPath, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (!(key in process.env) || process.env[key] === '') {
      process.env[key] = val
    }
  }
  return true
}

/**
 * 从环境变量解析要扫描的测试账号列表（绝不打印或传给模型）。
 */
export function getConfiguredAccounts() {
  const jsonRaw = String(process.env.SCORE_ACCOUNTS_JSON || '').trim()
  if (jsonRaw) {
    try {
      const arr = JSON.parse(jsonRaw)
      if (Array.isArray(arr)) {
        return arr
          .filter(a => a && a.user && a.pass)
          .map(a => ({
            role: String(a.role || 'tester'),
            label: String(a.label || a.role || '测试账号'),
            user: String(a.user),
            pass: String(a.pass),
          }))
      }
    } catch (err) {
      throw new Error(`SCORE_ACCOUNTS_JSON 解析失败: ${err.message}`)
    }
  }
  const user = String(process.env.SCORE_LOGIN_USER || '').trim()
  const pass = String(process.env.SCORE_LOGIN_PASS || '').trim()
  if (user && pass) {
    const role = String(process.env.SCORE_LOGIN_ROLE || 'super_admin').trim()
    return [{ role, label: role === 'regional' ? '区域经理' : role === 'super_admin' ? '超级管理员' : role, user, pass }]
  }
  return []
}
