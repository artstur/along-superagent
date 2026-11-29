import { rmSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { alongKind } from '../src/sources/along.ts'
import { startRuntime } from './fixtures/host.ts'

it('cleans up only tickets captured by the authenticated reset, including after a restart', async () => {
  const sources = { along: { enabled: true, config: {} }, github: { enabled: false, config: {} } }
  const host = await startRuntime(store => store.saveSettings({ ...store.settings(), sources }))
  const { runtime } = host
  let restarted: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    runtime.sources.register(alongKind)
    runtime.store.saveSettings({ ...runtime.store.settings(), sources })
    const along = runtime.along!
    const workspace = along.service.alongStore
    const userA = 'u_aaaaaaaa', deviceA = 'd_aaaaaaaa', userB = 'u_bbbbbbbb', deviceB = 'd_bbbbbbbb'
    const headers = (user: string, device: string) => ({
      'x-along-bridge': '1', 'x-along-bridge-token': along.bridgeToken, 'x-along-user': user, 'x-along-device': device,
    })
    const accountA = headers(userA, deviceA), accountB = headers(userB, deviceB)
    for (const [account, user, device] of [[accountA, userA, deviceA], [accountB, userB, deviceB]] as const) {
      expect((await host.alongApi('POST', 'pairing', { user_id: user, device_id: device }, account)).status).toBe(200)
    }
    const submit = async (account: typeof accountA, event: string, version = 0) => {
      const response = await host.alongApi('POST', 'events', { event_id: event, schema_version: '1',
        event_type: 'along.user_message', workspace_version: version, occurred_at: new Date().toISOString(), timezone: 'Asia/Shanghai',
        payload: { event_type: 'along.user_message', text: '请帮我安排目标' } }, account)
      expect(response.body).toMatchObject({ status: 'accepted' })
      const triggerId = `along:${account['x-along-user']}:${event}`
      await vi.waitFor(() => expect(runtime.store.triggers.get(triggerId)).toBeDefined(), { timeout: 5000 })
      return triggerId
    }
    const accept = (trigger: string, evalId?: string) => runtime.engine.decide(trigger, {
      kind: 'accept', title: trigger, name: 'workspace-reset', reason: 'Explicit test request', scope: 'Workspace test', evalId,
    })
    const [running, completed, other, delayed] = await Promise.all([
      submit(accountA, 'old_running'), submit(accountA, 'old_completed'),
      submit(accountB, 'other_account'), submit(accountA, 'late_decision'),
    ])
    const runningId = accept(running).ticketId!
    const completedId = accept(completed).ticketId!
    const otherId = accept(other).ticketId!
    await runtime.idle()
    const runningAssignment = runtime.store.tickets.get(runningId)?.assignments.at(-1)
    expect(runningAssignment?.state).toBe('running')
    runtime.engine.report(completedId, { state: 'ready', summary: 'Finished' })
    expect(runtime.store.tickets.get(completedId)?.ended?.outcome).toBe('completed')
    const heldEval = runtime.engine.candidate(delayed)
    expect(heldEval).toBeDefined()
    const thread = runtime.store.triggers.get(running)!.threads[0]!
    runtime.engine.bindThread(otherId, thread, false)

    vi.spyOn(runtime.store, 'deleteEndedTickets').mockImplementation(() => { throw new Error('simulated cleanup interruption') })
    const request = { request_id: 'reset-tickets', workspace_version: 0 }
    const first = await host.alongApi('POST', 'workspace/reset', request, accountA)
    expect(first).toMatchObject({ status: 200, body: { workspace: { version: 1 } } })
    await runtime.idle()
    expect(runtime.store.tickets.get(runningId)?.ended).toMatchObject({ outcome: 'stopped', reason: 'workspace_reset' })
    expect(host.agents.get(`worker-${runningId}`)?.cancel).toHaveBeenCalled()
    expect(workspace.pendingWorkspaceTicketCleanup()).toEqual(expect.arrayContaining([
      { ticketId: runningId, userId: userA }, { ticketId: completedId, userId: userA },
    ]))
    expect(accept(delayed, heldEval!.evalId).kind).toBe('ignore')

    const newId = accept(await submit(accountA, 'new_ticket', 1)).ticketId!
    expect(runtime.store.tickets.get(newId)).toBeDefined()
    expect(await host.alongApi('POST', 'workspace/reset', request, accountA)).toEqual(first)
    expect(workspace.pendingWorkspaceTicketCleanup()).toHaveLength(2)
    await runtime.stop()
    vi.restoreAllMocks()
    restarted = await startRuntime(undefined, { dir: host.directory })

    const reopened = restarted.runtime
    reopened.engine.assignmentStarted(runningId, runningAssignment!.id)
    reopened.engine.inputsRead(runningId, [])
    reopened.engine.turnEnded(runningId, runningAssignment!.id)
    expect(reopened.store.tickets.list().map(ticket => ticket.id).sort()).toEqual([newId, otherId].sort())
    expect(reopened.store.threads.get(`${thread.source}:${thread.id}`)?.subscriptions).toEqual([otherId])
    expect(reopened.along!.service.alongStore.pendingWorkspaceTicketCleanup()).toEqual([])
    expect(reopened.store.triggers.get(running)).toBeDefined()
    expect((await restarted.api('GET', `tickets/${completedId}`)).status).toBe(404)
    expect(await restarted.alongApi('POST', 'workspace/reset', request, accountA)).toEqual(first)
  } finally {
    if (restarted) await restarted.stop()
    await host.stop()
    rmSync(host.directory, { recursive: true, force: true })
  }
}, 20_000)
