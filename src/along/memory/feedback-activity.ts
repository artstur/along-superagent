import { createHash } from 'node:crypto'
import type { MemoryStore } from './store.ts'
import type { DerivedMemory } from './observations.ts'

type FeedbackRow = ReturnType<MemoryStore['recentFeedback']>[number]
type NotePreference = { key: string; period?: string; ongoing: boolean }

const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ')
const periodName: Record<string, string> = {
  '早上': 'morning', '上午': 'morning', '中午': 'midday', '下午': 'afternoon', '傍晚': 'dusk', '晚上': 'evening',
  morning: 'morning', mornings: 'morning', midday: 'midday', afternoon: 'afternoon',
  afternoons: 'afternoon', evening: 'evening', evenings: 'evening',
}
const ongoingTime = /^以后(?:都)?(?:请)?(?:把(?:这项活动|这项任务|训练|运动))?(?:安排|放)[在到]?\s*(早上|上午|中午|下午|傍晚|晚上)$/
const statedTime = /^(?:我)?(?:更喜欢|更希望|偏好)(?:(?:安排|放)[在到]?)?\s*(早上|上午|中午|下午|傍晚|晚上)$/
const englishTime = /^i (?:prefer|would prefer) (?:this in the )?(mornings?|midday|afternoons?|evenings?)$/i
const otherStatedPreference = /^(?:我(?:更喜欢|更偏好|偏好)|i (?:prefer|would prefer)\b)\s*\S/i
const ambiguous = /[?？：:；;，,。.!！"“”'‘’]|今天|这次|下次|这周|本周|周末|工作日|如果|假设|因为|试试|只在|除非|不再|不要|不是|没有|不想|不喜欢|\b(?:today|tomorrow|this|next|if|because|unless|only|not|never|no longer)\b/i

function activityLabel(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined
  const text = normalized(content)
  const date = text.match(/^(\d{4}-\d{2}-\d{2})\s*\|\s*/)
  if (!date) return text || undefined
  const instant = Date.parse(date[1]!)
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== date[1]) return text
  return text.slice(date[0].length) || undefined
}

function notePreference(note: string): NotePreference | undefined {
  const text = normalized(note).replace(/[。.!！]$/, '')
  const ongoing = ongoingTime.exec(text)
  const time = ongoing ?? statedTime.exec(text) ?? englishTime.exec(text)
  if (time) {
    const period = periodName[time[1]!.toLowerCase()]!
    return { key: period, period, ongoing: !!ongoing }
  }
  if (otherStatedPreference.test(text) && !ambiguous.test(text)) return { key: text, ongoing: false }
  return undefined
}

function localZone(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone } catch { return undefined }
}

/** Same activity and original instant identify a replacement of the same scheduled slot. */
function slotKey(row: FeedbackRow): string {
  const scheduled = Date.parse(String(row.scheduled_at))
  if (Number.isFinite(scheduled)) return `at:${scheduled}`
  if (row.occurrence_id) return `occurrence:${String(row.occurrence_id)}`
  if (row.task_origin_event) return `origin:${String(row.task_origin_event)}`
  return `task:${String(row.task_id)}`
}

function distinctFeedback(rows: FeedbackRow[]): FeedbackRow[] {
  const seen = new Set<string>()
  return rows.filter(row => {
    const kind = String(row.kind)
    const receipt = kind.startsWith('suggestion.')
      ? `suggestion:${String(row.suggestion_id)}:${String(row.suggestion_version)}`
      : JSON.stringify([kind === 'task.feedback' ? kind : 'task.action', slotKey(row)])
    if (seen.has(receipt)) return false
    seen.add(receipt)
    return true
  })
}

function reusablePreference(rows: FeedbackRow[], partial: boolean) {
  if (partial) return undefined
  const notes = rows.flatMap(row => typeof row.note === 'string'
    ? [{ row, text: row.note, preference: notePreference(row.note), zone: localZone(row.timezone) }] : [])
  const first = notes[0]
  if (!first?.preference || !first.zone || notes.some(note => note.zone !== first.zone || note.preference?.key !== first.preference!.key)) {
    return undefined
  }
  const tasks = new Set(notes.map(note => String(note.row.task_id)))
  const slots = new Set(notes.map(note => slotKey(note.row)))
  if (!notes.some(note => note.preference!.ongoing) && (tasks.size < 2 || slots.size < 2)) return undefined
  return { basis: 'explicit_user_feedback', ...(first.preference.period
    ? { period: first.preference.period }
    : { statement: first.text }), timezone: first.zone, sourceIds: notes.map(note => String(note.row.event_id)) }
}

export const feedbackEvent = (row: FeedbackRow) => ({
  taskId: row.task_id, eventId: row.event_id, kind: row.kind, at: row.occurred_at ?? row.received_at,
  revision: row.revision, occurrenceId: row.occurrence_id, scheduledAt: row.scheduled_at, timezone: row.timezone,
  suggestionId: row.suggestion_id, suggestionVersion: row.suggestion_version, optionId: row.option_id,
  ...(typeof row.note === 'string' ? { note: row.note } : {}),
})

export function activityFeedback(goalId: string, rows: FeedbackRow[], window: DerivedMemory['window'], partial: boolean,
  id: (goalId: string, attribute: string) => string): DerivedMemory[] {
  const groups = new Map<string, FeedbackRow[]>()
  for (const row of rows) {
    const label = activityLabel(row.activity_content)
    if (!label) continue
    const members = groups.get(label) ?? []
    members.push(row)
    groups.set(label, members)
  }
  return [...groups].flatMap(([activity, members]) => {
    const taskIds = [...new Set(members.map(row => String(row.task_id)))]
    if (taskIds.length < 2) return []
    const samples = distinctFeedback(members)
    const counts: Record<string, number> = {}
    for (const row of samples) {
      const kind = String(row.kind)
      counts[kind] = (counts[kind] ?? 0) + 1
    }
    const preference = reusablePreference(members, partial)
    const sourceIds = [...new Set([...samples.map(row => String(row.event_id)), ...(preference?.sourceIds ?? [])])]
    const attributeKey = 'task.feedback.activity:' + createHash('sha256').update(activity).digest('hex').slice(0, 32)
    return [{ id: id(goalId, attributeKey), kind: 'feedback', attributeKey, goalId, status: 'active', window, sourceIds,
      sampleCount: samples.length, data: {
        scope: 'activity', activity, taskIds, counts, partial, recent: samples.slice(0, 5).map(feedbackEvent),
        ...(preference ? { reusablePreference: preference } : {}),
      } }]
  })
}
