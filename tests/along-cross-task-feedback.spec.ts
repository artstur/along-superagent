import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createInbox } from '../src/along/inbox.ts'
import { MemoryService } from '../src/along/memory/service.ts'
import type { MemoryBackend } from '../src/along/memory/model.ts'
import { AlongStore } from '../src/along/store.ts'
import { alongKind } from '../src/sources/along.ts'
import { startRuntime } from './fixtures/host.ts'

const userId = 'u_cccccccc'
const deviceId = 'd_cccccccc'
const otherUser = 'u_dddddddd'
const emptyBackend: MemoryBackend = {
  extract: async () => ({ candidates: [], backendIds: [] }),
  search: async () => [],
  clearUser: async () => {},
  close: async () => {},
}
const activity = '体能训练 公园'
const zone = 'Asia/Shanghai'

function task(store: AlongStore, scope: { userId: string; goalId: string }, content: string, scheduledAt?: string) {
  const taskId = store.insertTask({ ...scope, content, scheduledAt }).id
  store.appendTaskRevision({ taskId, userId: scope.userId })
  return taskId
}

function feedbackEvent(eventId: string, taskId: string, note?: string, timezone = zone) {
  const kind = note === undefined ? 'task.completed' : 'task.feedback'
  return { event_id: eventId, schema_version: '1', event_type: 'along.message', kind, task_id: taskId,
    occurred_at: new Date().toISOString(), timezone,
    payload: { event_type: 'along.message', kind, task_id: taskId, ...(note === undefined ? {} : { note }) } }
}

async function fixture(run: (f: {
  store: AlongStore; service: MemoryService; path: string;
  scope: { userId: string; goalId: string };
  create: (content?: string, scheduledAt?: string) => string;
  send: (id: string, taskId: string, note?: string, timezone?: string) => void;
}) => Promise<void> | void) {
  const directory = mkdtempSync(join(tmpdir(), 'along-feedback-')), path = join(directory, 'along.sqlite')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-20T12:00:00Z'))
  const store = new AlongStore(path), service = new MemoryService(store, emptyBackend)
  try {
    store.assertUser(userId, deviceId)
    const scope = { userId, goalId: store.insertGoal({ userId, domain: 'custom' }).id }
    const inbox = createInbox(store)
    const create = (content = activity, scheduledAt?: string) => {
      const taskId = task(store, scope, content, scheduledAt)
      vi.setSystemTime(Date.now() + 1000)
      return taskId
    }
    const send = (id: string, taskId: string, note?: string, timezone?: string) => {
      vi.setSystemTime(Date.now() + 1000)
      expect(inbox.acceptEvent(feedbackEvent(id, taskId, note, timezone), { userId, deviceId })).toMatchObject({ status: 'accepted' })
    }
    await run({ store, service, path, scope, create, send })
  } finally {
    await service.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
    vi.useRealTimers()
  }
}

function group(service: MemoryService, scope: { userId: string; goalId?: string }, ticketId?: string) {
  const match = service.list(scope, undefined, 20, ticketId).items.find(item => item.kind === 'feedback' && item.data.scope === 'activity')
  return match?.kind === 'feedback' ? match : undefined
}

