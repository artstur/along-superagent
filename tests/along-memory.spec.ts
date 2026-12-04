/** Stage-D governance acceptance uses real SQLite/reopens, with a deliberately untrusted memory backend. */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AlongStore } from '../src/along/store.ts'
import { MemoryService, isCurrentMemoryEvidence } from '../src/along/memory/service.ts'
import { memoryTools } from '../src/along/memory/tools.ts'
import type { ExtractionInput, ExtractionResult, MemoryBackend, MemoryCandidate } from '../src/along/memory/model.ts'
import { MemoryBackendError } from '../src/along/memory/model.ts'
import { createInbox } from '../src/along/inbox.ts'
import { civilDayBounds } from '../src/along/task-schedule.ts'

const USER = 'u_memory', OTHER = 'u_other', GOAL = 'g_memory', SECOND = 'g_second'
let dir: string, path: string, store: AlongStore, service: MemoryService, backend: MemoryBackend
let response: (input: ExtractionInput) => ExtractionResult | Promise<ExtractionResult>
let serial: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'along-memory-')); path = join(dir, 'along.sqlite'); store = new AlongStore(path); serial = 0
  store.assertUser(USER, 'd_memory'); store.assertUser(OTHER, 'd_other')
  store.insertGoal({ userId: USER, goalId: GOAL, domain: 'health' })
  store.insertGoal({ userId: USER, goalId: SECOND, domain: 'health' })
  response = input => ({ requestId: `request-${input.attemptId}`, backendIds: ['sdk-node'],
    candidates: input.sources.map(source => candidate(source.id, source.text)) })
  backend = { extract: vi.fn(input => Promise.resolve(response(input))), search: vi.fn(async () => ['sdk-node']),
    clearUser: vi.fn(async () => {}), close: vi.fn(async () => {}) }
  service = new MemoryService(store, backend)
})
afterEach(async () => { await service.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })

function message(text = '以后尽量安排在晚饭前运动', goalId?: string, userId = USER) {
  const row = store.appendMessage({ userId, eventId: `e_${serial++}`, role: 'user', direction: 'inbound', text })
  if (goalId) store.linkMessageToGoals(row.id, [goalId], 'direct')
  return row
}
function candidate(id: string, quote: string, extra: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return { quote, topic: '运动时间偏好', category: 'preference', assertion: 'explicit', sourceMessageIds: [id],
    replaces: [], conflictsWith: [], backendIds: ['sdk-node'], ...extra }
}
const effective = () => store.memory.effective(USER)

it.each([
  ['我不喜欢游泳。','我不喜欢游泳。','explicit','candidate'],
  ['我不喜欢游泳。','喜欢游泳。','explicit',undefined],
  ['以后训练绝不安排在清早。','安排在清早。','explicit',undefined],
  ['以后训练绝不安排在清早。','以后训练绝不安排在清早。','negated','active'],
  ['请记住以后别给我安排游泳。','请记住以后别给我安排游泳。','explicit','active'],
] as const)('governs negative quotations against the original clause: %s / %s',async(text,quote,assertion,status)=>{
  const source=message(text)
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(source.id,quote,{assertion})]})
  await service.runBatch(USER)
  const rows=store.memory.memories(USER)
  if(!status){expect(rows).toEqual([]);return}
  expect(rows).toEqual([expect.objectContaining({content:quote,status,assertion:status==='candidate'?'negated':'explicit'})])
  expect(effective()).toHaveLength(status==='active'?1:0)
})

