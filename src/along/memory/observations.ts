import { createHash } from 'node:crypto'
import { healthSummaryIsCurrent } from '../health-facts.ts'
import { SleepContextSchema, WorkoutContextSchema } from '../health-context.ts'
import { OKXHistoryReportSchema } from '../okx-history.ts'
import type { SourceReadView } from '../source-state.ts'
import type { AlongStore, HealthSummaryRow } from '../store.ts'
import { verifiedSleepOnset } from '../task-health-day.ts'
import { civilDayBounds, civilMinutesAfter } from '../task-schedule.ts'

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
  minutes.sort((a, b) => a - b)
  const count = minutes.length
  const median = count >= 5
    ? (Math.round((minutes[Math.floor((count - 1) / 2)]! + minutes[Math.floor(count / 2)]!) / 2) + sleepBoundary * 60) % 1440
    : undefined
  return { id: id(goalId, sleepAttribute), kind: 'observation', attributeKey: sleepAttribute, goalId,
    status: median === undefined ? 'insufficient' : 'active', sourceIds, window: { start, end, timezone: zone }, sampleCount: count,
    data: { statistic: 'median_observed_sleep_onset', minimumNights: 5,
      ...(median === undefined ? {} : { localTime: `${String(Math.floor(median / 60)).padStart(2, '0')}:${String(median % 60).padStart(2, '0')}` }) } }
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

function feedback(store: AlongStore, userId: string, goalId: string, now: number): DerivedMemory[] {
  const rows = store.memory.recentFeedback(userId, goalId, now)
  const byTask = new Map<string, typeof rows>()
  const seen = new Set<string>()
  for (const row of rows.slice(0, 100)) {
    const event = String(row.event_id), task = String(row.task_id)
    if (seen.has(event)) continue
    seen.add(event)
    const items = byTask.get(task) ?? []
    items.push(row)
    byTask.set(task, items)
  }
  return [...byTask].map(([taskId, items]) => {
    const attributeKey = feedbackAttribute(taskId)
    const counts: Record<string, number> = {}
    for (const row of items) {
      const kind = String(row.kind)
      counts[kind] = (counts[kind] ?? 0) + 1
    }
    return { id: feedbackMemoryId(goalId, taskId), kind: 'feedback', attributeKey, goalId, status: 'active',
      sourceIds: items.map(row => String(row.event_id)), window: { start: new Date(now - 30 * day).toISOString(), end: new Date(now).toISOString() },
      sampleCount: items.length, data: { taskId, counts, partial: rows.length > 100, recent: items.slice(0, 5).map(row => ({
        eventId: row.event_id, kind: row.kind, at: row.occurred_at ?? row.received_at, revision: row.revision,
        occurrenceId: row.occurrence_id, scheduledAt: row.scheduled_at, timezone: row.timezone,
        suggestionId: row.suggestion_id, suggestionVersion: row.suggestion_version, optionId: row.option_id,
        ...(typeof row.note === 'string' ? { note: row.note.slice(0, 500) } : {}),
      })) } }
  })
}

export function derivedMemories(store: AlongStore, userId: string, goalId: string, now: number): DerivedMemory[] {
  if (store.getGoal(userId, goalId)?.status !== 'active') return []
  const results: DerivedMemory[] = []
  if (store.goalDataSources(userId, goalId).some(source => source.provider === 'apple-health')) {
    for (const summary of store.latestHealthSummaries(userId)) {
      if (summary.type !== 'sleep' && summary.type !== 'workout') continue
      if (summary.adapter !== 'known' || summary.summarizerVersion !== 'along-health-v1' || summary.availability !== 'ok'
        || !summary.timezone || !healthSummaryIsCurrent(summary, now) || !store.healthMemorySourceAvailable(summary)
        || !(Date.parse(summary.metricVersion) <= now + 30_000)) continue
      try { new Intl.DateTimeFormat('en-GB', { timeZone: summary.timezone }) } catch { continue }
      const result = summary.type === 'sleep' ? sleep(store, goalId, summary, now) : workout(goalId, summary, now)
      if (result) results.push(result)
    }
  }
  return [...results, ...feedback(store, userId, goalId, now)]
    .filter(item => !store.memory.derivedWithdrawn(userId, item.id, goalId))
}

/** The caller must obtain this receipt through the existing current, occurrence-bound source read. */
export function tradingMemory(store: AlongStore, userId: string, goalId: string, read: SourceReadView): DerivedMemory | undefined {
  const memoryId = tradingMemoryId(goalId)
  if (read.provider !== 'okx' || read.capability !== 'trading_history' || read.state !== 'ready'
    || store.memory.derivedWithdrawn(userId, memoryId, goalId)) return undefined
  const parsed = OKXHistoryReportSchema.safeParse(read.data)
  if (!parsed.success) return undefined
  const report = parsed.data
  return { id: memoryId, kind: 'observation', attributeKey: tradingAttribute, goalId, status: 'active', sourceIds: [read.request_id],
    window: { start: report.windowStart, end: report.windowEnd }, sampleCount: report.totals.fills,
    data: { statistic: 'observed_trading_history', complete: report.coverage.complete, fillCount: report.totals.fills,
      billCount: report.totals.bills, generation: read.generation, revision: read.revision,
      fees: report.groups.fills.filter(group => group.feeCcy && group.feeCashflow !== null).slice(0, 10).map(group => ({
        instrument: group.instId, currency: group.feeCcy, feeCashflow: group.feeCashflow, missingValues: group.missingValues,
      })), feeGroupsPartial: report.coverage.groupsTruncated || report.groups.fills.length > 10 } }
}
