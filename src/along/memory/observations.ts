import { createHash } from 'node:crypto'
import { healthSummaryIsCurrent } from '../health-facts.ts'
import { SleepContextSchema, WorkoutContextSchema } from '../health-context.ts'
import type { SourceReadScope } from '../source-state.ts'
import type { AlongStore, HealthSummaryRow } from '../store.ts'
import { verifiedSleepOnset } from '../task-health-day.ts'
import { civilDayBounds, civilMinutesAfter } from '../task-schedule.ts'
import { activityFeedback, feedbackEvent } from './feedback-activity.ts'

export interface DerivedMemory {
  id: string
  kind: 'feedback' | 'observation'
  attributeKey: string
  goalId: string
  status: 'active' | 'insufficient'
  sourceIds: string[]
  window: { start: string; end: string; timezone?: string }
  sampleCount: number
  data: Record<string, unknown>
}

const id = (goalId: string, attribute: string) =>
  'dmem_' + createHash('sha256').update(JSON.stringify([goalId, attribute])).digest('hex').slice(0, 32)
const day = 86_400_000
const sleepBoundary = 18
const sleepAttribute = 'health.sleep.onset'
const workoutAttribute = 'health.workout.time'
const tradingAttribute = 'okx.trading_history'
const feedbackAttribute = (taskId: string) => `task.feedback:${taskId}`
export const feedbackMemoryId = (goalId: string, taskId: string) => id(goalId, feedbackAttribute(taskId))
export const tradingMemoryId = (goalId: string) => id(goalId, tradingAttribute)

/** Circular median on the 18:00-anchored night window; even samples cut at the largest gap. */
export function sleepOnsetMedian(minutes: readonly number[]): number | undefined {
  if (minutes.length < 5) return undefined
  const sorted = [...minutes].sort((a, b) => a - b)
  let cut = 0, gap = -1
  for (let index = 0; index < sorted.length; index += 1) {
    const next = index + 1 < sorted.length ? sorted[index + 1]! : sorted[0]! + 1440
    if (next - sorted[index]! > gap) { gap = next - sorted[index]!; cut = index }
  }
  const ordered = [...sorted.slice(cut + 1), ...sorted.slice(0, cut + 1).map(value => value + 1440)]
  const middle = Math.round((ordered[Math.floor((ordered.length - 1) / 2)]! + ordered[Math.floor(ordered.length / 2)]!) / 2)
  return ((middle % 1440) + 1440) % 1440
}

function sleep(store: AlongStore, goalId: string, summary: HealthSummaryRow, now: number): DerivedMemory {
  const zone = summary.timezone!, [end] = civilDayBounds(new Date(now).toISOString(), zone, sleepBoundary)
  const start = civilMinutesAfter(end, zone, -14 * 1440)
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const sourceIds: string[] = [], minutes: number[] = []
  for (const night of store.healthMemoryNights(summary.userId, zone, start, end)) {
    if (night.availability !== 'ok' || night.statistic !== summary.statistic || night.unit !== summary.unit
      || !night.windowStart || !night.windowEnd) continue
    const bounds = civilDayBounds(night.windowStart, zone, sleepBoundary)
    if (Date.parse(bounds[0]) !== Date.parse(night.windowStart) || Date.parse(bounds[1]) !== Date.parse(night.windowEnd)) continue
    const context = SleepContextSchema.safeParse(night.context)
    if (!context.success) continue
    const onset = verifiedSleepOnset(context.data, night.value, night.metricVersion, bounds[0], bounds[1], zone)
    if (onset === null) continue
    const [hour, minute] = clock.format(onset).split(':').map(Number)
    minutes.push((hour! * 60 + minute! - sleepBoundary * 60 + 1440) % 1440)
    sourceIds.push(night.eventId)
  }
  const count = minutes.length, median = sleepOnsetMedian(minutes)
  const clockMedian = median === undefined ? undefined : (median + sleepBoundary * 60) % 1440
  return { id: id(goalId, sleepAttribute), kind: 'observation', attributeKey: sleepAttribute, goalId,
    status: clockMedian === undefined ? 'insufficient' : 'active', sourceIds, window: { start, end, timezone: zone }, sampleCount: count,
    data: { statistic: 'median_observed_sleep_onset', minimumNights: 5,
      ...(clockMedian === undefined ? {} : { localTime: `${String(Math.floor(clockMedian / 60)).padStart(2, '0')}:${String(clockMedian % 60).padStart(2, '0')}` }) } }
}