describe('long-term memory evidence and scope (BC-04-01..07/13)', () => {
  it('keeps settled preferences while a reset invalidates old context and a late extraction', async () => {
    const preference = message('工作日晚上八点后不要提醒我', GOAL)
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(preference.id, preference.text)] })
    await service.runBatch(USER)
    const oldChat = message('这个旧目标改成每天提醒')
    let settle!: (result: ExtractionResult) => void
    response = () => new Promise(resolve => { settle = resolve })
    const extraction = service.runBatch(USER)
    expect(settle).toBeTypeOf('function')
    const saved = effective()
    expect(store.resetWorkspace(USER, 'memory-reset', 0)).toMatchObject({ version: 1 })
    settle({ backendIds: ['sdk-node'], candidates: [candidate(oldChat.id, oldChat.text, { topic: '旧目标' })] })
    expect(await extraction).toMatchObject({ saved: 0 })
    expect(await service.runBatch(USER)).toMatchObject({ status: 'idle' })
    expect(service.context({ userId: USER }, [preference, oldChat])).toMatchObject({ messages: [], memories: saved })
    expect(saved).toMatchObject([{ content: preference.text, sourceMessageIds: [preference.id] }])
    expect(await service.search({ userId: USER }, '几点提醒')).toMatchObject({ memories: saved })
  })

  it('promotes an explicit preference with original evidence and stable revision; retries are idle', async () => {
    const source = message()
    expect(await service.runBatch(USER)).toMatchObject({ processed: 1, saved: 1, status: 'done' })
    expect(effective()).toEqual([expect.objectContaining({ content: source.text, status: 'active', revision: 1, sourceMessageIds: [source.id] })])
    expect(await service.runBatch(USER)).toMatchObject({ status: 'idle' })
    expect(backend.extract).toHaveBeenCalledTimes(1)
    const read = await service.search({ userId: USER, goalId: SECOND }, '什么时候运动')
    expect(read).toMatchObject({ degraded: false, memories: [{ content: source.text }] })
    expect(store.memory.attempts(USER)).toEqual([expect.objectContaining({ status: 'done', requestId: expect.stringContaining('request-') })])
  })
  it.each([
    ['今天改到晚饭前', 'temporary', 'explicit'],
    ['这次训练每周最多三次', 'goal_constraint', 'explicit'],
    ['朋友说他喜欢晨跑', 'preference', 'quoted'],
    ['如果我喜欢晨跑就好了', 'preference', 'hypothetical'],
    ['我不喜欢晨跑', 'preference', 'negated'],
    ['可能我喜欢晨跑', 'preference', 'inferred'],
  ] as const)('withholds %s from effective facts', async (text, category, assertion) => {
    const source = message(text, GOAL)
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(source.id, text, { category, assertion })] })
    expect((await service.runBatch(USER)).status).toBe('done')
    expect(effective()).toEqual([])
    if (category === 'preference') expect(store.memory.memories(USER)[0]?.status).toBe('candidate')
    else expect(store.memory.memories(USER)).toHaveLength(0)
  })
  it('never feeds assistant suggestions, task feedback or health summaries into extraction', async () => {
    store.appendMessage({ userId: USER, eventId: 'e_assistant', role: 'assistant', direction: 'outbound', text: '建议晚上跑步' })
    for (const [eventId, eventType] of [['e_health', 'along.health_summary_updated'], ['e_task', 'along.message']]) {
      store.appendMessage({ userId: USER, eventId: eventId!, role: 'user', direction: 'inbound', text: '步数 10000' })
      store.saveInboxEvent({ userId: USER, eventId: eventId!, schemaVersion: '1', eventType: eventType!, deviceId: 'd_memory',
        receivedAt: new Date().toISOString(), payload: {}, payloadHash: 'health', status: 'accepted' })
    }
    expect(await service.runBatch(USER)).toMatchObject({ status: 'idle' })
    expect(backend.extract).not.toHaveBeenCalled()
  })
  it('does not let source ownership, invented quotes or SDK refs be asserted by the model', async () => {
    const source = message(), foreign = message('别人偏好', undefined, OTHER)
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(foreign.id, foreign.text), candidate(source.id, '原文不存在的偏好')] })
    expect((await service.runBatch(USER)).status).toBe('done')
    expect(effective()).toHaveLength(0)
    message('另一个偏好')
    response = input => ({ backendIds: [], candidates: [candidate(input.sources[0]!.id, input.sources[0]!.text)] })
    expect((await service.runBatch(USER)).status).toBe('pending')
    expect(effective()).toHaveLength(0)
  })
  it('respects goal scope and refuses unlinked/foreign scopes before contacting the SDK', async () => {
    const source = message('在这个长期目标中我只做低冲击训练', GOAL)
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(source.id, source.text, { category: 'fact', goalId: GOAL })] })
    await service.runBatch(USER)
    expect((await service.search({ userId: USER, goalId: GOAL }, '训练')).memories).toHaveLength(1)
    expect((await service.search({ userId: USER, goalId: SECOND }, '训练')).memories).toHaveLength(0)
    expect((await service.search({ userId: USER }, '训练')).memories).toHaveLength(0)
    await expect(service.search({ userId: OTHER, goalId: GOAL }, '训练')).rejects.toThrow('not found')
    expect(() => service.forget({ userId: USER, goalId: SECOND }, store.memory.memories(USER)[0]!.id)).toThrow('not found')
  })
  it('requires explicit correction links; unresolved contradictions withhold both versions', async () => {
    message(); await service.runBatch(USER)
    const older = effective()[0]!
    const newer = message('以后都在早上运动')
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(newer.id, newer.text, { replaces: [older.id] })] })
    await service.runBatch(USER)
    expect(effective().map(item => item.content)).toEqual([newer.text])
    expect(store.memory.memories(USER).find(item => item.id === older.id)?.status).toBe('superseded')
    message('以后只安排夜跑')
    const morning = effective()[0]!
    response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source =>
      candidate(source.id, source.text, { conflictsWith: [morning.id] })) })
    await service.runBatch(USER)
    expect(effective()).toHaveLength(0)
    expect((await service.search({ userId: USER }, '运动')).needsClarification).toBe(true)
    expect(store.memory.memories(USER).filter(item => item.status === 'conflict')).toHaveLength(2)
  })
  it('keeps a foreign replacement target unchanged and does not accept that candidate', async () => {
    const first = message(); await service.runBatch(USER)
    const other = message('其他用户的偏好', undefined, OTHER)
    await service.runBatch(OTHER)
    const foreign = store.memory.effective(OTHER)[0]!
    const source = message('以后早上运动')
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(source.id, source.text, { replaces: [foreign.id] })] })
    await service.runBatch(USER)
    expect(effective().map(item => item.content)).toEqual([first.text])
    expect(store.memory.effective(OTHER).map(item => item.content)).toEqual([other.text])
  })
  it('expires valid facts without waiting for another extraction', async () => {
    const source = message()
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(source.id, source.text, { expiresAt: '2027-01-01T00:00:00.000Z' })] })
    await service.runBatch(USER)
    expect(store.memory.effective(USER, undefined, Date.parse('2026-11-15T00:00:00Z'))).toHaveLength(1)
    expect(store.memory.effective(USER, undefined, Date.parse('2027-02-01T00:00:00Z'))).toHaveLength(0)
  })
  it.each([undefined, 'replaces', 'conflictsWith'] as const)('does not let an expired fact block fresh evidence with %s links', async link => {
    const start = Date.parse('2030-01-01T00:00:00.000Z'), expiresAt = new Date(start + 1000).toISOString()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      const older = message('我今年长期住在上海')
      response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(older.id, older.text, { category: 'fact', expiresAt })] })
      await service.runBatch(USER)
      const expired = effective()[0]!
      clock.mockReturnValue(Date.parse(expiresAt))
      expect(effective()).toHaveLength(0)
      const newer = message('我今后长期住在北京')
      response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(newer.id, newer.text,
        { category: 'fact', ...(link ? { [link]: [expired.id] } : {}) })] })
      expect(await service.runBatch(USER)).toMatchObject({ saved: 1, status: 'done' })
      expect(await service.search({ userId: USER }, '常住城市')).toMatchObject({
        memories: [{ content: newer.text, status: 'active' }], needsClarification: false,
      })
      expect(store.memory.memories(USER).find(item => item.id === expired.id)?.status).toBe(link === 'replaces' ? 'superseded' : 'active')
    } finally { clock.mockRestore() }
  })
  it('stops expired conflicts requesting clarification and accepts a later explicit fact', async () => {
    const start = Date.parse('2030-01-01T00:00:00.000Z'), expiresAt = new Date(start + 1000).toISOString()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source => candidate(source.id, source.text, { expiresAt })) })
      message('以后安排早上运动'); await service.runBatch(USER)
      const older = effective()[0]!
      response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source =>
        candidate(source.id, source.text, { expiresAt, conflictsWith: [older.id] })) })
      message('以后只想晚上运动'); await service.runBatch(USER)
      expect((await service.search({ userId: USER }, '运动时间')).needsClarification).toBe(true)
      let release!: (ids: string[]) => void
      vi.mocked(backend.search).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      const lookup = service.search({ userId: USER }, '运动时间')
      clock.mockReturnValue(Date.parse(expiresAt))
      release(['sdk-node'])
      expect(await lookup).toMatchObject({ memories: [], needsClarification: false })
      const current = message('今后都安排中午运动')
      response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(current.id, current.text)] })
      await service.runBatch(USER)
      expect(await service.search({ userId: USER }, '运动时间')).toMatchObject({
        memories: [{ content: current.text, status: 'active' }], needsClarification: false,
      })
      expect(store.memory.memories(USER).filter(item => item.status === 'conflict')).toHaveLength(2)
    } finally { clock.mockRestore() }
  })
})

it('keeps a broad-topic collision from invalidating a supported memory and rejects a question as a fact', async () => {
  const first = message('我很关注我的健康')
  response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(first.id, first.text, { topic: '健康关注' })] })
  await service.runBatch(USER)
  const bedtime = message('以后想在晚上 11 点前睡')
  const question = message('我最近睡得还好？')
  response = () => ({ backendIds: ['sdk-node'], candidates: [
    candidate(bedtime.id, bedtime.text, { topic: '健康关注' }),
    candidate(question.id, question.text, { category: 'fact', topic: '睡眠状况' }),
  ] })
  await service.runBatch(USER)
  expect(effective().map(item => item.content)).toEqual([first.text])
  expect(store.memory.memories(USER)).toMatchObject([{ status: 'active' }, { status: 'candidate', content: bedtime.text }])
})