it('groups accepted feedback across dated task versions without merging other conditions or goals', async () => {
  await fixture(({ store, service, scope, create, send }) => {
    const first = create('2026-11-21｜体能训练\n公园', '2026-11-21T08:00:00Z')
    const second = create('2026-11-22 | 体能训练 公园', '2026-11-22T08:00:00Z')
    send('first_feedback', first, '我更喜欢上午')
    send('second_feedback', second, '我更喜欢早上')
    const indoors = create('体能训练 室内'); send('indoors_feedback', indoors, '我更喜欢晚上')
    store.appendTaskRevision({ userId, taskId: first, content: '后来改为别的活动' })
    const otherGoal = { userId, goalId: store.insertGoal({ userId, domain: 'custom' }).id }
    send('other_goal_feedback', task(store, otherGoal, activity), '我更喜欢晚上')
    const foreign = { userId: otherUser, goalId: store.insertGoal({ userId: otherUser, domain: 'custom' }).id }
    const foreignReceipt = createInbox(store).acceptEvent(feedbackEvent('other_user_feedback', task(store, foreign, activity), '我更喜欢晚上'),
      { userId: otherUser, deviceId: 'd_dddddddd' })
    expect(foreignReceipt.status).toBe('accepted')

    const projection = group(service, scope, 'planner')
    expect(projection).toMatchObject({ sampleCount: 2, sourceIds: ['second_feedback', 'first_feedback'],
      data: { activity, taskIds: [second, first], reusablePreference: {
        basis: 'explicit_user_feedback', period: 'morning', timezone: zone, sourceIds: ['second_feedback', 'first_feedback'],
      }, recent: [{ scheduledAt: '2026-11-22T08:00:00Z' }, { scheduledAt: '2026-11-21T08:00:00Z' }] } })
    expect(service.verifyEvidence(scope, 'planner', [projection!.evidence_id!])).toMatchObject([{ id: projection!.id }])
    expect(group(service, { userId })).toBeUndefined()
    expect(group(service, otherGoal)).toBeUndefined()
    expect(group(service, foreign)).toBeUndefined()
  })
})

it('counts same-slot replacements once and requires independent notes for a reusable preference', async () => {
  await fixture(({ service, scope, create, send }) => {
    const at = '2026-11-23T08:00:00Z'
    send('original_feedback', create(activity, at), '我更喜欢上午')
    send('replacement_feedback', create(activity, at), '我更喜欢早上')
    expect(group(service, scope)).toMatchObject({ sampleCount: 1, sourceIds: ['replacement_feedback'] })
    expect(group(service, scope)?.data).not.toHaveProperty('reusablePreference')

    send('next_feedback', create(activity, '2026-11-23T10:00:00Z'), '我更喜欢上午')
    expect(group(service, scope)).toMatchObject({ sampleCount: 2, data: { reusablePreference: { period: 'morning' } } })
    send('different_feedback', create(activity, '2026-11-24T10:00:00Z'), '以后请安排在下午')
    expect(group(service, scope)?.data).not.toHaveProperty('reusablePreference')
  })
})

it('separates explicit standing notes from completion, temporary reasons and mixed timezone evidence', async () => {
  await fixture(({ service, scope, create, send }) => {
    send('done_one', create())
    send('done_two', create())
    expect(group(service, scope)).toMatchObject({ sampleCount: 2, data: { counts: { 'task.completed': 2 } } })
    expect(group(service, scope)?.data).not.toHaveProperty('reusablePreference')
    send('standing_note', create(), '以后把训练安排在下午')
    expect(group(service, scope)).toMatchObject({ data: {
      reusablePreference: { period: 'afternoon', sourceIds: ['standing_note'] },
    } })
    send('travel_note', create(), '我更喜欢下午', 'America/Los_Angeles')
    expect(group(service, scope)?.data).not.toHaveProperty('reusablePreference')
  })
  await fixture(({ service, scope, create, send }) => {
    send('one_day_note', create(), '今早有会，下午再训练')
    send('another_day_note', create(), '这次更喜欢下午')
    expect(group(service, scope)).toMatchObject({ sampleCount: 2 })
    expect(group(service, scope)?.data).not.toHaveProperty('reusablePreference')
    send('different_revision_one', create('游泳'), '我更喜欢室内泳池')
    send('different_revision_two', create('游泳'), '我更喜欢室内泳池')
    const observations = service.list(scope).items.filter(item => item.kind === 'feedback')
    expect(observations).toEqual(expect.arrayContaining([expect.objectContaining({ data: expect.objectContaining({
      activity: '游泳', reusablePreference: expect.objectContaining({ statement: '我更喜欢室内泳池' }),
    }) })]))
  })
})

