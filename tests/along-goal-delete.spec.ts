import { rmSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
import { expect, it, vi } from 'vitest'
import { alongKind } from '../src/sources/along.ts'
import { startRuntime } from './fixtures/host.ts'

it('retires only the confirmed goal and retries its ticket cleanup after restart', async () => {
  const sources = { along: { enabled: true, config: {} }, github: { enabled: false, config: {} } }
  const host = await startRuntime(store => store.saveSettings({ ...store.settings(), sources }))
  let restarted: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    const { runtime } = host
    runtime.sources.register(alongKind)
    runtime.store.saveSettings({ ...runtime.store.settings(), sources })
    const along = runtime.along!, store = along.service.alongStore
    const owner = 'u_aaaaaaaa', other = 'u_bbbbbbbb'
    const headers = (userId: string) => ({ 'x-along-bridge': '1', 'x-along-bridge-token': along.bridgeToken,
      'x-along-user': userId, 'x-along-device': 'd_aaaaaaaa' })
    const call = (method: string, path: string, body?: unknown, userId = owner) => host.alongApi(method, path, body, headers(userId))
    for (const userId of [owner, other])
      expect((await call('POST', 'pairing', { user_id: userId, device_id: 'd_aaaaaaaa' }, userId)).status).toBe(200)
    const submit = (eventId: string, fields = {}, userId = owner) => call('POST', 'events', {
      event_id: eventId, schema_version: '1', event_type: 'along.user_message', occurred_at: new Date().toISOString(),
      timezone: 'Asia/Shanghai', payload: { event_type: 'along.user_message', text: '请按计划继续' }, ...fields,
    }, userId)
    const createGoal = (userId: string, goalId: string, originEventId?: string) => {
      store.insertGoal({userId, goalId, domain: 'custom', originEventId})
      store.appendGoalRevision({userId, goalId, title: goalId, status: 'active', originEventId})
      const taskId = 't_' + goalId
      store.insertTask({userId, goalId, taskId, content: '按计划行动', scheduledAt: '2099-01-01T01:00:00Z'})
      store.appendTaskRevision({userId, taskId})
      return taskId
    }
    const ticketFor = async (event: string, userId = owner, accept = true) => {
      const trigger = `along:${userId}:${event}`
      await vi.waitFor(() => expect(runtime.store.triggers.get(trigger)).toBeDefined(), {timeout: 5000})
      return accept ? runtime.engine.decide(trigger, {
        kind: 'accept', title: trigger, name: 'goal-delete', reason: 'Test request', scope: 'Goal deletion test',
      }).ticketId! : trigger
    }
    const retire = 'g_retire', keep = 'g_keep', unrelated = 'g_other'
    expect((await submit('goal_root')).status).toBe(200)
    const rootTicket = await ticketFor('goal_root')
    expect(store.getWorkLink(rootTicket)?.goalId).toBeUndefined()
    const task = createGoal(owner, retire, 'goal_root')
    const keptTask = createGoal(owner, keep)
    const foreignTask = createGoal(other, unrelated)
    store.linkMessageToGoals(`msg:${owner}:goal_root`, [retire], 'direct')
    const doneTask = store.insertTask({userId: owner, goalId: retire, content: '已经完成'})
    store.appendTaskRevision({userId: owner, taskId: doneTask.id, status: 'done'})
    const selected = await Promise.all([
      submit('goal_followup', {goal_id: retire}),
      submit('late_decision', {goal_id: retire}),
      submit('other_goal', {goal_id: keep}),
      submit('foreign_goal', {goal_id: unrelated}, other),
    ])
    expect(selected.map(response => response.status)).toEqual([200, 200, 200, 200])
    const running = await ticketFor('goal_followup')
    const delayed = await ticketFor('late_decision', owner, false)
    const kept = await ticketFor('other_goal')
    const foreign = await ticketFor('foreign_goal', other)
    await runtime.idle()
    runtime.engine.report(rootTicket, {state: 'ready', summary: 'Finished'})
    expect(runtime.store.tickets.get(rootTicket)?.ended?.outcome).toBe('completed')
    const delayedEval = runtime.engine.candidate(delayed)!
    expect(delayedEval).toBeDefined()
    const rootMessage = `msg:${owner}:goal_root`
    expect(store.memory.sources(owner).map(message => message.id)).toContain(rootMessage)

    const request = {request_id: 'delete-selected', workspace_version: 0, goal_id: retire}
    expect((await call('POST', 'goals/delete', request, other)).status).toBe(404)
    expect((await call('POST', 'goals/delete', {...request, workspace_version: 1})).status).toBe(409)
    expect(store.getGoal(owner, retire)?.status).toBe('active')
    const interruption = vi.spyOn(runtime.store, 'deleteEndedTickets').mockImplementation(() => { throw Error('interruption') })
    const receipt = await call('POST', 'goals/delete', request)
    expect(receipt).toEqual({status: 200, body: {...request, conversation_id: 'goal_root'}})
    await runtime.idle()
    expect(store.workspace(owner).version).toBe(0)
    expect(store.getTask(owner, task)?.status).toBe('cancelled')
    expect(store.getTask(owner, doneTask.id)?.status).toBe('done')
    expect(store.listTasks(owner, {history: true}).items).toEqual([])
    expect(store.listGoals(owner).items.map(goal => goal.id)).toEqual([keep])
    expect(store.notificationPlan(owner).tasks.map(task => task.id)).toEqual([keptTask])
    expect(store.notificationPlan(other).tasks.map(task => task.id)).toEqual([foreignTask])
    const sync = store.workspaceSync(owner, 0, 50).items
    const removed = sync.filter(item => item.goalId === retire)
    expect(removed.length).toBeGreaterThan(1)
    expect(removed.every(item => item.kind === 'goal_updated' && item.messageId === undefined)).toBe(true)
    expect(removed[0]?.payload).toMatchObject({deleted: true, conversation_id: 'goal_root', snapshot: {tasks: []}})
    expect(JSON.stringify(removed)).not.toContain('请按计划继续')
    expect((await call('GET', `goals/${retire}/messages`)).status).toBe(404)
    expect(store.memory.sources(owner).map(message => message.id)).not.toContain(rootMessage)
    expect(store.isWorkspaceWorkCurrent(owner, 'goal_root')).toBe(false)
    expect((await submit('old_goal', {goal_id: retire})).status).toBe(400)
    expect((await submit('old_root', {causation_id: 'goal_root'})).status).toBe(400)
    expect((await submit('new_message', {goal_id: keep})).status).toBe(200)
    expect(runtime.engine.decide(delayed, {kind: 'accept', title: 'Late', name: 'goal-delete',
      reason: 'Test delayed result', scope: 'Test', evalId: delayedEval.evalId}).kind).toBe('ignore')
    expect(runtime.store.tickets.get(running)?.ended?.outcome).toBe('stopped')
    expect(store.pendingWorkspaceTicketCleanup().map(row => row.ticketId).sort()).toEqual([rootTicket, running].sort())
    expect(await call('POST', 'goals/delete', request)).toEqual(receipt)
    expect((await call('POST', 'goals/delete', {...request, goal_id: keep})).status).toBe(409)
    await runtime.stop()
    interruption.mockRestore()

    restarted = await startRuntime(undefined, {dir: host.directory})
    expect(restarted.runtime.store.tickets.list().map(ticket => ticket.id).sort()).toEqual([kept, foreign].sort())
    expect(restarted.runtime.along!.service.alongStore.pendingWorkspaceTicketCleanup()).toEqual([])
    expect((await restarted.api('GET', `tickets/${rootTicket}`)).status).toBe(404)
    expect(await restarted.alongApi('POST', 'goals/delete', request, headers(owner))).toEqual(receipt)
  } finally {
    vi.restoreAllMocks()
    if (restarted) await restarted.stop()
    await host.stop()
    rmSync(host.directory, { recursive: true, force: true })
  }
}, 20_000)

// 否定/假设守卫必须允许时间词前缀：与 goal-progress.ts 里 comparableText 的口径一致。
it('does not record a negated statement that starts with a time word as progress', () => {
  const { containsReportedProgress } = require('../src/along/goal-progress.ts') as typeof import('../src/along/goal-progress.ts')
  const negated: [string, string][] = [['今天没完成跑步。', '今天没完成跑步'], ['我今天还没做拉伸。', '我今天还没做拉伸'],
    ['昨天没有跑步。', '昨天没有跑步'], ['今天没跑完，但还是走了3公里', '今天没跑完，但还是走了3公里'],
    ["today I didn't run.", "today I didn't run"], ['我没完成跑步。', '我没完成跑步'], ["I didn't run today.", "I didn't run today"]]
  for (const [message, text] of negated) expect(containsReportedProgress(message, text), text).toBe(false)
  const reported: [string, string][] = [['今天跑了3公里。', '今天跑了3公里'], ['今天完成了跑步。', '今天完成了跑步'],
    ['本周已经运动 120 分钟。', '本周已经运动 120 分钟'], ['I ran 5 km today.', 'I ran 5 km today']]
  for (const [message, text] of reported) expect(containsReportedProgress(message, text), text).toBe(true)
})