it('extracts only the accepted human note and keeps actions and withdrawal scoped to the original task', async () => {
  const inbox = createInbox(store), task = store.insertTask({ userId: USER, goalId: GOAL, content: '完成训练' })
  const identity = { userId: USER, deviceId: 'd_memory' }
  const send = (eventId: string, kind: string, note?: string) => inbox.acceptEvent({
    event_id: eventId, schema_version: '1', event_type: 'along.message', kind, task_id: task.id,
    occurred_at: new Date().toISOString(), timezone: 'Asia/Shanghai',
    payload: { event_type: 'along.message', kind, task_id: task.id, ...(note ? { note } : {}) },
  }, identity)
  const note = '以后这项训练不要太早提醒我'
  expect(send('feedback_note', 'task.feedback', note)).toMatchObject({ status: 'accepted' })
  expect(send('feedback_done', 'task.completed')).toMatchObject({ status: 'accepted' })
  send('feedback_duplicate', 'task.completed')
  response = input => {
    expect(input.sources).toMatchObject([{ text: note, feedbackGoalId: GOAL }])
    return { backendIds: ['sdk-node'], candidates: [candidate(input.sources[0]!.id, note, { goalId: GOAL })] }
  }
  expect(await service.runBatch(USER)).toMatchObject({ processed: 1, saved: 1 })
  expect(service.list({ userId: USER }).items).toEqual([])
  expect(service.list({ userId: USER, goalId: SECOND }).items).toEqual([])
  const scope = { userId: USER, goalId: GOAL }
  const view = service.list(scope, undefined, 1, 'current_ticket')
  const entry = view.items[0]!
  expect(entry).toMatchObject({ kind: 'feedback', sampleCount: 2, data: { counts: { 'task.feedback': 1, 'task.completed': 1 } } })
  expect(service.list(scope, view.next_cursor!).items).toMatchObject([{ kind: 'statement', content: note }])
  expect(service.verifyEvidence(scope, 'foreign_ticket', [entry.evidence_id!])).toBeUndefined()
  expect(service.verifyEvidence(scope, 'current_ticket', [entry.evidence_id!])).toMatchObject([{ kind: 'feedback' }])
  expect(service.forget(scope, entry.id)).toMatchObject({ withdrawnIds: [entry.id] })
  expect(service.list(scope).items.map(item => item.kind)).toEqual(['statement'])
  expect(service.verifyEvidence(scope, 'current_ticket', [entry.evidence_id!])).toBeUndefined()
  expect(() => service.forget({ userId: USER, goalId: SECOND }, entry.id)).toThrow('not found')
})

it('derives movement and cross-midnight sleep through one reader with window deduplication and source denial', () => {
  const now = Date.parse('2026-11-30T12:00:00Z'), zone = 'Asia/Shanghai'
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    const inbox = createInbox(store), identity = { userId: USER, deviceId: 'd_memory' }
    function push(id: string, row: Record<string, unknown>) {
      expect(inbox.acceptEvent({ event_id: id, schema_version: '1', event_type: 'along.health_summary_updated',
        occurred_at: String(row.metric_version), timezone: zone,
        payload: { event_type: 'along.health_summary_updated', summaries: [row] },
      }, identity)).toMatchObject({ status: 'accepted' })
    }
    for (const [i, time] of ['15:40', '15:50', '16:10', '16:20', '16:30'].entries()) {
      const from = new Date(Date.UTC(2026, 10, 25 + i, 12)).toISOString()
      const [start, end] = civilDayBounds(from, zone, 18)
      const onset = Date.parse(`2026-11-${25 + i}T${time}:00Z`)
      const wake = new Date(onset + 7 * 3_600_000).toISOString()
      const row = { type: 'sleep', metric_version: wake, availability: 'ok', summarizer_version: 'along-health-v1',
        timezone: zone, unit: 'min', statistic: 'night_sum', value: 420, window: { start, end },
        context: { windowDays: 7, daysWithData: 1, averageThroughAt: wake, latestWindowOpen: true,
          latestNightMinutes: 420, latestSleepStartAt: new Date(onset).toISOString(), latestWakeAt: wake, latestAsleepSegmentCount: 1 } }
      push(`sleep_${i}`, row)
      if (i === 1) push('sleep_duplicate_window', row)
    }
    const [start, end] = civilDayBounds(new Date(now).toISOString(), zone)
    const version = new Date(now).toISOString()
    push('workout_record', { type: 'workout', metric_version: version, availability: 'ok', summarizer_version: 'along-health-v1',
      timezone: zone, unit: 'min', statistic: 'sum', value: 42, window: { start, end },
      context: { windowDays: 28, weekStartAt: start, todayMinutes: 42, todayCount: 1, yesterdayMinutes: 0,
        latestWorkoutAt: version, patterns: [{ activity: 'cycling', weekday: 1, hour: 18, count: 3, recentCount: 2,
          averageMinutes: 42, lastObservedAt: start }] } })
    const scope = { userId: USER, goalId: GOAL }
    expect(service.list(scope).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ attributeKey: 'health.sleep.onset', sampleCount: 5, data: expect.objectContaining({ localTime: '00:10' }) }),
      expect.objectContaining({ attributeKey: 'health.workout.time', sampleCount: 3, data: expect.objectContaining({
        groups: [expect.objectContaining({ activity: 'cycling', hour: 18 })],
      }) }),
    ]))
    expect(service.list({ userId: OTHER }).items).toEqual([])
    const evidence = service.list(scope, undefined, 10, 'health_ticket').items.find(item => item.attributeKey === 'health.sleep.onset')!
    push('sleep_denied', { type: 'sleep', metric_version: version, availability: 'no_permission', summarizer_version: 'along-health-v1',
      timezone: zone, unit: 'min', statistic: 'night_sum', window: { start, end } })
    expect(service.list(scope).items.map(item => item.attributeKey)).toEqual(['health.workout.time'])
    expect(service.verifyEvidence(scope, 'health_ticket', [evidence.evidence_id!])).toBeUndefined()
  } finally { clock.mockRestore() }
})