function workout(goalId: string, summary: HealthSummaryRow, now: number): DerivedMemory | undefined {
  const context = WorkoutContextSchema.safeParse(summary.context)
  if (!context.success) return undefined
  const zone = summary.timezone!, end = Math.min(now, Date.parse(summary.metricVersion))
  const observedEnd = new Date(end).toISOString()
  const [today] = civilDayBounds(observedEnd, zone)
  const start = civilMinutesAfter(today, zone, -(context.data.windowDays - 1) * 1440)
  const groups = context.data.patterns.filter(group => group.count >= 2)
    .sort((a, b) => b.count - a.count || b.recentCount - a.recentCount).slice(0, 10)
  return { id: id(goalId, workoutAttribute), kind: 'observation', attributeKey: workoutAttribute, goalId,
    status: groups.length ? 'active' : 'insufficient', sourceIds: [summary.eventId], window: { start, end: observedEnd, timezone: zone },
    sampleCount: context.data.patterns.reduce((sum, group) => sum + group.count, 0),
    data: { statistic: 'observed_activity_by_local_weekday_and_hour', groups, groupsBounded: true } }
}

const dailyMetrics = new Map<string, { statistic: 'sum' | 'latest'; unit: string }>([
  ['steps', { statistic: 'sum', unit: 'count' }],
  ['active_energy', { statistic: 'sum', unit: 'kcal' }],
  ['weight', { statistic: 'latest', unit: 'kg' }],
  ['resting_heart_rate', { statistic: 'latest', unit: 'bpm' }],
  ['wrist_temperature', { statistic: 'latest', unit: 'degC' }],
])

function dailyTrend(store: AlongStore, goalId: string, latest: HealthSummaryRow, now: number,
  metric: NonNullable<ReturnType<typeof dailyMetrics.get>>): DerivedMemory | undefined {
  if (latest.statistic !== metric.statistic || latest.unit !== metric.unit) return undefined
  const zone = latest.timezone!, [end] = civilDayBounds(new Date(now).toISOString(), zone)
  const boundaries = Array.from({ length: 15 }, (_, index) => civilMinutesAfter(end, zone, (index - 14) * 1440)) // local midnight across DST
  const days: [string, string][] = boundaries.slice(0, -1).map((start, index) => [start, boundaries[index + 1]!])
  const records = store.healthMemoryLocalDays(latest.userId, latest.type, zone, metric.statistic, metric.unit, days,
    new Date(now + 30_000).toISOString()).flatMap(({ dayIndex, summary }) =>
    summary.availability === 'ok' && typeof summary.value === 'number' && Number.isFinite(summary.value)
      && (metric.statistic === 'sum' ? summary.value >= 0 : summary.value > 0)
      ? [{ dayIndex, eventId: summary.eventId, value: summary.value }] : [])
  const digits = metric.unit === 'count' || metric.unit === 'kcal' ? 0 : 1
  const period = (slice: typeof records, from: number) => ({
    start: boundaries[from]!, end: boundaries[from + 7]!, daysWithData: slice.length,
    sourceIds: slice.map(record => record.eventId),
    ...(slice.length ? { mean: Number((slice.reduce((sum, item) => sum + item.value / slice.length, 0)).toFixed(digits)) } : {}),
  })
  const previous = period(records.filter(record => record.dayIndex < 7), 0)
  const recent = period(records.filter(record => record.dayIndex >= 7), 7)
  const comparable = previous.daysWithData >= 2 && recent.daysWithData >= 2
  const attributeKey = `health.${latest.type}.daily`
  return {
    id: id(goalId, attributeKey), kind: 'observation', attributeKey, goalId,
    status: comparable ? 'active' : 'insufficient', sourceIds: records.map(record => record.eventId),
    window: { start: boundaries[0]!, end, timezone: zone }, sampleCount: records.length,
    data: { statistic: metric.statistic === 'sum' ? 'mean_observed_daily_totals' : 'mean_latest_observation_per_day',
      unit: metric.unit, minimumDaysPerWindow: 2, previous, recent,
      ...(comparable ? { delta: Number((recent.mean! - previous.mean!).toFixed(digits)) } : {}) },
  }
}