it('keeps two unanswered reminders unconfirmed and treats explicit dismissals as observations only',async()=>{
  await fixture(async({store,service,scope,create})=>{
    store.appendGoalRevision({...scope,title:'散步',status:'active'})
    const tasks=[create(),create()]
    for(const [index,taskId] of tasks.entries()){
      const at=new Date(Date.now()+(index+1)*86_400_000).toISOString()
      store.occurrences.planOnce(userId,taskId,{title:'散步',detail:'按时散步',prepare_at:at,action_at:at,scheduled_at:at,remind_at:at,
        confirm_until:new Date(Date.parse(at)+3600_000).toISOString()},zone)
    }
    vi.setSystemTime(Date.now()+3*86_400_000)
    expect(store.occurrences.expire(userId,new Date().toISOString())).toHaveLength(2)
    for(const row of store.listTasks(userId,{goalId:scope.goalId,history:true}).items)expect(row.occurrence?.result).toBe('unconfirmed')
    expect(service.list(scope).items).toEqual([])
    const inbox=createInbox(store)
    for(const [index,taskId] of [create(),create()].entries()) {
      const at=new Date(Date.now()-(index+1)*3600_000).toISOString()
      store.triggers.put(store.assertTaskOwner(userId,taskId),{kind:'immediate',actor:'user',capability:'reminder'},1)
      store.occurrences.planOnce(userId,taskId,{title:'散步',detail:'按时散步',prepare_at:at,scheduled_at:at,action_at:at},zone)
      const occurrence=store.getTask(userId,taskId)!.occurrence!
      const event=feedbackEvent('dismissed_'+index,taskId)
      expect(inbox.acceptEvent({...event,goal_id:scope.goalId,kind:'task.ignored',payload:{...event.payload,kind:'task.ignored',
        occurrence_id:occurrence.id,expected_revision:occurrence.revision}},{userId,deviceId})).toMatchObject({status:'accepted'})
    }
    const observed=group(service,scope)
    expect(observed).toMatchObject({sampleCount:2,data:{counts:{'task.ignored':2}}})
    expect(observed?.data).not.toHaveProperty('reusablePreference')
    expect(await service.runBatch(userId)).toMatchObject({status:'idle'})
    expect(store.memory.effective(userId)).toEqual([])
  })
})

it('excludes task-level withdrawals and keeps an activity withdrawal across new task IDs and reopening', async () => {
  await fixture(async ({ service, path, scope, create, send }) => {
    const first = create()
    send('withdraw_source', first, '我更喜欢上午')
    send('still_active', create(), '我更喜欢上午')
    const original = group(service, scope, 'reader')!
    const perTask = service.list(scope).items.find(item => item.kind === 'feedback' && item.data.taskId === first)!
    service.forget(scope, perTask.id)
    expect(group(service, scope)).toBeUndefined()
    expect(service.verifyEvidence(scope, 'reader', [original.evidence_id!])).toBeUndefined()
    send('fresh_member', create(), '我更喜欢上午')
    const rebuilt = group(service, scope)!
    expect(rebuilt).toMatchObject({ id: original.id, sourceIds: ['fresh_member', 'still_active'] })
    service.forget(scope, rebuilt.id)
    send('replacement', create(), '我更喜欢上午')
    const reopenedStore = new AlongStore(path), reopened = new MemoryService(reopenedStore, emptyBackend)
    try {
      expect(group(reopened, scope)).toBeUndefined()
      expect(reopened.list(scope).items).toHaveLength(3)
    } finally { await reopened.close(); reopenedStore.close() }
  })
})

it('links feedback from the authenticated payload and drops ambiguous task bindings before projection and extraction', async () => {
  await fixture(({ store, service, scope, create, send }) => {
    const first = create(), second = create(), mismatched = create('另一个任务')
    send('valid_feedback', first, '我更喜欢上午')
    const payload = feedbackEvent('payload_only', second, '我更喜欢上午')
    const { task_id: _taskId, ...legacyEvent } = payload
    const inbox = createInbox(store)
    expect(inbox.acceptEvent(legacyEvent, { userId, deviceId })).toMatchObject({ status: 'accepted' })
    expect(inbox.acceptEvent({ ...feedbackEvent('ambiguous_binding', second, '我更喜欢晚上'), task_id: mismatched },
      { userId, deviceId })).toMatchObject({ status: 'accepted' })
    expect(group(service, scope)).toMatchObject({ sampleCount: 2, sourceIds: ['payload_only', 'valid_feedback'],
      data: { reusablePreference: { period: 'morning' } } })
    expect(store.memory.sources(userId).map(source => source.id))
      .toEqual([`msg:${userId}:valid_feedback`, `msg:${userId}:payload_only`])
    store.resetWorkspace(userId, 'reset_feedback', 0)
    expect(group(service, scope)).toBeUndefined()
  })
})