describe('withdrawal and context (BC-04-08..11/14)', () => {
  it.each([SECOND, undefined])('rebuilds an independent identical quote in scope %s after goal-specific withdrawal', async keptGoal => {
    const quote = '这个长期项目由李老师指导'
    const withdrawnSource = message(quote, GOAL), keptSource = message(quote, keptGoal)
    response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source => candidate(source.id, source.text,
      { category: 'fact', goalId: source.goalIds[0] })) })
    await service.runBatch(USER)
    const before = store.memory.memories(USER)
    const withdrawn = before.find(item => item.sourceMessageIds.includes(withdrawnSource.id))!
    const retained = before.find(item => item.sourceMessageIds.includes(keptSource.id))!
    expect(service.forget({ userId: USER, goalId: GOAL }, withdrawn.id).withdrawnIds).toEqual([withdrawn.id])
    response = input => ({ backendIds: ['rebuilt-node'], candidates: input.sources.map(source => candidate(source.id, source.text,
      { category: 'fact', goalId: source.goalIds[0], backendIds: ['rebuilt-node'] })) })
    vi.mocked(backend.search).mockResolvedValue(['rebuilt-node'])
    expect(await service.runBatch(USER)).toMatchObject({ processed: 1, saved: 1, status: 'done' })
    expect(await service.search({ userId: USER, goalId: keptGoal }, '指导老师')).toMatchObject({
      degraded: false, memories: [{ id: retained.id, content: quote, revision: 1 }],
    })
    expect(store.memory.memories(USER).find(item => item.id === withdrawn.id)?.status).toBe('withdrawn')
    expect(await service.runBatch(USER)).toMatchObject({ status: 'idle' })
    await service.close(); store.close()
    store = new AlongStore(path); service = new MemoryService(store, backend)
    expect(await service.search({ userId: USER, goalId: keptGoal }, '指导老师')).toMatchObject({ memories: [{ id: retained.id }] })
  })
  it.each([GOAL, undefined])('keeps hash suppression in the withdrawn scope %s despite a renamed topic', async goalId => {
    const quote = '我长期只参加低冲击训练'
    const root = message(quote, goalId), duplicate = message(quote, GOAL)
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(root.id, quote, { goalId })] })
    await service.runBatch(USER)
    const memory = store.memory.memories(USER)[0]!
    service.forget({ userId: USER, goalId }, memory.id)
    expect(store.memory.suppressed(USER, candidate(duplicate.id, quote, { topic: '换了名字的主题', goalId: GOAL }), duplicate.seq)).toBe(true)
    expect(store.memory.suppressed(USER, candidate(root.id, quote, { topic: '其他主题', goalId: SECOND }), root.seq)).toBe(true)
    const fresh = message(quote, GOAL)
    expect(store.memory.suppressed(USER, candidate(fresh.id, quote, { topic: '换了名字的主题', goalId: GOAL }), fresh.seq)).toBe(false)
  })
  it('keeps SQLite fallback after deletion and failed rebuild, including reopen, until retry succeeds', async () => {
    const withdrawn = message(), kept = message('我长期居住在上海')
    response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source => candidate(source.id, source.text, { topic: source.id })) })
    await service.runBatch(USER)
    const keptBefore = effective().find(item => item.sourceMessageIds.includes(kept.id))!
    service.forget({ userId: USER }, effective().find(item => item.sourceMessageIds.includes(withdrawn.id))!.id)
    vi.mocked(backend.search).mockResolvedValue([])
    vi.mocked(backend.extract).mockRejectedValueOnce(new Error('synthetic rebuild outage'))
    expect(await service.runBatch(USER)).toMatchObject({ status: 'pending' })
    expect(effective()).toEqual([keptBefore])
    expect(await service.search({ userId: USER }, '常住城市')).toMatchObject({ degraded: true, memories: [{ id: keptBefore.id }] })
    await service.close(); store.close()
    store = new AlongStore(path); service = new MemoryService(store, backend)
    expect(await service.search({ userId: USER }, '常住城市')).toMatchObject({ degraded: true, memories: [{ id: keptBefore.id }] })
    expect(backend.search).not.toHaveBeenCalled()
    response = input => ({ backendIds: ['rebuilt-node'], candidates: input.sources.map(source => candidate(source.id, source.text,
      { topic: source.id, backendIds: ['rebuilt-node'] })) })
    vi.mocked(backend.search).mockResolvedValue(['rebuilt-node'])
    expect(await service.runBatch(USER)).toMatchObject({ status: 'done', processed: 1 })
    expect(backend.clearUser).toHaveBeenCalledTimes(1)
    expect(await service.search({ userId: USER }, '常住城市')).toMatchObject({ degraded: false, memories: [{ id: keptBefore.id, revision: 1 }] })
    expect(backend.search).toHaveBeenCalledTimes(1)
  })
  it('keeps all retained SQLite facts available between projection rebuild pages', async () => {
    for (let index = 0; index < 22; index++) message(`独立长期事实 ${index}`)
    response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source => candidate(source.id, source.text, { topic: source.id })) })
    await service.runBatch(USER); await service.runBatch(USER)
    service.forget({ userId: USER }, effective()[0]!.id)
    const projected: string[] = []
    response = input => {
      const backendIds = input.sources.map(source => `rebuilt-${source.id}`)
      projected.push(...backendIds)
      return { backendIds, candidates: input.sources.map((source, index) => candidate(source.id, source.text,
        { topic: source.id, backendIds: [backendIds[index]!] })) }
    }
    vi.mocked(backend.search).mockImplementation(async () => [...projected])
    expect(await service.runBatch(USER)).toMatchObject({ processed: 20, status: 'done' })
    const during = await service.search({ userId: USER }, '长期事实', 50)
    expect(during.degraded).toBe(true); expect(during.memories).toHaveLength(21)
    expect(await service.runBatch(USER)).toMatchObject({ processed: 1, status: 'done' })
    const after = await service.search({ userId: USER }, '长期事实', 50)
    expect(after.degraded).toBe(false); expect(after.memories).toHaveLength(21)
    expect(backend.clearUser).toHaveBeenCalledTimes(1)
  })
  it('finishes an empty projection rebuild without leaving healthy searches degraded', async () => {
    message(); await service.runBatch(USER)
    service.forget({ userId: USER }, effective()[0]!.id)
    vi.mocked(backend.search).mockResolvedValue([])
    expect(await service.runBatch(USER)).toMatchObject({ status: 'idle' })
    expect(await service.search({ userId: USER }, '运动')).toMatchObject({ degraded: false, memories: [] })
    expect(backend.clearUser).toHaveBeenCalledTimes(1)
  })
  it('rechecks projection state when a withdrawal happens during an SDK search', async () => {
    message(); const kept = message('我长期居住在上海')
    response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source => candidate(source.id, source.text, { topic: source.id })) })
    await service.runBatch(USER)
    let release!: (ids: string[]) => void
    vi.mocked(backend.search).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const lookup = service.search({ userId: USER }, '常住城市')
    service.forget({ userId: USER }, effective().find(item => !item.sourceMessageIds.includes(kept.id))!.id)
    release([])
    expect(await lookup).toMatchObject({ degraded: true, memories: [{ content: kept.text }] })
  })
  it('withdraws immediately, preserves history/tasks, keeps labelled historical context, survives reopen and blocks old extraction', async () => {
    const source = message(); await service.runBatch(USER)
    const memory = effective()[0]!
    const summary = store.appendMessage({ userId: USER, eventId: 'e_summary', role: 'assistant', direction: 'outbound', text: '用户喜欢晚饭前运动' })
    store.insertTask({ userId: USER, goalId: GOAL, taskId: 't_unchanged', content: '明晚跑步' })
    const counts = store.counts(USER), tasks = store.listTasks(USER).items
    expect(service.forget({ userId: USER }, memory.id).withdrawnIds).toEqual([memory.id])
    expect((await service.search({ userId: USER }, '运动')).memories).toHaveLength(0)
    expect(service.context({ userId: USER }, [source, summary]).messages).toEqual([summary])
    expect(service.context({ userId: USER }, [source, summary]).history).toEqual([expect.objectContaining({ id: memory.id, status: 'withdrawn' })])
    expect(store.getMessage(USER, source.id)?.text).toBe(source.text)
    expect(store.counts(USER)).toEqual(counts); expect(store.listTasks(USER).items).toEqual(tasks)
    await service.close(); store.close()
    store = new AlongStore(path); service = new MemoryService(store, backend)
    expect(effective()).toHaveLength(0)
    await service.runBatch(USER) // deletes old SDK user projection before any rebuild
    expect(backend.clearUser).toHaveBeenCalledWith(USER)
    expect(store.memory.sources(USER)).not.toContainEqual(expect.objectContaining({ id: source.id }))
    expect(effective()).toHaveLength(0)
    const fresh = message('今天跑了十分钟')
    expect(service.context({ userId: USER }, [source, fresh]).messages).toEqual([fresh])
    expect(service.context({ userId: USER }, [{ ...fresh, text: source.text }]).messages).toEqual([])
  })
  it('does not return an SDK hit withdrawn while search is in flight', async () => {
    message(); await service.runBatch(USER)
    let release!: (ids: string[]) => void
    vi.mocked(backend.search).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const lookup = service.search({ userId: USER }, '运动')
    service.forget({ userId: USER }, effective()[0]!.id)
    release(['sdk-node', 'sdk-profile-never-governed'])
    expect((await lookup).memories).toHaveLength(0)
  })
  it('does not revive old evidence when withdrawal happens during extraction', async () => {
    const source = message(); await service.runBatch(USER)
    const id = effective()[0]!.id
    message('其他长期信息')
    let finish!: (value: ExtractionResult) => void
    response = () => new Promise(resolve => { finish = resolve })
    const batch = service.runBatch(USER)
    service.forget({ userId: USER }, id)
    finish({ backendIds: ['sdk-node'], candidates: [candidate(source.id, source.text)] })
    await batch
    expect(effective()).toHaveLength(0)
  })
  it('retries failed cleanup, preserves another user and allows a new post-withdrawal explicit statement', async () => {
    message(); await service.runBatch(USER)
    service.forget({ userId: USER }, effective()[0]!.id)
    vi.mocked(backend.clearUser).mockRejectedValueOnce(new Error('synthetic failure'))
    expect((await service.runBatch(USER)).status).toBe('pending')
    expect(store.memory.cleanupGeneration(USER)).toBeDefined()
    const other = message('其他用户偏好', undefined, OTHER)
    await service.runBatch(OTHER)
    message('以后还是安排在晚饭前运动')
    expect((await service.runBatch(USER)).status).toBe('done')
    expect(effective()).toHaveLength(1)
    expect(store.memory.effective(OTHER).map(item => item.content)).toEqual([other.text])
    expect(backend.clearUser).not.toHaveBeenCalledWith(OTHER)
  })
  it('rebuilds unaffected memories once without reactivating withdrawals or duplicating effective versions', async () => {
    const first = message(), second = message('我长期居住在上海')
    response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source => candidate(source.id, source.text,
      { topic: source.id === second.id ? '常住城市' : '运动时间偏好' })) })
    await service.runBatch(USER)
    const before = effective().find(item => item.topic === '常住城市')!
    service.forget({ userId: USER }, effective().find(item => item.topic === '运动时间偏好')!.id)
    expect((await service.runBatch(USER)).status).toBe('done')
    expect(effective()).toEqual([expect.objectContaining({ id: before.id, revision: 1, content: second.text })])
    expect(store.memory.sources(USER).map(item => item.id)).not.toContain(first.id)
    expect((await service.runBatch(USER)).status).toBe('idle')
  })
  it('does not resend ungoverned old paraphrases after forgetting; old retained facts rebuild only their governed quote', async () => {
    const first = message(), other = message('我长期居住在上海。顺便说一下以前的一些安排。')
    response = () => ({ backendIds: ['sdk-node'], candidates: [candidate(first.id, first.text),
      candidate(other.id, '我长期居住在上海。', { topic: '常住城市' })] })
    await service.runBatch(USER)
    message('没有进入首次提取证据的旧偏好转述')
    service.forget({ userId: USER }, effective().find(item => item.topic === '运动时间偏好')!.id)
    const rebuild = store.memory.sources(USER)
    expect(rebuild.map(item => item.id)).toEqual([other.id])
    expect(rebuild[0]!.text).toBe('我长期居住在上海。')
  })
})

