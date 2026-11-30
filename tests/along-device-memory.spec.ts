/** Synthetic reports through actual event acceptance, source receipts, and memory reads. */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createInbox } from '../src/along/inbox.ts'
import { MemoryService } from '../src/along/memory/service.ts'
import { memoryTools } from '../src/along/memory/tools.ts'
import { AlongStore } from '../src/along/store.ts'
import { civilDayBounds } from '../src/along/task-schedule.ts'
import type { OKXHistoryReport } from '../src/along/okx-history.ts'

const USER = 'u_1234abcd', DEVICE = 'd_1234abcd', HEALTH = 'g_health', TRADE = 'g_trade'
const identity = { userId: USER, deviceId: DEVICE }
const zone = 'Asia/Shanghai', day = 86_400_000, hour = 3_600_000
const now = Date.parse('2026-11-30T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const reportFixture = JSON.parse(readFileSync(new URL('./fixtures/okx-history-report.json', import.meta.url), 'utf8')) as OKXHistoryReport
const backend = { extract: vi.fn(), search: vi.fn(), clearUser: vi.fn(), close: vi.fn(async () => {}) }
let store: AlongStore, dir: string, path: string
let memory: MemoryService
function setup() {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  dir = mkdtempSync(join(tmpdir(), 'along-device-memory-'))
  path = join(dir, 'along.sqlite')
  store = new AlongStore(path)
  store.assertUser(USER, DEVICE)
  store.insertGoal({ userId: USER, goalId: HEALTH, domain: 'health' })
  store.insertGoal({ userId: USER, goalId: TRADE, domain: 'custom' })
  store.replaceGoalDataSources(USER, TRADE, [{ provider: 'okx', reason: '合成交易窗口的授权研究' }])
  memory = new MemoryService(store, backend)
}
afterEach(async () => {
  await memory?.close()
  store?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function healthPush() {
  const inbox = createInbox(store)
  return (id: string, row: Record<string, unknown>) => expect(inbox.acceptEvent({
    event_id: id, schema_version: '1', event_type: 'along.health_summary_updated',
    occurred_at: String(row.metric_version), timezone: zone,
    payload: { event_type: 'along.health_summary_updated', summaries: [row] },
  }, identity)).toMatchObject({ status: 'accepted' })
}

function stepSummary(daysAgo: number, value: number | null, revision?: number, type = 'steps') {
  const [start, end] = civilDayBounds(iso(now - daysAgo * day), zone)
  return { type, unit: type === 'steps' ? 'count' : 'kcal', statistic: 'sum', window: { start, end },
    timezone: zone, metric_version: iso(revision ?? Date.parse(end) + hour), summarizer_version: 'along-health-v1',
    availability: value === null ? 'unavailable' : 'ok', value }
}

it('reads deduplicated closed step and energy totals, keeping zero and excluding missing or open days', async () => {
  setup()
  const push = healthPush()
  push('steps-old-one', stepSummary(10, 2000))
  push('steps-old-two', stepSummary(9, 4000))
  push('steps-recent-zero', stepSummary(3, 0))
  push('steps-recent-two', stepSummary(2, 7000))
  push('steps-late-correction', stepSummary(2, 8000, now - hour))
  push('steps-missing', stepSummary(1, null))
  push('steps-open', stepSummary(0, 99999, now))
  for (const [index, offset] of [10, 9, 3, 2].entries()) {
    push(`energy-${index}`, stepSummary(offset, 100 * (index + 1), undefined, 'active_energy'))
  }
  const bound = { userId: USER, goalId: HEALTH }
  const list = memoryTools(memory, () => bound).find(tool => tool.name === 'along_memory_list')!
  expect(await list.execute(list.schema.parse({}), new AbortController().signal)).toMatchObject({ items: expect.arrayContaining([
    expect.objectContaining({ attributeKey: 'health.steps.daily', status: 'active', sampleCount: 4,
      sourceIds: ['steps-old-one', 'steps-old-two', 'steps-recent-zero', 'steps-late-correction'],
      data: expect.objectContaining({ unit: 'count', previous: expect.objectContaining({ daysWithData: 2, mean: 3000 }),
        recent: expect.objectContaining({ daysWithData: 2, mean: 4000 }), delta: 1000 }) }),
    expect.objectContaining({ attributeKey: 'health.active_energy.daily', status: 'active',
      data: expect.objectContaining({ unit: 'kcal', previous: expect.objectContaining({ mean: 150 }),
        recent: expect.objectContaining({ mean: 350 }), delta: 200 }) }),
  ]) })
  expect(memory.list({ userId: USER, goalId: TRADE }).items).toEqual([])
  expect(memory.list({ userId: USER }).items).toEqual([])
})

it('counts actual weight days rather than refreshes and suppresses old authorized readings after denial', () => {
  setup()
  const push = healthPush(), bound = { userId: USER, goalId: HEALTH }
  const reading = (daysAgo: number, value: number, time = now - daysAgo * day) => ({
    type: 'weight', unit: 'kg', statistic: 'latest', value, window: { start: iso(time), end: iso(time) },
    timezone: zone, metric_version: iso(time + hour), summarizer_version: 'along-health-v1', availability: 'ok',
  })
  const first = reading(3, 68)
  push('weight-first', first)
  push('weight-refresh', { ...first, metric_version: iso(now - 2 * day) })
  expect(memory.list(bound).items).toMatchObject([{ attributeKey: 'health.weight.daily', status: 'insufficient', sampleCount: 1 }])
  push('weight-older-one', reading(10, 70))
  push('weight-older-two', reading(9, 71))
  push('weight-last-of-day', reading(3, 69, now - 3 * day + hour))
  push('weight-recent-two', reading(1, 68))
  expect(memory.list(bound).items).toMatchObject([{ status: 'active', sampleCount: 4,
    data: { previous: { mean: 70.5 }, recent: { mean: 68.5 }, delta: -2 } }])
  const value = memory.list(bound, undefined, 10, 'ticket_health').items[0]!
  push('weight-denied', { ...reading(0, 1), value: null, availability: 'no_permission', metric_version: iso(now - hour) })
  expect(memory.list(bound).items).toEqual([])
  expect(memory.verifyEvidence(bound, 'ticket_health', [value.evidence_id!])).toBeUndefined()
  push('weight-fresh-grant', { ...reading(0, 69), metric_version: iso(now) })
  expect(memory.list(bound).items).toMatchObject([{ status: 'insufficient', sampleCount: 0 }])
})

function shiftedReport(end: number, fee: string, orders = 1): OKXHistoryReport {
  const report = structuredClone(reportFixture), shift = end - Date.parse(report.windowEnd)
  report.windowStart = iso(Date.parse(report.windowStart) + shift)
  report.windowEnd = iso(end)
  for (const row of [...report.sampleBills, ...report.sampleFills]) row.ts = String(Number(row.ts) + shift)
  report.groups.fills[0]!.feeCashflow = fee
  report.totals.orders = orders
  return report
}

function taskScope() {
  const task = store.insertTask({ userId: USER, goalId: TRADE, content: '检查实际只读记录' })
  store.appendTaskRevision({ userId: USER, taskId: task.id, content: task.content })
  store.ensureInputVersion(USER, TRADE)
  return { userId: USER, goalId: TRADE, taskId: task.id, taskRevision: 1, inputVersion: store.inputVersion(TRADE),
    ticketId: 'ticket_trade', executionKey: 'execution_trade' }
}

function tradingSetup() {
  setup()
  const scope = taskScope()
  const publish = (revision: number, generation = 1, state = 'ready') =>
    store.sources.acceptEvent(identity, { event_id: `evt_${generation}_${revision}`, goal_id: TRADE, provider: 'okx',
      generation, revision, state, capabilities: state === 'ready' ? ['trading_history'] : [],
      occurred_at: iso(Date.now()), reference: `ref_${generation}_${revision}` })
  const send = (revision: number, report: OKXHistoryReport, generation = 1) => {
    expect(publish(revision, generation)).toMatchObject({ status: 'accepted', applied: true })
    const requestId = store.sources.createRead(scope, { provider: 'okx', capability: 'trading_history' }).request_id
    const payload = { request_id: requestId, generation, revision, observed_at: report.windowEnd,
      state: 'ready', reference: `ref_${generation}_${revision}`, data: report }
    expect(store.sources.acceptReadResult(identity, payload)).toMatchObject({ status: 'accepted', state: 'ready' })
    expect(store.sources.acceptReadResult(identity, payload)).toMatchObject({ status: 'reused', state: 'ready' })
    return requestId
  }
  const windows = () => {
    const db = new DatabaseSync(path, { readOnly: true })
    try { return db.prepare('SELECT * FROM okx_memory_window ORDER BY window_end').all() }
    finally { db.close() }
  }
  return { scope, publish, send, windows }
}

it('compares same-grant rolling reports across restart, updates a corrected window, and clears on revoke', async () => {
  const { scope, publish, send, windows } = tradingSetup()
  send(1, shiftedReport(now, '-0.123456789123456789'))
  const same = send(2, shiftedReport(now, '-0.123456789123456788'))
  expect(windows()).toHaveLength(1)
  expect(memory.sourceObservation(scope, same)?.data.trend).toEqual({ status: 'insufficient', reason: 'no_equal_length_complete_window' })
  await memory.close()
  store.close()
  store = new AlongStore(path)
  memory = new MemoryService(store, backend)
  const next = now + day
  vi.mocked(Date.now).mockReturnValue(next)
  const latestReport = shiftedReport(next, '-0.123456789123456787', 0)
  const request = send(3, latestReport)
  expect(memory.sourceObservation(scope, request)?.data.trend).toMatchObject({
    status: 'active', windowsOverlap: true, previous: { end: iso(now), revision: 2 }, current: { end: iso(next) },
    orders: { previous: 1, current: 0, delta: -1 },
    fees: [{ currency: 'USDT', previous: '-0.123456789123456788', current: '-0.123456789123456787', delta: '0.000000000000000001' }],
  })
  expect(JSON.stringify(windows())).not.toContain(latestReport.sampleBills[0]!.billId)
  expect(memory.sourceObservation({ ...scope, userId: 'u_other' }, request)).toBeUndefined()
  expect(memory.sourceObservation({ ...scope, goalId: HEALTH }, request)).toBeUndefined()
  expect(memory.list(scope).items).toEqual([])
  expect(publish(4, 1, 'revoked').applied).toBe(true)
  expect(windows()).toEqual([])
  expect(memory.sourceObservation(scope, request)).toBeUndefined()
  const renewed = send(1, latestReport, 2)
  expect(memory.sourceObservation(scope, renewed)?.data.trend).toMatchObject({ status: 'insufficient' })
})

it.each(['delete', 'reset', 'replace source recommendation'] as const)('excludes incomplete or unequal windows and purges aggregate data on %s', kind => {
  const { scope, send, windows } = tradingSetup()
  send(1, shiftedReport(now, '-0.01'))
  const next = now + day
  vi.mocked(Date.now).mockReturnValue(next)
  const short = shiftedReport(next, '-0.02')
  short.windowStart = iso(Date.parse(short.windowStart) - day)
  const unmatched = send(2, short)
  expect(memory.sourceObservation(scope, unmatched)?.data.trend).toEqual({ status: 'insufficient', reason: 'no_equal_length_complete_window' })
  const incomplete = shiftedReport(next, '-0.03')
  incomplete.coverage.complete = false
  const pending = send(3, incomplete)
  expect(memory.sourceObservation(scope, pending)?.data.trend).toEqual({ status: 'insufficient', reason: 'current_coverage_incomplete' })
  expect(windows()).toHaveLength(3)
  if (kind === 'delete') store.deleteGoal(USER, TRADE, 'delete_trade', 0, () => [])
  else if (kind === 'reset') store.resetWorkspace(USER, 'reset_trade', 0)
  else store.replaceGoalDataSources(USER, TRADE, [])
  expect(windows()).toEqual([])
  expect(memory.sourceObservation(scope, pending)).toBeUndefined()
})