it('supplies cross-task feedback to the actual Worker and journals its cited change', async () => {
  const host = await startRuntime(store => store.saveSettings({ ...store.settings(), eval: { ...store.settings().eval, mode: 'auto' },
    sources: { along: { enabled: true, config: {} }, github: { enabled: false, config: {} } } }))
  try {
    host.runtime.sources.register(alongKind)
    host.runtime.store.saveSettings({ ...host.runtime.store.settings(), sources: {
      along: { enabled: true, config: {} }, github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} },
    } })
    const along = host.runtime.along!, store = along.service.alongStore
    const headers = { 'x-along-bridge': '1', 'x-along-bridge-token': along.bridgeToken, 'x-along-user': userId, 'x-along-device': deviceId }
    expect((await host.alongApi('POST', 'pairing', { user_id: userId, device_id: deviceId }, headers)).status).toBe(200)
    const scope = { userId, goalId: store.insertGoal({ userId, domain: 'custom' }).id }
    store.appendGoalRevision({ ...scope, title: '规律训练', status: 'active' })
    store.ensureInputVersion(userId, scope.goalId)
    const first = task(store, scope, activity), second = task(store, scope, activity)
    const next = task(store, scope, activity)
    const afterCreate = Date.now()
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(afterCreate))
    for (const [id, taskId] of [['old_note', first], ['repeat_note', second]] as const) {
      expect((await host.alongApi('POST', 'events', feedbackEvent(id, taskId, '我更喜欢下午'), headers)).body)
        .toMatchObject({ status: 'accepted' })
      store.markDelivered(`along:${userId}:${id}`, new Date().toISOString())
    }
    const id = 'arrange_training', trigger = `along:${userId}:${id}`
    expect((await host.alongApi('POST', 'events', { event_id: id, schema_version: '1', event_type: 'along.user_message',
      occurred_at: new Date().toISOString(), timezone: zone, goal_id: scope.goalId,
      payload: { event_type: 'along.user_message', text: '按照以往反馈更新下一次训练内容，先不用设提醒。' },
    }, headers)).body).toMatchObject({ status: 'accepted' })
    await vi.waitFor(() => expect(store.getDelivery(trigger)?.status).toBe('delivered'), { timeout: 10_000 })
    await host.runtime.idle()
    const accepted = await host.route({ kind: 'accept', trigger_id: trigger, title: '训练安排', worktree_name: 'arrange-training', acknowledgement: '收到。' })
    await host.runtime.idle()
    const worker = `worker-${(accepted.ticket as { ticket_id: string }).ticket_id}`
    const context = await host.runTool(worker, 'along_conversation_read', {})
    if (!Array.isArray(context.memory_observations)) throw new Error('missing memory observations')
    const evidence = context.memory_observations.find(item => item.data.scope === 'activity')
    expect(evidence).toMatchObject({ data: { reusablePreference: { period: 'afternoon' }, taskIds: [second, first] } })
    const applied = await host.runTool(worker, 'along_changes_commit', {
      idempotency_key: 'training_update', base_revision: 1, input_version: store.inputVersion(scope.goalId),
      reason: '参考两次训练反馈', memory_evidence: [evidence.evidence_id], ops: [
        { op: 'task.update', task_id: next, base_revision: 1, fields: { content: '下午体能训练 公园',
          reminder_plan: { state: 'off', reason: 'untimed' } } },
      ],
    })
    expect(applied).toMatchObject({ status: 'applied' })
    expect(store.getTask(userId, next)?.content).toBe('下午体能训练 公园')
    expect(store.changeSetsByGoal(userId, scope.goalId).items.find(item => item.id === applied.changeset_id)?.result)
      .toMatchObject({ memory_evidence: [{ id: evidence.id, sourceIds: ['repeat_note', 'old_note'] }] })
  } finally { await host.stop() }
}, 25_000)