describe('failure recovery and migrations (BC-04-12, §2.5.4)', () => {
  it('bounds extraction batches at 20 messages and resumes with the next server-ordered page', async () => {
    for (let index = 0; index < 21; index++) message(`长期事实 ${index}`)
    response = input => ({ backendIds: ['sdk-node'], candidates: input.sources.map(source => candidate(source.id, source.text, { topic: source.id })) })
    expect((await service.runBatch(USER)).processed).toBe(20)
    expect((await service.runBatch(USER)).processed).toBe(1)
    expect((await service.runBatch(USER)).status).toBe('idle')
    expect(effective()).toHaveLength(21)
    expect(backend.extract).toHaveBeenCalledTimes(2)
  })
  it('exposes strict tools bound only by the host and refuses missing work scope', async () => {
    message(); await service.runBatch(USER)
    const tools = memoryTools(service, () => ({ userId: USER, goalId: GOAL }))
    const search = tools.find(tool => tool.name === 'along_memory_search')!
    const forget = tools.find(tool => tool.name === 'along_memory_forget')!
    expect(search.schema.safeParse({ query: '偏好', user_id: OTHER }).success).toBe(false)
    expect(forget.schema.safeParse({ memory_id: effective()[0]!.id, goal_id: SECOND }).success).toBe(false)
    const result = await search.execute(search.schema.parse({ query: '偏好' }), new AbortController().signal)
    expect(result).toMatchObject({ memories: [{ userId: USER }] })
    const unbound = memoryTools(service, () => undefined)[0]!
    await expect(unbound.execute({ query: '偏好' }, new AbortController().signal)).rejects.toThrow('host-bound')
  })
  it('falls back to governed SQLite content during SDK failure; unknown SDK summaries never become facts', async () => {
    message(); await service.runBatch(USER)
    vi.mocked(backend.search).mockResolvedValueOnce(['untracked-sdk-summary'])
    expect((await service.search({ userId: USER }, '运动')).memories).toHaveLength(0)
    vi.mocked(backend.search).mockRejectedValueOnce(new Error('secret=must-not-escape'))
    const result = await service.search({ userId: USER }, '运动')
    expect(result).toMatchObject({ degraded: true, memories: [{ status: 'active' }] })
    expect(JSON.stringify(result)).not.toContain('must-not-escape')
  })
  it('preserves SDK request mapping after a local commit failure, then retries the same logical operation once', async () => {
    message()
    const save = vi.spyOn(store.memory, 'save').mockImplementationOnce(() => { throw new Error('local commit failed') })
    expect((await service.runBatch(USER)).status).toBe('pending')
    expect(effective()).toHaveLength(0)
    expect(store.memory.attempts(USER)[0]).toMatchObject({ status: 'failed', requestId: expect.stringContaining('request-') })
    save.mockRestore()
    await service.runBatch(USER)
    const attempts = store.memory.attempts(USER)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]!.operationId).toBe(attempts[1]!.operationId)
    expect(attempts[0]!.id).not.toBe(attempts[1]!.id)
    expect(effective()).toHaveLength(1)
    expect(effective()[0]!.revision).toBe(1)
    expect((await service.runBatch(USER)).status).toBe('idle')
  })
  it('keeps failed extraction pending across a real reopen', async () => {
    message(); vi.mocked(backend.extract).mockRejectedValueOnce(new Error('offline'))
    expect((await service.runBatch(USER)).status).toBe('pending')
    await service.close(); store.close(); store = new AlongStore(path); service = new MemoryService(store, backend)
    expect((await service.runBatch(USER)).status).toBe('done')
    expect(store.memory.attempts(USER)).toHaveLength(2)
  })
  it('migrates a stage-A schema-1 DB without changing history or task rows', () => {
    const source = message()
    store.close()
    const raw = new DatabaseSync(path)
    raw.prepare("UPDATE meta SET value='1' WHERE key='schema_version'").run()
    for (const table of ['memory_detail', 'memory_operation', 'memory_attempt', 'memory_processed', 'memory_suppression', 'memory_blocked_source', 'memory_cleanup']) {
      raw.exec(`DROP TABLE ${table}`)
    }
    raw.close()
    store = new AlongStore(path)
    expect(store.getMessage(USER, source.id)?.text).toBe(source.text)
    expect(store.memory.memories(USER)).toEqual([])
  })
})

