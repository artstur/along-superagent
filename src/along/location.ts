import { z } from 'zod'
import { EVENT_ID_SCHEMA, LOCATION_EVENT_TYPE } from './event-contract.ts'
import { payloadHash, type BoundIdentity, type EventReceipt } from './envelope.ts'
import type { AlongStore } from './store.ts'

const instant = z.iso.datetime({ offset: true })
const utc = (value: string) => new Date(value).toISOString()
const point = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  horizontal_accuracy_meters: z.number().nonnegative(),
}
const LocationEvent = z.strictObject({
  event_id: EVENT_ID_SCHEMA,
  timezone: z.string().min(1).max(64).refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true }
    catch { return false }
  }),
  observation: z.discriminatedUnion('kind', [
    z.strictObject({ ...point, kind: z.literal('current'), observed_at: instant }),
    z.strictObject({ ...point, kind: z.literal('visit'), arrived_at: instant.optional(), departed_at: instant.optional() }),
  ]),
})
export type LocationObservation = z.infer<typeof LocationEvent>['observation']

export function acceptLocation(store: AlongStore, identity: BoundIdentity, body: unknown, now = Date.now()): EventReceipt {
  const parsed = LocationEvent.safeParse(body)
  const eventId = EVENT_ID_SCHEMA.safeParse((body as { event_id?: unknown } | null)?.event_id)
  const rejected: EventReceipt = { status: 'rejected', event_id: eventId.data ?? '', reason: 'invalid_location' }
  if (!parsed.success) return rejected
  const { event_id, timezone, observation } = parsed.data
  if (observation.kind === 'current') observation.observed_at = utc(observation.observed_at)
  else {
    if (observation.arrived_at) observation.arrived_at = utc(observation.arrived_at)
    if (observation.departed_at) observation.departed_at = utc(observation.departed_at)
  }
  const at = observation.kind === 'current' ? observation.observed_at : observation.departed_at ?? observation.arrived_at
  const earliest = observation.kind === 'visit' ? observation.arrived_at ?? at : at
  if (!at || !earliest || Date.parse(earliest) > Date.parse(at) || Date.parse(at) > now + 5 * 60_000) return rejected

  return store.atomic(() => {
    store.userProfile(identity)
    const hash = payloadHash({ event_id, timezone, payload: observation })
    const previous = store.findInboxEvent(identity.userId, event_id)
    if (previous) {
      const duplicate = previous.eventType === LOCATION_EVENT_TYPE && previous.payloadHash === hash
      return { status: duplicate ? 'duplicate' : 'conflict', event_id }
    }
    store.saveInboxEvent({ ...identity, eventId: event_id, eventType: LOCATION_EVENT_TYPE, schemaVersion: '1',
      occurredAt: at, receivedAt: new Date(now).toISOString(), timezone, payload: observation, payloadHash: hash, status: 'accepted' })
    return { status: 'accepted', event_id }
  })
}

export const LOCATION_READ_INPUT = z.strictObject({
  kind: z.enum(['current', 'visits']),
  from: instant.optional().describe('For visits, the start of the requested period. Defaults to seven days ago.'),
  to: instant.optional().describe('For visits, the end of the requested period. Defaults to now.'),
}).refine(args => args.kind === 'visits' || (!args.from && !args.to))

export function readLocation(store: AlongStore, userId: string, args: z.infer<typeof LOCATION_READ_INPUT>, now = Date.now()) {
  if (args.kind === 'current') {
    // 接受侧允许客户端时钟快 5 分钟（acceptLocation）；读侧必须用同一个上界，
    // 否则刚被接受的未来时间戳会被 occurred_at<=now 排除，答成 not_synced。
    const location = store.latestLocation(userId, new Date(now + 5 * 60_000).toISOString())
    if (!location) return { availability: 'not_synced' }
    return { availability: (now - Date.parse(location.observation.observed_at) <= 15 * 60_000 ? 'current' : 'stale'), ...location }
  }
  const upper = new Date(now).toISOString()
  const to = args.to ? utc(args.to) : upper
  const from = args.from ? utc(args.from) : new Date(Date.parse(to) - 7 * 86_400_000).toISOString()
  if (from >= to || Date.parse(to) - Date.parse(from) > 31 * 86_400_000) throw new Error('Choose a positive visit window of up to 31 days.')
  const visits = store.locationVisits(userId, from, to)
  return { from, to, visits: visits.slice(0, 50), truncated: visits.length > 50 }
}
