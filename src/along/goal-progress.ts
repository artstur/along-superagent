import { z } from 'zod'
import { wellFormedProductText } from './product-text.ts'
import type { HealthSummaryRow } from './store.ts'

export const GOAL_PROGRESS_DDL = `
CREATE TABLE IF NOT EXISTS goal_progress (
  goal_id TEXT PRIMARY KEY REFERENCES goal(id),
  user_id TEXT NOT NULL REFERENCES user(id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('chat','health')),
  source_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  text TEXT,
  valid_until TEXT
);
`

export const ProgressText = z.string().trim().min(1).max(120)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u).refine(wellFormedProductText)

export interface GoalProgress { text: string; occurredAt: string; validUntil?: string }
export interface GoalProgressEvidence extends GoalProgress { sourceKind: 'chat' | 'health'; sourceId: string }

const comparableText = (text: string): string => text.normalize('NFKC').toLowerCase()
  .replace(/[\p{White_Space}\p{Punctuation}]/gu, '')
  .replace(/^(?:(?:我)?(?:今天|今日|刚才)?(?:已经|已|刚刚)?(?:完成了?|做完了?)|i(?:have)?(?:already)?(?:completed|finished))/u, '')
  .replace(/了$/u, '')

export function sameProgressText(a: string, b: string): boolean {
  const left = comparableText(a)
  return left !== '' && left === comparableText(b)
}

/** A worker can excerpt a complete reported clause, without dropping a preceding qualifier. */
export function containsReportedProgress(message: string, text: string): boolean {
  const claim=text.replace(/[.!。！]+$/u, '')
  if (/^(?:我)?(?:已经|已|刚刚)?(?:完成了?|做完了?|打卡了?|搞定了?)$|^(?:done|finished|completed|checked in)$/iu.test(claim)) return false
  // 否定/假设守卫必须允许时间词前缀，与上面 comparableText 的口径一致：
  // 「今天没完成跑步」「昨天没有跑步」「today I didn't run」都是否定陈述，不能记成进展。
  return (message.match(/[^。！？!?；;\r\n]+[。！？!?；;]?/gu) ?? [])
    .some(part => !/[?？]$/u.test(part) && part.trim().replace(/[.!。！;；]+$/u, '') === claim) &&
    !/^(?:我)?(?:今天|今日|昨天|昨日|前天|刚才|刚刚)?(?:还没|仍未|没有|没|尚未|计划|准备|想|如果|假设|希望|打算|预计)|^(?:if\b|(?:(?:today|yesterday|just now)\s+)?i (?:want|plan|hope|will|haven't|didn't)\b)/iu.test(claim)
}

const accumulation = {
  workout: { period: 'week', unit: 'min', zhPeriod: '本周', zhUnit: '分钟', en: 'weekly exercise' },
  steps: { period: 'day', unit: 'count', zhPeriod: '今天', zhUnit: '步', en: 'daily step' },
  active_energy: { period: 'day', unit: 'kcal', zhPeriod: '今天', zhUnit: '千卡', en: 'daily active energy' },
}

function metricThreshold(metric: unknown, type: string) {
  if (!metric || typeof metric !== 'object' || !Object.hasOwn(accumulation, type)) return undefined
  const goal = metric as { type?: unknown; target?: unknown; period?: string; unit?: string }
  const spec = accumulation[type as keyof typeof accumulation]
  if (goal.type !== type || typeof goal.target !== 'number' || !Number.isFinite(goal.target) ||
      ![spec.period, spec.period === 'week' ? '每周' : '每天'].includes(goal.period ?? '') ||
      ![spec.unit, spec.zhUnit].includes(goal.unit ?? '')) return undefined
  return { ...spec, target: goal.target }
}

export function verifiedHealthProgress(metric: unknown, title: string, current: HealthSummaryRow,
  previous: HealthSummaryRow | undefined, now: number): GoalProgressEvidence | undefined {
  const threshold = metricThreshold(metric, current.type)
  const measuredAt = Date.parse(current.metricVersion), endsAt = Date.parse(current.windowEnd ?? '')
  if (!threshold || !previous || current.adapter !== 'known' || current.summarizerVersion !== 'along-health-v1' ||
      current.availability !== 'ok' || previous.availability !== 'ok' || current.unit !== threshold.unit ||
      current.unit !== previous.unit || current.statistic !== 'sum' || current.statistic !== previous.statistic ||
      !current.windowStart || current.windowStart !== previous.windowStart || current.windowEnd !== previous.windowEnd ||
      !current.timezone || current.timezone !== previous.timezone || !(Date.parse(previous.metricVersion) < measuredAt) ||
      !(Date.parse(current.windowStart) <= measuredAt && measuredAt <= now && endsAt > now) ||
      typeof current.value !== 'number' || typeof previous.value !== 'number' ||
      !Number.isFinite(current.value) || !Number.isFinite(previous.value) ||
      !(previous.value < threshold.target && current.value >= threshold.target)) return undefined

  const chinese = /\p{Script=Han}/u.test(title)
  let date:string
  try {
    date = new Intl.DateTimeFormat(chinese ? 'zh-CN' : 'en', {
      timeZone: current.timezone, month: 'short', day: 'numeric',
    }).format(new Date(measuredAt))
  } catch { return undefined }
  const text = chinese ? `截至${date}，已达到${threshold.zhPeriod}${threshold.target}${threshold.zhUnit}目标。`
    : `By ${date}, you reached your ${threshold.en} goal of ${threshold.target} ${threshold.unit}.`
  return { text, sourceKind: 'health', sourceId: current.id, occurredAt: new Date(measuredAt).toISOString(),
    validUntil: new Date(endsAt).toISOString() }
}

/** A corrected observation from the same period may invalidate a previously reached threshold. */
export function healthProgressInvalidated(metric: unknown, evidence: HealthSummaryRow, current: HealthSummaryRow): boolean {
  if (current.availability === 'no_permission') return true
  const threshold = metricThreshold(metric, evidence.type)
  return !threshold || (current.windowStart === evidence.windowStart &&
    (current.windowEnd !== evidence.windowEnd || current.timezone !== evidence.timezone ||
      current.unit !== evidence.unit || current.statistic !== evidence.statistic || current.availability !== 'ok' ||
      typeof current.value !== 'number' || current.value < threshold.target))
}