describe('backend failures stay diagnosable', () => {
  it('reports the backend reason and counts consecutive failures until a page succeeds', async () => {
    const source = message()
    vi.mocked(backend.extract).mockRejectedValue(new MemoryBackendError('classification_empty_content'))
    expect(await service.runBatch(USER)).toMatchObject({ status: 'pending', reason: 'classification_empty_content' })
    expect(service.failureStreak(USER)).toBe(1)
    expect(await service.runBatch(USER)).toMatchObject({ status: 'pending', reason: 'classification_empty_content' })
    expect(service.failureStreak(USER)).toBe(2)
    vi.mocked(backend.extract).mockResolvedValue({ requestId: 'r', backendIds: ['sdk-node'],
      candidates: [candidate(source.id, source.text)] })
    expect(await service.runBatch(USER)).toMatchObject({ status: 'done', saved: 1 })
    expect(service.failureStreak(USER)).toBe(0)
  })
  it('never leaks provider text into the reason', async () => {
    message()
    vi.mocked(backend.extract).mockRejectedValue(new Error('provider said sk-secret-value'))
    expect(await service.runBatch(USER)).toMatchObject({ status: 'pending', reason: 'memory_unavailable' })
    expect(JSON.stringify(await service.runBatch(USER))).not.toContain('sk-secret-value')
  })
})

describe('user-facing memory document', () => {
  const now = new Date('2026-11-30T12:00:00Z')
  const section = (text: string, evidence: {memory_id:string;revision:number}[], goal_id?: string) => ({
    theme:'activities', ...(goal_id ? {goal_id} : {}), paragraphs:[[{text,evidence}]],
  })
  function seed(text:string, topic:string, goalId?:string, extra:Partial<MemoryCandidate> = {}) {
    const source=message(text,goalId)
    return store.memory.save(USER,candidate(source.id,text,{topic,goalId,...extra}),source.seq,extra.backendIds??[],'active')
  }
  const ref=(item:{id:string;revision:number})=>({memory_id:item.id,revision:item.revision})

  it('reads originals, checks scope and meaning, and immediately replaces an incorrect published sentence', async () => {
    const light=seed('我偏好轻徒步','徒步偏好')
    const difficult=seed('梧桐山对我来说难度偏高','徒步难度')
    const scoped=seed('这个训练计划只在工作日提醒我','训练计划',GOAL)
    seed('我暂时每晚走路','短期偏好',undefined,{expiresAt:'2026-11-29T23:00:00Z'})
    store.appendGoalRevision({userId:USER,goalId:GOAL,title:'训练计划',status:'active'})
    const original=store.memoryDocument.read(USER,now)
    expect(original.updated_at).toBeNull()
    expect(JSON.stringify(original)).toContain(light.content)
    expect(JSON.stringify(original)).not.toContain('暂时')
    expect(store.memoryDocument.read(OTHER,now).sections).toEqual([])
    const wrong='你不喜欢梧桐山。'
    const paraphrase='你更喜欢轻徒步。'
    const summarize=vi.fn(async ({goals})=>goals.length
      ? [section('你每个工作日都练三次。',[ref(scoped)],GOAL)]
      : [section(paraphrase,[ref(light)]),section(wrong,[ref(difficult)]),
        section('你每天徒步两次。',[{memory_id:'fabricated',revision:1}]),
        section('你工作日训练。',[ref(scoped)])])
    const verify=vi.fn(async ({sentences})=>sentences.map(({text}:{text:string})=>!text.includes('三次')))
    store.memoryDocument.queue(USER,now)
    await store.memoryDocument.run(USER,now,{summarize,verify},()=>true,()=>now)
    const published=store.memoryDocument.read(USER,now)
    expect(published).toMatchObject({updated_at:now.toISOString(),sections:expect.arrayContaining([
      {title:'活动偏好',paragraphs:[paraphrase,wrong]},{title:'训练计划',paragraphs:[scoped.content]},
    ])})
    expect(JSON.stringify(published)).not.toMatch(/fabricated|三次|你工作日训练|memory_id/)
    expect(verify).toHaveBeenCalledTimes(2)
    const eventId='fix-document'
    const text='我的记忆里「你不喜欢梧桐山」这句写错了'
    expect(createInbox(store).acceptEvent({event_id:eventId,schema_version:'1',event_type:'along.user_message',
      occurred_at:now.toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text}},
    {userId:USER,deviceId:'d_memory'}).status).toBe('accepted')
    expect(store.memoryDocument.correct(USER,eventId,'你更喜欢轻徒步',now)).toBe('needs_sentence')
    expect(store.memoryDocument.correct(USER,eventId,'你不喜欢梧桐山',now)).toBe('corrected')
    expect(store.memoryDocument.correct(USER,eventId,'你不喜欢梧桐山',now)).toBe('corrected')
    const revised=store.memoryDocument.read(USER,now)
    expect(revised.updated_at).toBeNull()
    expect(JSON.stringify(revised)).toContain(difficult.content)
    expect(JSON.stringify(revised)).not.toContain(wrong)
    expect(store.memory.effective(USER).find(item=>item.id===difficult.id)?.revision).toBe(difficult.revision)
    store.memory.forget(USER,light.id)
    store.appendGoalRevision({userId:USER,goalId:GOAL,title:'训练计划',status:'archived'})
    expect(JSON.stringify(store.memoryDocument.read(USER,now))).not.toMatch(/轻徒步|训练计划/)
  })

  it('retries a pending summary after reopen and refuses a late result after workspace reset', async () => {
    const fact=seed('我经常散步','平时运动')
    const good=[section('你经常散步。',[ref(fact)])]
    const verify=vi.fn(async ()=>[true])
    const fail=vi.fn(async ()=>{throw Error('synthetic timeout')})
    store.memoryDocument.queue(USER,now)
    await store.memoryDocument.run(USER,now,{summarize:fail,verify},()=>true,()=>now)
    expect(store.memoryDocument.due(USER,now)).toBe(false)
    expect(store.memoryDocument.read(USER,now).updated_at).toBeNull()
    const before=store.memoryDocument.read(USER,now)
    store.close()
    store=new AlongStore(path)
    expect(store.memoryDocument.read(USER,now)).toEqual(before)
    const next=new Date(now.getTime()+61_000)
    let resolve!:(value:unknown)=>void
    const summarize=vi.fn(()=>new Promise(resolveValue=>{resolve=resolveValue}))
    const running=store.memoryDocument.run(USER,next,{summarize,verify},()=>true,()=>next)
    expect(summarize).toHaveBeenCalledOnce()
    store.resetWorkspace(USER,'reset-mid-summary',0)
    resolve(good)
    await running
    const reset=store.memoryDocument.read(USER,next)
    expect(reset.workspace_version).toBe(1)
    expect(reset.updated_at).toBeNull()
    expect(JSON.stringify(reset)).toContain(fact.content)
    expect(JSON.stringify(reset)).not.toContain('你经常散步')
    summarize.mockResolvedValue(good)
    store.memoryDocument.queue(USER,next)
    await store.memoryDocument.run(USER,next,{summarize,verify},()=>true,()=>next)
    const done=store.memoryDocument.read(USER,next)
    expect(done.updated_at).toBe(next.toISOString())
    store.memoryDocument.queue(USER,next)
    await store.memoryDocument.run(USER,next,{summarize,verify},()=>true,()=>next)
    expect(summarize).toHaveBeenCalledTimes(2)
    expect(store.memoryDocument.read(USER,next)).toEqual(done)
  })

  it('backfills processed evidence with a separate cursor, preserves newer preferences and combines indexed recall', async () => {
    const old=message('我喜欢晨跑')
    const extra=message('我也喜欢轻徒步')
    const newer=message('我现在更喜欢晚上跑步')
    response=()=>({backendIds:['sdk-node'],candidates:[candidate(newer.id,newer.text)]})
    await service.runBatch(USER)
    const neverProcessed=message('这条留给增量维护')
    const next=new Date('2026-11-30T12:00:00Z')
    backend.backfill=vi.fn(async ()=>{throw Error('synthetic timeout')})
    const failed=await service.runBackfill(USER,()=>true,()=>next)
    expect(failed).toMatchObject({cursor:0,processed:0,reason:'memory_backfill_unavailable'})
    expect(await service.runBackfill(USER,()=>true,()=>next)).toBeUndefined()
    next.setTime(next.getTime()+61_000)
    backend.backfill=vi.fn(async ({sources}:Parameters<NonNullable<MemoryBackend['backfill']>>[0])=>{
      expect(sources.map(item=>item.id)).toEqual([old.id,extra.id,newer.id])
      return [candidate(old.id,old.text,{backendIds:[],sourceMessageIds:[old.id,newer.id]}),candidate(extra.id,extra.text,{topic:'活动偏好',backendIds:[]})]
    })
    expect(await service.runBackfill(USER,()=>true,()=>next)).toMatchObject({cursor:newer.seq,processed:3,saved:1})
    response=()=>({backendIds:[],candidates:[]})
    expect(await service.runBatch(USER)).toMatchObject({processed:1})
    backend.backfill=vi.fn(async ({sources}:Parameters<NonNullable<MemoryBackend['backfill']>>[0])=>{
      expect(sources.map(item=>item.id)).toEqual([neverProcessed.id])
      return []
    })
    expect(await service.runBackfill(USER,()=>true,()=>next)).toMatchObject({cursor:neverProcessed.seq,pending:false})
    expect(await service.runBackfill(USER,()=>true,()=>next)).toBeUndefined()
    const recalled=await service.search({userId:USER},'运动')
    expect(recalled.degraded).toBe(false)
    expect(recalled.memories.map(item=>item.content)).toEqual([newer.text,extra.text])
  })
})