it('admits an authenticated activity note into a restricted Worker, records the original period decision and stays quiet on retries', async()=>{
  const sources={along:{enabled:true,config:{}},github:{enabled:false,config:{}}}
  const h=await startRuntime(s=>s.saveSettings({...s.settings(),sources,eval:{...s.settings().eval,mode:'auto'}}))
  try {
    h.runtime.sources.register(alongKind)
    const settings=h.runtime.store.settings()
    h.runtime.store.saveSettings({...settings,sources,eval:{...settings.eval,mode:'auto'},
      policy:{...settings.policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}})
    const along=h.runtime.along!,db=along.service.alongStore
    db.assertUser(userId,deviceId)
    const goalId=db.insertGoal({userId,domain:'custom'}).id
    db.appendGoalRevision({userId,goalId,title:'当日活动',status:'active'});db.ensureInputVersion(userId,goalId)
    const taskId=task(db,{userId,goalId},'近期散步')
    db.triggers.put(db.assertTaskOwner(userId,taskId),{actor:'user',kind:'waiting',capability:'reminder',resume:'user_input',reason:'等待本人完成'},db.inputVersion(goalId))
    const at=(offset:number)=>new Date(Date.now()+offset).toISOString()
    db.occurrences.planOnce(userId,taskId,{title:'邻里公园散步',detail:'按体力活动',prepare_at:at(-30000),action_at:at(3600000),
      scheduled_at:at(3600000),action_until:at(7200000)},zone)
    const occurrence=db.getTask(userId,taskId)!.occurrence!
    const cursor=db.syncPage(userId,0,100).items.at(-1)?.seq??0
    const first=feedbackEvent('current_weather',taskId,'这次因下雨去不了公园')
    const submit=(id:string)=>along.service.acceptEvent({...first,event_id:id},{userId,deviceId})
    expect(submit('current_weather')).toMatchObject({status:'accepted'})
    await h.runtime.pump();await h.runtime.idle()
    const origin='along:'+userId+':current_weather'
    const ticket=()=>h.runtime.store.tickets.open().find(t=>t.origin.triggerId===origin)
    await vi.waitFor(()=>expect(ticket()?.mandate.basis.via).toBe('feedback_review'),{timeout:10000})
    const worker='worker-'+ticket()!.id
    await vi.waitFor(()=>expect(h.tools.has(worker)).toBe(true),{timeout:5000})
    expect([...h.tools.get(worker)!.keys()].sort()).toEqual(['along_conversation_read','along_feedback_alternative','along_goal_read','along_memory_search','along_task_list','orchestrator_report'].sort())
    const advice={task_id:taskId,occurrence_id:occurrence.id,revision:occurrence.revision,title:'在室内散步',detail:'在原定时段改走室内通道'}
    const stale=await h.runTool(worker,'along_feedback_alternative',{...advice,input_version:db.inputVersion(goalId)+1})
    expect(stale).toMatchObject({status:'stale',reason:'input_version_changed',suggestion_pending:false})
    expect(db.goalDetail(userId,goalId).suggestions).toEqual([])
    const snapshot=await h.runTool(worker,'along_task_list',{})
    expect(snapshot).toMatchObject({input_version:db.inputVersion(goalId),tasks:[{occurrence:{id:occurrence.id,revision:occurrence.revision}}]})
    const out=await h.runTool(worker,'along_feedback_alternative',{...advice,input_version:snapshot.input_version})
    expect(out).toMatchObject({status:'suggested',suggestion_pending:true})
    expect(await h.runTool(worker,'orchestrator_report',{state:'ready',summary:'本期备选已保存'})).toMatchObject({notification:'internal_only'})
    expect(submit('current_weather')).toMatchObject({status:'duplicate'})
    expect(submit('second_note')).toMatchObject({status:'accepted'})
    expect(db.getDelivery('along:'+userId+':second_note')).toBeUndefined()
    await h.runtime.pump();await h.runtime.idle()
    const changes=db.syncPage(userId,cursor,100).items
    expect(changes.filter(row=>row.kind==='message'||typeof row.payload==='object'&&row.payload&&'notification' in row.payload)).toEqual([])
    expect(db.goalDetail(userId,goalId).suggestions).toHaveLength(1)
    expect(db.getTask(userId,taskId)?.occurrence).toEqual(occurrence)
  } finally {await h.stop()}
},25000)