function feedback(store: AlongStore, userId: string, goalId: string, now: number): DerivedMemory[] {
  const rows = store.memory.recentFeedback(userId, goalId, now)
  const partial = rows.length > 100
  const window = { start: new Date(now - 30 * day).toISOString(), end: new Date(now).toISOString() }
  const byTask = new Map<string, typeof rows>()
  const eligible: typeof rows = []
  const seen = new Set<string>()
  for (const row of rows.slice(0, 100)) {
    const event = String(row.event_id), task = String(row.task_id)
    if (seen.has(event) || store.memory.derivedWithdrawn(userId, feedbackMemoryId(goalId, task), goalId)) continue
    seen.add(event)
    eligible.push(row)
    const items = byTask.get(task) ?? []
    items.push(row)
    byTask.set(task, items)
  }
  const tasks: DerivedMemory[] = [...byTask].map(([taskId, items]) => {
    const attributeKey = feedbackAttribute(taskId)
    const counts: Record<string, number> = {}
    for (const row of items) {
      const kind = String(row.kind)
      counts[kind] = (counts[kind] ?? 0) + 1
    }
    return { id: feedbackMemoryId(goalId, taskId), kind: 'feedback', attributeKey, goalId, status: 'active',
      sourceIds: items.map(row => String(row.event_id)), window, sampleCount: items.length,
      data: { taskId, counts, partial, recent: items.slice(0, 5).map(feedbackEvent) } }
  })
  return [...activityFeedback(goalId, eligible, window, partial, id), ...tasks]
}

export function derivedMemories(store: AlongStore, userId: string, goalId: string, now: number): DerivedMemory[] {
  if (store.getGoal(userId, goalId)?.status !== 'active') return []
  const results: DerivedMemory[] = []
  if (store.goalDataSources(userId, goalId).some(source => source.provider === 'apple-health')) {
    for (const summary of store.latestHealthSummaries(userId)) {
      const metric = dailyMetrics.get(summary.type)
      if (!metric && summary.type !== 'sleep' && summary.type !== 'workout') continue
      if (summary.adapter !== 'known' || summary.summarizerVersion !== 'along-health-v1' || summary.availability !== 'ok'
        || !summary.timezone || (!metric && !healthSummaryIsCurrent(summary, now)) || !store.healthMemorySourceAvailable(summary)
        || !(Date.parse(summary.metricVersion) <= now + 30_000)) continue
      try { new Intl.DateTimeFormat('en-GB', { timeZone: summary.timezone }) } catch { continue }
      const result = metric ? dailyTrend(store, goalId, summary, now, metric)
        : summary.type === 'sleep' ? sleep(store, goalId, summary, now) : workout(goalId, summary, now)
      if (result) results.push(result)
    }
  }
  return [...results, ...feedback(store, userId, goalId, now)]
    .filter(item => !store.memory.derivedWithdrawn(userId, item.id, goalId))
}

/** Resolve only an existing, current, occurrence-bound source receipt. */
export function tradingMemory(store: AlongStore, scope: SourceReadScope, requestId: string): DerivedMemory | undefined {
  const { userId, goalId } = scope
  const memoryId = tradingMemoryId(goalId)
  if (store.memory.derivedWithdrawn(userId, memoryId, goalId)) return undefined
  const observation = store.sources.tradingObservation(scope, requestId)
  if (!observation) return undefined
  const { read, report, trend } = observation
  return { id: memoryId, kind: 'observation', attributeKey: tradingAttribute, goalId, status: 'active',
    sourceIds: trend.status === 'active' ? [...new Set([read.request_id, trend.previous.requestId])] : [read.request_id],
    window: { start: report.windowStart, end: report.windowEnd }, sampleCount: report.totals.fills,
    data: { statistic: 'observed_trading_history', complete: report.coverage.complete, fillCount: report.totals.fills,
      billCount: report.totals.bills, generation: read.generation, revision: read.revision, trend,
      fees: report.groups.fills.filter(group => group.feeCcy && group.feeCashflow !== null).slice(0, 10).map(group => ({
        instrument: group.instId, currency: group.feeCcy, feeCashflow: group.feeCashflow, missingValues: group.missingValues,
      })), feeGroupsPartial: report.coverage.groupsTruncated || report.groups.fills.length > 10 } }
}