it('checks a temporary exception against the original local week, invalidates outstanding evidence and restores the standing preference',async()=>{
  vi.useFakeTimers({toFake:['Date']})
  try {
    vi.setSystemTime(new Date('2026-12-04T05:00:00.000Z'))
    const standing=message('以后散步尽量安排在晚饭前')
    response=()=>({backendIds:['sdk-node'],candidates:[candidate(standing.id,standing.text,{topic:'散步时段'})]})
    await service.runBatch(USER)
    const scope={userId:USER,goalId:SECOND,ticketId:'existing_ticket'}
    const old=(await service.search(scope,'散步')).memories[0]!
    const used=service.verifyEvidence(scope,scope.ticketId,[old.evidence_id!])!
    expect(isCurrentMemoryEvidence(store,scope,used)).toBe(true)
    const input=store.appendMessage({userId:USER,eventId:'trip',role:'user',direction:'inbound',timezone:'Asia/Shanghai',text:'这周出差，散步改到午休后'})
    store.linkMessageToGoals(input.id,[GOAL],'direct')
    response=()=>({backendIds:['exception'],candidates:[candidate(input.id,input.text,{topic:'散步时段',category:'temporary',backendIds:['exception']})]})
    await service.runBatch(USER)
    expect(store.memory.memories(USER).find(x=>x.id===old.id)?.status).toBe('active')
    expect(service.verifyEvidence(scope,scope.ticketId,[old.evidence_id!])).toBeUndefined()
    expect(isCurrentMemoryEvidence(store,scope,used)).toBe(false)
    const current=(await service.search(scope,'散步')).memories
    expect(current).toMatchObject([{category:'temporary',expiresAt:'2026-12-06T16:00:00.000Z',content:input.text,evidence_id:expect.stringMatching(/^me_/)}])
    expect(store.memoryDocument.read(USER).sections.flatMap(x=>x.paragraphs)).not.toContain(input.text)
    const temporaryUsed=service.verifyEvidence(scope,scope.ticketId,[current[0]!.evidence_id!])!
    vi.setSystemTime(new Date('2026-12-06T16:00:00.000Z'))
    expect(isCurrentMemoryEvidence(store,scope,temporaryUsed)).toBe(false)
    expect(service.verifyEvidence(scope,scope.ticketId,[current[0]!.evidence_id!])).toBeUndefined()
    expect((await service.search(scope,'散步')).memories).toMatchObject([{id:old.id,content:standing.text}])
  } finally {vi.useRealTimers()}
})

