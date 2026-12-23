// 环境硬隔离与证据脱敏模块
// 硬性约束：仅允许对测试环境（test.magispeed.com）及本地环境（localhost / 127.0.0.1）执行巡检，
// 任何情况下严禁触达正式环境域名 env.magispeed.com。

export const PROD_BLOCKED_HOST = 'env.magispeed.com'
export const DEFAULT_TARGET_URL = 'https://test.magispeed.com'

const DEFAULT_ALLOWED_HOSTS = new Set([
  'test.magispeed.com',
  'localhost',
  '127.0.0.1',
  '::1',
])

export function getTargetUrl(overrideUrl) {
  const raw = String(overrideUrl || process.env.SCORE_TARGET_URL || DEFAULT_TARGET_URL).trim()
  return raw || DEFAULT_TARGET_URL
}

function getAllowedHosts() {
  const out = new Set(DEFAULT_ALLOWED_HOSTS)
  const extra = String(process.env.SCORE_ALLOWED_HOSTS || '').trim()
  if (extra) {
    for (const item of extra.split(',')) {
      const host = item.trim().toLowerCase().replace(/\.+$/, '')
      if (!host || host === PROD_BLOCKED_HOST || host.endsWith(`.${PROD_BLOCKED_HOST}`)) {
        continue
      }
      out.add(host)
    }
  }
  return out
}

/**
 * 独立校验环境与巡检目标白名单；不匹配立即抛错中止。
 */
export function validatePatrolTarget(rawTarget) {
  const appEnv = String(process.env.APP_ENV || 'staging').trim().toLowerCase()
  if (appEnv === 'prod' || appEnv === 'production') {
    throw new Error('ENV_GUARD_BLOCKED: 生产环境禁止执行系统评分巡检')
  }
  const target = getTargetUrl(rawTarget)
  let parsed
  try {
    parsed = new URL(target)
  } catch {
    throw new Error(`ENV_GUARD_BLOCKED: 无效的目标地址 "${target}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`ENV_GUARD_BLOCKED: 不支持的协议 "${parsed.protocol}"`)
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  if (host === PROD_BLOCKED_HOST || host.endsWith(`.${PROD_BLOCKED_HOST}`)) {
    throw new Error(`ENV_GUARD_BLOCKED: 严禁对正式域名 "${host}" 执行巡检`)
  }
  const allowed = getAllowedHosts()
  if (!allowed.has(host)) {
    throw new Error(`ENV_GUARD_BLOCKED: 目标域名 "${host}" 不在测试白名单内`)
  }
  return parsed.origin
}

const RE_IDCARD = /(^|[^0-9A-Za-z])(\d{17}[\dXx])([^0-9A-Za-z]|$)/g
const RE_PHONE = /(^|[^0-9])(1[3-9]\d{9})([^0-9]|$)/g
const RE_BEARER = /(bearer\s+)[A-Za-z0-9._-]+/gi
const RE_SECRET = /(password|passwd|secret|token|api_key|apikey)\s*[:=]\s*[^\s,;]+/gi

/**
 * 对落库与传给本地 Claude / Codex CLI 的巡检证据强制脱敏。
 */
export function sanitizeEvidence(raw) {
  if (raw == null) return ''
  let s = String(raw).trim()
  if (!s) return ''
  s = s.replace(RE_IDCARD, (_, p1, id, p3) => `${p1}${id.slice(0, 4)}**********${id.slice(-4)}${p3}`)
  s = s.replace(RE_PHONE, (_, p1, ph, p3) => `${p1}${ph.slice(0, 3)}****${ph.slice(-4)}${p3}`)
  s = s.replace(RE_BEARER, '$1[REDACTED]')
  s = s.replace(RE_SECRET, '$1=[REDACTED]')
  return s
}

export function categoryCodeOf(cat) {
  switch (cat) {
    case '人': return 'people'
    case '事': return 'matter'
    case '物': return 'asset'
    case '财':
    case '財': return 'finance'
    default: return 'pending'
  }
}