it('applies an explicitly goal-specific override only to its bound goal; an undated exception cannot replace a durable fact',async()=>{
  const base=message('平时请在下午散步')
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(base.id,base.text,{topic:'散步时段'})]})
  await service.runBatch(USER)
  const special=store.appendMessage({userId:USER,eventId:'scoped_trip',role:'user',direction:'inbound',timezone:'Asia/Shanghai',text:'本周这个目标的散步改到午休后。'})
  store.linkMessageToGoals(special.id,[GOAL],'direct')
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(special.id,special.text,{topic:'散步时段',category:'temporary',goalId:GOAL})]})
  await service.runBatch(USER)
  expect(store.memory.effective(USER,GOAL).map(x=>x.content)).toEqual([special.text])
  expect(store.memory.effective(USER,SECOND).map(x=>x.content)).toEqual([base.text])
  const one=message('这次散步晚一点',SECOND)
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(one.id,one.text,{topic:'散步时段',category:'temporary',goalId:SECOND,expiresAt:'2099-01-01T00:00:00Z'})]})
  await service.runBatch(USER)
  expect(store.memory.effective(USER,SECOND).map(x=>x.content)).toEqual([base.text])
})

it('filters offline recall and clarification by topic before pagination, and never gives a historical record actionable evidence',async()=>{
  const hike=message('徒步请选轻松路线'),meal=message('每周喜欢烤面包')
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(hike.id,hike.text,{topic:'徒步路线'}),candidate(meal.id,meal.text,{topic:'烘焙偏好'})]})
  await service.runBatch(USER)
  const old=effective().find(x=>x.topic==='烘焙偏好')!
  const shared=await service.search({userId:USER},'徒步路线')
  expect(shared).toMatchObject({degraded:false,memories:[{content:hike.text}]})
  const conflict=message('烘焙时想换成可颂')
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(conflict.id,conflict.text,{topic:old.topic,conflictsWith:[old.id]})]});await service.runBatch(USER)
  vi.mocked(backend.search).mockRejectedValue(new Error('backend offline'))
  const scope={userId:USER,ticketId:'hiking'}
  const trail=await service.search(scope,'徒步路线',1)
  expect(trail).toMatchObject({degraded:true,needsClarification:false,history:[],memories:[{content:hike.text,evidence_id:expect.any(String)}]})
  const food=await service.search(scope,'烘焙')
  expect(food.memories).toEqual([]);expect(food.needsClarification).toBe(true)
  expect(food.history).toHaveLength(2);expect(food.history.every(x=>!('evidence_id' in x))).toBe(true)
})

it('persists the last ordinary recall across restart, requires a fresh read after withdrawal and releases a finished ticket',async()=>{
  const scope={userId:USER,goalId:GOAL,ticketId:'resumable'}
  message('以后散步尽量安排在午休');await service.runBatch(USER)
  const memory=service.context(scope,[],{query:'散步'}).memories[0]!
  expect(service.needsMemoryRefresh(scope,scope.ticketId)).toBe(false)
  service.forget(scope,memory.id)
  await service.close();store.close();store=new AlongStore(path);service=new MemoryService(store,backend)
  expect(service.needsMemoryRefresh(scope,scope.ticketId)).toBe(true)
  expect(service.needsMemoryRefresh({...scope,goalId:SECOND},scope.ticketId)).toBe(false)
  expect(service.needsMemoryRefresh(scope,'other_ticket')).toBe(false)
  expect(service.context(scope,[],{query:'散步'}).memories).toEqual([])
  expect(service.needsMemoryRefresh(scope,scope.ticketId)).toBe(false)
  const second=message('我长期喜欢轻松徒步')
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(second.id,second.text)]})
  await service.runBatch(USER)
  await service.search(scope,'徒步')
  expect(store.memory.trackedTickets()).toContain(scope.ticketId)
  service.releaseMemoryReads(scope.ticketId)
  expect(store.memory.trackedTickets()).toEqual([])
})
it('keeps earlier decision evidence current across targeted follow-up searches that return different facts',async()=>{
  const scope={userId:USER,goalId:GOAL,ticketId:'narrow_followup'}
  const a=message('散步时避开清晨'),b=message('冰箱温度设为五度')
  response=()=>({backendIds:['sdk-node'],candidates:[candidate(a.id,a.text,{topic:'散步'}),candidate(b.id,b.text,{topic:'冰箱'})]})
  await service.runBatch(USER)
  const initial=service.context(scope,[],{query:'散步'}).memories
  expect(initial.map(row=>row.content)).toEqual([a.text])
  expect((await service.search(scope,'冰箱')).memories.map(row=>row.content)).toEqual([b.text])
  service.forget(scope,initial[0]!.id)
  expect(service.needsMemoryRefresh(scope,scope.ticketId)).toBe(true)
  await service.search(scope,'冰箱')
  expect(service.needsMemoryRefresh(scope,scope.ticketId)).toBe(true)
  service.context(scope,[],{query:'散步'})
  expect(service.needsMemoryRefresh(scope,scope.ticketId)).toBe(false)
})
it('uses the local-week boundary at the scheduled occurrence and verifies the quoted evidence against that same task clock',()=>{
  const boundary='2031-01-05T16:00:00.000Z',inside='2031-01-05T15:59:59.999Z'
  vi.spyOn(Date,'now').mockReturnValue(Date.parse('2031-01-04T04:00:00Z'))
  const scope={userId:USER,goalId:GOAL,ticketId:'week_context'}
  const save=(quote:string,temporary=false)=>{
    const source=message(quote)
    return store.memory.save(USER,candidate(source.id,quote,{topic:'活动时段',category:temporary?'temporary':'preference',
      ...(temporary?{expiresAt:boundary}:{}),backendIds:[]}),source.seq,[],'active')
  }
  const standing=save('平时在午休活动'),exception=save('这周出差，只能晚上活动。',true)
  const task=store.insertTask({userId:USER,goalId:GOAL,content:'安排活动',scheduledAt:inside})
  const read=(time:string)=>service.context(scope,[],{query:'活动',taskId:task.id,scheduledAt:time}).memories
  const old=read(inside)[0]!
  expect(old.id).toBe(exception.id)
  expect(service.verifyEvidence(scope,scope.ticketId,[old.evidence_id!])).toMatchObject([{taskWindow:{taskId:task.id,scheduledAt:inside}}])
  store.appendTaskRevision({userId:USER,taskId:task.id,scheduledAt:boundary})
  expect(service.verifyEvidence(scope,scope.ticketId,[old.evidence_id!])).toBeUndefined()
  const restored=read(boundary)[0]!
  expect(restored.id).toBe(standing.id)
  const used=service.verifyEvidence(scope,scope.ticketId,[restored.evidence_id!])!
  expect(used).toMatchObject([{id:standing.id,taskWindow:{scheduledAt:boundary}}])
  expect(isCurrentMemoryEvidence(store,scope,used,inside)).toBe(false)
  expect(isCurrentMemoryEvidence(store,scope,used,'2031-01-06T04:00:00Z')).toBe(true)
  expect(service.context(scope,[],{query:'活动'}).memories[0]?.id).toBe(exception.id)
  expect(service.context(scope,[],{query:'活动',scheduledAt:boundary}).memories[0]).not.toHaveProperty('evidence_id')
  service.forget(scope,standing.id)
  expect(read(boundary)).toEqual([])
  expect(service.verifyEvidence(scope,scope.ticketId,[restored.evidence_id!])).toBeUndefined()
})
