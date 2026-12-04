/** Runtime acceptance: real governance/store/tools, synthetic SDK I/O only. */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { Store } from '../src/app/store.ts'
import { HyMemoryBackend } from '../src/along/memory/hy-client.ts'
import { alongKind } from '../src/sources/along.ts'
import { WORK_TOOLS } from '../src/app/sessions.ts'
import type { ExtractionInput, MemoryCandidate } from '../src/along/memory/model.ts'

const USER = 'u_cccccccc', DEVICE = 'd_cccccccc'
let host: Host | undefined
const directories: string[] = []
afterEach(async () => {
  await host?.stop(); host = undefined
  vi.restoreAllMocks()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const seed: Parameters<typeof startRuntime>[0] = store => store.saveSettings({ ...store.settings(), eval: { ...store.settings().eval, mode: 'auto' },
  sources: { along: { enabled: true, config: {} }, github: { enabled: false, config: {} } } })
async function configured(dir?: string) {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'along-memory-runtime-')); if (!dir) directories.push(root)
  const h = host = await startRuntime(dir ? undefined : seed, { dir, alongMemory: {
    python: '/bin/false', dataDir: join(root, 'memory'), envFile: join(root, 'memory.env'),
  } })
  if (!dir) h.runtime.sources.register(alongKind)
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), sources: { along: { enabled: true, config: {} }, github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} } } })
  const along = h.runtime.along!
  const headers = { 'x-along-bridge': '1', 'x-along-bridge-token': along.bridgeToken, 'x-along-user': USER, 'x-along-device': DEVICE }
  expect((await h.alongApi('POST', 'pairing', { user_id: USER, device_id: DEVICE }, headers)).status).toBe(200)
  return { h, along, store: along.service.alongStore, headers }
}
async function dispatch(h: Host, headers: Record<string, string>, id: string, text: string, goalId?: string) {
  expect((await h.alongApi('POST', 'events', { event_id: id, schema_version: '1', event_type: 'along.user_message',
    occurred_at: new Date().toISOString(), timezone: 'Asia/Shanghai', ...(goalId ? { goal_id: goalId } : {}),
    payload: { event_type: 'along.user_message', text } }, headers)).body).toMatchObject({ status: 'accepted' })
  const trigger = `along:${USER}:${id}`
  await vi.waitFor(() => expect(h.runtime.along!.service.alongStore.getDelivery(trigger)?.status).toBe('delivered'), { timeout: 10_000 })
  await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: trigger, title: '处理记忆聊天', worktree_name: id.replaceAll('_', '-'), acknowledgement: '收到。' })
  await h.runtime.idle()
  return `worker-${(accepted.ticket as { ticket_id: string }).ticket_id}`
}
function syntheticSdk() {
  vi.spyOn(HyMemoryBackend.prototype, 'extract').mockImplementation(async (input: ExtractionInput) => ({ backendIds: ['sdk-node'],
    candidates: input.sources.map(source => ({ quote: source.text, topic: source.id, category: 'preference', assertion: 'explicit',
      sourceMessageIds: [source.id], backendIds: ['sdk-node'], replaces: [], conflictsWith: [],
      ...(source.goalIds.length ? { goalId: source.goalIds[0] } : {}) })) }))
  return vi.spyOn(HyMemoryBackend.prototype, 'search').mockResolvedValue(['sdk-node'])
}
it('keeps constraints, current corrections and applicable exceptions in a dense registered decision read', async()=>{
  const sdk=syntheticSdk()
  const {h,store,headers}=await configured()
  const goal=store.insertGoal({userId:USER,domain:'custom'})
  store.appendGoalRevision({userId:USER,goalId:goal.id,status:'active',title:'运动训练'})
  const save=(topic:string,quote:string,props:Partial<MemoryCandidate>={})=>{
    const source=store.appendMessage({userId:USER,eventId:'seed_'+quote,role:'user',direction:'inbound',text:quote})
    return store.memory.save(USER,{topic,quote,category:'preference',assertion:'explicit',sourceMessageIds:[source.id],
      backendIds:[],replaces:[],conflictsWith:[],...props},source.seq,props.backendIds??[],'active')
  }
  const avoid=save('运动训练条件','以后训练绝不安排在清早。')
  const outdated=save('运动训练强度','以前做高强度训练。')
  store.memory.setStatus(USER,outdated.id,'superseded')
  const correction=save('运动训练强度','以后训练改为舒缓节奏。')
  const base=save('可用时段','平时静思在午间。')
  const exception=save('活动窗口','这周出差，只能晚上活动。',{category:'temporary',expiresAt:'2099-01-01T00:00:00Z'})
  const finance=save('证券流程','本周只能晚上交易。',{category:'temporary',expiresAt:'2099-01-01T00:00:00Z'})
  const other=store.insertGoal({userId:USER,domain:'custom'})
  const hidden=save('运动训练私事','这个训练目标必须严格保密。',{goalId:other.id})
  for(let i=0;i<14;i++)save('运动训练用品'+i,'我喜欢运动训练用品上的图案'+i+'。')
  const worker=await dispatch(h,headers,'dense_read','给我的运动训练选一个今天最合适的选项：清早轻走、午休冲刺、晚间轻走。',goal.id)
  const read=await h.runTool(worker,'along_conversation_read',{})
  const rows=read.memories as {id:string;evidence_id:string}[]
  expect(rows).toHaveLength(8)
  expect(rows.slice(0,3).map(row=>row.id).sort()).toEqual([avoid.id,correction.id,exception.id].sort())
  expect(rows.every(row=>row.evidence_id?.startsWith('me_'))).toBe(true)
  expect(read.memory_recall).toMatchObject({remaining:9,remaining_constraints:0})
  expect(rows.some(row=>[base.id,outdated.id,hidden.id,finance.id].includes(row.id))).toBe(false)
  expect(sdk).not.toHaveBeenCalled()
  for(let i=0;i<7;i++)save('运动训练例行条件'+i,'运动训练必须满足条件'+i+'。')
  const overflow=await h.runTool(worker,'along_conversation_read',{})
  expect(overflow.memory_recall).toMatchObject({remaining_constraints:2,next_topics:[expect.any(String),expect.any(String)]})
},25_000)
it('uses a semantic match to the standing preference, rechecking its current scoped exception and source after retrieval',async()=>{
  const search=syntheticSdk()
  const {h,store,headers}=await configured()
  const goal=store.insertGoal({userId:USER,domain:'custom'})
  store.appendGoalRevision({userId:USER,goalId:goal.id,status:'active',title:'工作日动一动'})
  const save=(topic:string,quote:string,category:'preference'|'temporary',ids:string[],goalId?:string)=>{
    const source=store.appendMessage({userId:USER,eventId:'seed_'+quote,role:'user',direction:'inbound',text:quote})
    return store.memory.save(USER,{topic,quote,category,assertion:'explicit',sourceMessageIds:[source.id],goalId,
      ...(category==='temporary'?{expiresAt:'2099-01-01T00:00:00Z'}:{}),backendIds:ids,replaces:[],conflictsWith:[]},source.seq,ids,'active')
  }
  const base=save('锻炼时段','以后锻炼尽量留在午休。','preference',['account-base'])
  const current=save('锻炼时段','这周出差，只能晚上活动。','temporary',[],goal.id)
  const other=store.insertGoal({userId:USER,domain:'custom'})
  const hidden=save('绝密','只有另一目标能看到。','preference',['private'],other.id)
  search.mockResolvedValue([hidden.backendIds[0]!,base.backendIds[0]!])
  const worker=await dispatch(h,headers,'sparse_read','给我个主意',goal.id)
  const scope={userId:USER,goalId:goal.id}
  const read=await h.runTool(worker,'along_conversation_read',{})
  expect(read.memories).toEqual([expect.objectContaining({id:current.id,evidence_id:expect.any(String)})])
  expect(search).toHaveBeenCalledTimes(1)
  store.memory.setStatus(USER,current.id,'withdrawn')
  expect((await h.runTool(worker,'along_conversation_read',{})).memories).toEqual([expect.objectContaining({id:base.id})])
  let finish!:(ids:string[])=>void
  search.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const pending=h.runTool(worker,'along_conversation_read',{})
  await vi.waitFor(()=>expect(finish).toBeTypeOf('function'))
  store.memory.forget(USER,base.id);finish(base.backendIds)
  const result=await pending
  expect(result.memories).toEqual([])
  expect(JSON.stringify(result.memories)).not.toContain(hidden.content)
  expect(store.memory.effective(scope.userId,scope.goalId)).toEqual([])
},25_000)
it('assembles memory in Runtime and exposes scoped, strict, lossless tools with SQLite fallback and ordered shutdown', async () => {
  const search = syntheticSdk()
  const { h, along, store, headers } = await configured()
  const source = store.appendMessage({ userId: USER, eventId: 'preference', role: 'user', direction: 'inbound', text: '以后都安排晚饭前运动' })
  await along.memory.runBatch(USER)
  store.assertUser('u_dddddddd', 'd_dddddddd')
  store.appendMessage({ userId: 'u_dddddddd', eventId: 'foreign_preference', role: 'user', direction: 'inbound', text: '别人的长期偏好' })
  await along.memory.runBatch('u_dddddddd')
  const worker = await dispatch(h, headers, 'memory_read', '安排下一步运动')
  expect(JSON.stringify(h.runtime.ticketEnvironment(h.runtime.store.tickets.get(worker.slice(7))!))).not.toContain('memory.env')
  expect(WORK_TOOLS).toEqual(expect.arrayContaining(['along_memory_search', 'along_memory_forget']))
  const recalled = await h.runTool(worker, 'along_memory_search', { query: '什么时候运动' })
  expect(recalled).toMatchObject({ degraded: false, memories: [{ content: source.text }] })
  expect(await h.runTool(worker, 'along_memory_list', {})).toMatchObject({
    items: [{ kind: 'statement', content: source.text, evidence_id: expect.stringMatching(/^me_/) }], next_cursor: null,
  })
  expect(recalled).toStrictEqual(JSON.parse(JSON.stringify(recalled)))
  await expect(h.runTool(worker, 'along_memory_search', { query: '运动', user_id: 'forged' })).rejects.toThrow()
  search.mockRejectedValue(new Error('SDK unavailable'))
  expect(await h.runTool(worker, 'along_memory_search', { query: '运动' })).toMatchObject({ degraded: true, memories: [{ content: source.text }] })
  const close = vi.spyOn(HyMemoryBackend.prototype, 'close').mockImplementation(async () => { expect(store.counts(USER).messages).toBeGreaterThan(0) })
  await h.stop(); host = undefined
  expect(close).toHaveBeenCalledOnce()
  expect(() => store.counts(USER)).toThrow()
}, 25_000)

it.each(['上午', '下午'])('uses the bound feedback for the next training plan (%s) and records its evidence', async time => {
  const { h, store, headers } = await configured()
  const goal = store.insertGoal({ userId: USER, domain: 'custom' })
  store.appendGoalRevision({ userId: USER, goalId: goal.id, title: '规律训练', status: 'active' })
  store.ensureInputVersion(USER, goal.id)
  const task = store.insertTask({ userId: USER, goalId: goal.id, content: '安排下一次训练' })
  store.appendTaskRevision({ userId: USER, taskId: task.id })
  const note = `下次训练更适合放在${time}`
  const feedback = { event_id: 'training_feedback', schema_version: '1', event_type: 'along.message', kind: 'task.feedback',
    task_id: task.id, occurred_at: new Date().toISOString(), timezone: 'Asia/Shanghai',
    payload: { event_type: 'along.message', kind: 'task.feedback', task_id: task.id, note } }
  expect((await h.alongApi('POST', 'events', feedback, headers)).body).toMatchObject({ status: 'accepted' })
  expect((await h.alongApi('POST', 'events', feedback, headers)).body).toMatchObject({ status: 'duplicate' })
  store.markDelivered(`along:${USER}:training_feedback`, new Date().toISOString())
  const worker = await dispatch(h, headers, 'training_plan', '请参考我刚给的反馈，更新下一次训练的内容，先不用设提醒。', goal.id)
  const context = await h.runTool(worker, 'along_conversation_read', {})
  if (!Array.isArray(context.memory_observations)) throw new Error('missing memory observations')
  const evidence = context.memory_observations.find((item: { kind: string }) => item.kind === 'feedback')
  expect(evidence).toMatchObject({ sampleCount: 1, data: { recent: [{ note }] }, sourceIds: ['training_feedback'] })
  // Synthetic planner chooses the label from the actual tool output, holding the instruction and task constant.
  const chosen = evidence.data.recent[0].note.includes('上午') ? '上午' : '下午'
  const submission = { idempotency_key: 'training_plan_update', base_revision: 1, input_version: store.inputVersion(goal.id),
    reason: '参考用户的训练时间反馈', ops: [{ op: 'task.update', task_id: task.id, base_revision: 1,
      fields: { content: `安排${chosen}训练`, reminder_plan: { state: 'off', reason: 'untimed' } } }] }
  expect(await h.runTool(worker, 'along_changes_commit', { ...submission, memory_evidence: ['me_' + '0'.repeat(40)] }))
    .toMatchObject({ status: 'invalid', reason: 'memory_evidence_unavailable' })
  const applied = await h.runTool(worker, 'along_changes_commit', { ...submission, memory_evidence: [evidence.evidence_id] })
  expect(applied).toMatchObject({ status: 'applied' })
  expect(store.getTask(USER, task.id)?.content).toBe(`安排${time}训练`)
  expect(store.changeSetsByGoal(USER, goal.id).items.find(item => item.id === applied.changeset_id)?.result)
    .toMatchObject({ memory_evidence: [{ kind: 'feedback', id: evidence.id, sourceIds: ['training_feedback'] }] })
}, 25_000)

it('forgets a requested memory while retaining unrelated older context, raw history and existing tasks', async () => {
  syntheticSdk()
  const { h, along, store, headers } = await configured()
  const goal = store.insertGoal({ userId: USER, domain: 'custom' })
  store.appendGoalRevision({ userId: USER, goalId: goal.id, title: '规律运动', status: 'active' })
  const task = store.insertTask({ userId: USER, goalId: goal.id, content: '今天散步十分钟' })
  const source = store.appendMessage({ userId: USER, eventId: 'scoped_preference', role: 'user', direction: 'inbound', text: '长期偏好只在晚饭前运动' })
  store.linkMessageToGoals(source.id, [goal.id], 'direct')
  const unrelated = store.appendMessage({ userId: USER, eventId: 'unrelated_history', role: 'assistant', direction: 'outbound', text: '昨天已经完成散步。' })
  store.linkMessageToGoals(unrelated.id, [goal.id], 'direct')
  await along.memory.runBatch(USER)
  const memory = store.memory.effective(USER, goal.id)[0]!
  const otherGoal = store.insertGoal({ userId: USER, domain: 'custom' })
  const other = await dispatch(h, headers, 'memory_other', '另一个目标的安排', otherGoal.id)
  expect(await h.runTool(other, 'along_memory_search', { query: '运动' })).toMatchObject({ memories: [] })
  await expect(h.runTool(other, 'along_memory_forget', { memory_id: memory.id })).rejects.toThrow('not found')
  const worker = await dispatch(h, headers, 'memory_forget', '忘记我的运动时间偏好', goal.id)
  expect(await h.runTool(worker, 'along_conversation_read', {})).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ text: source.text })]) })
  expect(await h.runTool(worker, 'along_memory_forget', { memory_id: memory.id })).toMatchObject({ withdrawnIds: [memory.id] })
  const context = await h.runTool(worker, 'along_conversation_read', {})
  expect(context).toMatchObject({ memories: [], memory_history: [expect.objectContaining({ status: 'withdrawn' })], messages: expect.arrayContaining([expect.objectContaining({ text: unrelated.text })]) })
  expect(JSON.stringify(context.messages)).not.toContain(source.text)
  await expect(h.runTool(worker, 'orchestrator_read', { resource: `trigger/along:${USER}:memory_forget`, offset: 0 })).resolves.toBeDefined()
  expect(store.messagesByGoal(USER, goal.id).items.map(message => message.text)).toContain(source.text)
  expect(store.getTask(USER, task.id)?.status).toBe('open')
  expect(await h.runTool(worker, 'along_memory_search', { query: '运动' })).toMatchObject({ degraded: true, memories: [] })
  expect(await h.runTool(worker, 'along_chat_reply', { text: '已忘记你的运动时间偏好。' })).toMatchObject({ status: 'replied' })
}, 30_000)

it('keeps governance and forgetting usable without SDK configuration and leaves GitHub-only Runtime unchanged', async () => {
  const h = host = await startRuntime(seed)
  const along = h.runtime.along!, store = along.service.alongStore
  store.assertUser(USER, DEVICE)
  expect(await along.memory.search({ userId: USER }, '偏好')).toMatchObject({ degraded: true, memories: [] })
  await h.stop(); host = undefined
  const github = host = await startRuntime()
  expect(github.runtime.along).toBeUndefined()
})


it('reopens memory governance without an SDK while preserving unrelated older conversations', async () => {
  syntheticSdk()
  const directory = mkdtempSync(join(tmpdir(), 'along-memory-reopen-')); directories.push(directory)
  const initial = new Store(join(directory, 'orchestrator.sqlite')); seed!(initial); initial.close()
  const first = await configured(directory)
  const message = first.store.appendMessage({ userId: USER, eventId: 'restart_preference', role: 'user', direction: 'inbound', text: '长期偏好晚饭前运动' })
  await first.along.memory.runBatch(USER)
  first.along.memory.context({userId:USER,ticketId:'orphaned_worker'},[],{query:'运动'})
  expect(first.store.memory.trackedTickets()).toContain('orphaned_worker')
  const unrelated = first.store.appendMessage({ userId: USER, eventId: 'unrelated_old', role: 'assistant', direction: 'outbound', text: '仍有用的旧聊天' })
  first.along.memory.forget({ userId: USER }, first.store.memory.effective(USER)[0]!.id)
  await first.h.stop(); host = undefined
  const h = host = await startRuntime(undefined, { dir: directory })
  const along = h.runtime.along!
  expect(along.service.alongStore.memory.trackedTickets()).not.toContain('orphaned_worker')
  const headers = { 'x-along-bridge': '1', 'x-along-bridge-token': along.bridgeToken, 'x-along-user': USER, 'x-along-device': DEVICE }
  const worker = await dispatch(h, headers, 'memory_after_restart', '安排下一步运动')
  const read = await h.runTool(worker, 'along_conversation_read', {})
  expect(JSON.stringify(read.messages)).not.toContain(message.text)
  expect(await h.runTool(worker, 'along_memory_search', { query: '运动' })).toMatchObject({ degraded: true, memories: [] })
  const current = along.memory.context({ userId: USER }, [message, unrelated])
  expect(current.messages.map(item => item.text)).toEqual([unrelated.text])
  expect(along.service.alongStore.getMessage(USER, message.id)?.text).toBe(message.text)
}, 25_000)


it('makes current and superseded preferences readable with their source order instead of hiding correction history', async () => {
  syntheticSdk()
  const { h, along, store, headers } = await configured()
  const before = store.appendMessage({ userId: USER, eventId: 'old_preference', role: 'user', direction: 'inbound', text: '以后尽量晚饭前运动' })
  await along.memory.runBatch(USER)
  const older = store.memory.effective(USER)[0]!
  const after = store.appendMessage({ userId: USER, eventId: 'new_preference', role: 'user', direction: 'inbound', text: '现在改成早上运动，以后也这样安排' })
  vi.spyOn(HyMemoryBackend.prototype, 'extract').mockResolvedValue({ backendIds: ['sdk-node'], candidates: [{
    quote: after.text, topic: older.topic, category: 'preference', assertion: 'explicit', sourceMessageIds: [after.id],
    backendIds: ['sdk-node'], replaces: [older.id], conflictsWith: [],
  }] })
  await along.memory.runBatch(USER)
  const worker = await dispatch(h, headers, 'memory_updated', '根据现在的偏好安排运动')
  const recalled = await h.runTool(worker, 'along_memory_search', { query: '运动时间' })
  expect(recalled).toMatchObject({ memories: [{ content: after.text, status: 'active' }], history: [{ content: before.text, status: 'superseded', sourceSeq: before.seq }] })
  expect(recalled).toStrictEqual(JSON.parse(JSON.stringify(recalled)))
  const context = along.memory.context({ userId: USER }, [before, after])
  expect(context.messages.map(item => item.text)).toEqual([before.text, after.text])
  expect(context.memories[0]!.sourceSeq).toBeGreaterThan(context.history[0]!.sourceSeq)
}, 25_000)

it('uses a relevant prior statement from normal chat, lookup and a separate execution without exposing the unrelated catalogue',async()=>{
  const sdk=syntheticSdk();sdk.mockRejectedValue(new Error('synthetic offline recall'))
  const {h,along,store,headers}=await configured()
  const goal=store.insertGoal({userId:USER,domain:'custom'})
  store.appendGoalRevision({userId:USER,goalId:goal.id,title:'家庭预算',status:'active'});store.ensureInputVersion(USER,goal.id)
  const statement='以后家庭预算统一按人民币计算',unrelated='我喜欢在周末烤面包'
  for (const [id,text] of [['budget_pref',statement],['bread_pref',unrelated]]) {
    store.appendMessage({userId:USER,eventId:id!,role:'user',direction:'inbound',text:text!})
  }
  await along.memory.runBatch(USER)
  const worker=await dispatch(h,headers,'later_budget','按照家庭预算口径核算下个月的开支。',goal.id)
  const chat=await h.runTool(worker,'along_conversation_read',{})
  const lookup=await h.runTool(worker,'along_memory_search',{query:'家庭预算'})
  const catalogue=await h.runTool(worker,'along_memory_list',{})
  const expected=expect.objectContaining({content:statement,evidence_id:expect.stringMatching(/^me_/)})
  expect(chat.memories).toEqual([expected])
  expect(lookup).toMatchObject({degraded:true,memories:[expected]})
  expect(catalogue.items).toHaveLength(2)
  const read=(chat.memories as {evidence_id:string}[])[0]!.evidence_id
  expect((lookup.memories as {evidence_id:string}[])[0]!.evidence_id).toBe(read)
  const applied=await h.runTool(worker,'along_changes_commit',{idempotency_key:'budget_with_pref',base_revision:1,input_version:store.inputVersion(goal.id),
    memory_evidence:[read],reason:'遵循用户的预算币种',ops:[{op:'task.create',content:'按人民币核算家庭预算',trigger:{kind:'immediate',actor:'agent',capability:'calculation'}}]})
  expect(applied).toMatchObject({status:'applied'})
  expect(store.changeSetsByGoal(USER,goal.id).items.find(x=>x.id===applied.changeset_id)?.result).toMatchObject({
    memory_evidence:[{kind:'statement',sourceIds:[`msg:${USER}:budget_pref`]}]})
  await h.runTool(worker,'along_chat_reply',{text:'已经安排核算。'})
  await h.runTool(worker,'orchestrator_report',{state:'ready',summary:'预算计算已安排'})
  await h.runtime.pump();await h.runtime.idle()
  const execution=h.runtime.store.tickets.list().find(t=>t.mandate.basis.via==='task_due'&&!t.ended)!
  expect(execution).toBeDefined()
  const next='worker-'+execution.id
  await vi.waitFor(()=>expect(h.tools.has(next)).toBe(true))
  const task=await h.runTool(next,'along_task_context',{})
  expect(task.memories).toEqual([expected])
  const later=(task.memories as {evidence_id:string}[])[0]!.evidence_id
  expect(later).not.toBe(read)
  expect(along.memory.verifyEvidence({userId:USER,goalId:goal.id},execution.id,[read])).toBeUndefined()
  expect(along.memory.verifyEvidence({userId:USER,goalId:goal.id},execution.id,[later])).toMatchObject([{kind:'statement'}])
  expect(store.memory.trackedTickets()).toContain(execution.id)
  h.runtime.engine.stopTicket(execution.id,'synthetic terminal receipt')
  expect(store.memory.trackedTickets()).not.toContain(execution.id)
},30_000)

it.each(['update','cancel','reply'] as const)('rechecks recalled memory immediately before a %s and leaves no user-visible effects after withdrawal',async operation=>{
  syntheticSdk()
  const {h,along,store,headers}=await configured()
  const goal=store.insertGoal({userId:USER,domain:'custom'})
  store.appendGoalRevision({userId:USER,goalId:goal.id,title:'运动时间',status:'active'})
  store.ensureInputVersion(USER,goal.id)
  const task=store.insertTask({userId:USER,goalId:goal.id,content:'安排运动'})
  store.appendTaskRevision({userId:USER,taskId:task.id})
  const text='以后运动尽量排在午休'
  store.appendMessage({userId:USER,eventId:'lunch_pref',role:'user',direction:'inbound',text})
  await along.memory.runBatch(USER)
  const worker=await dispatch(h,headers,'schedule_chat','请按我的运动偏好整理原有计划。',goal.id)
  const list=await h.runTool(worker,'along_memory_list',{})
  const statement=(list.items as {id:string;content:string;evidence_id:string}[]).find(entry=>entry.content===text)!
  expect(statement.evidence_id).toMatch(/^me_/)
  await expect(h.runTool(worker,'along_memory_forget',{memory_id:statement.id})).rejects.toThrow('forget request')
  // A user withdraws their account-wide preference from a different, newly opened conversation.
  const second=await dispatch(h,headers,'forget_chat','请忘掉午休运动的偏好。')
  expect((await h.runTool(second,'along_memory_forget',{memory_id:statement.id})).withdrawnIds).toContain(statement.id)
  const args={task_id:task.id,base_revision:1,goal_revision:1,input_version:store.inputVersion(goal.id),
    idempotency_key:'recalled_lunch',reason:'按运动偏好调整',memory_evidence:[statement.evidence_id]}
  const before={task:store.getTask(USER,task.id),counts:store.counts(USER),sync:store.syncPage(USER,0,1000),
    changes:store.changeSetsByGoal(USER,goal.id)}
  const result=operation==='reply'?await h.runTool(worker,'along_chat_reply',
    {text:'午休散步最适合你。',notify:'recommendation_ready',memory_evidence:[statement.evidence_id]}):
    await h.runTool(worker,'along_task_'+operation,operation==='update'?{...args,fields:{content:'午休散步'}}:args)
  expect(result).toMatchObject({status:'invalid',reason:'memory_evidence_unavailable'})
  if(operation==='reply'){
    expect(result).toMatchObject({reply_persisted:false,next_tool:{name:'along_conversation_read',arguments:{}}})
    expect(JSON.stringify(result)).not.toContain(statement.evidence_id)
  }
  const {memory_evidence:_ignored,...withoutReceipt}=args
  const omitted=operation==='reply'?await h.runTool(worker,'along_chat_reply',{text:'午休散步最适合你。'}):
    await h.runTool(worker,'along_task_'+operation,operation==='update'?{...withoutReceipt,fields:{content:'午休散步'}}:withoutReceipt)
  expect(omitted).toMatchObject({status:'invalid',reason:'memory_evidence_unavailable'})
  expect({task:store.getTask(USER,task.id),counts:store.counts(USER),sync:store.syncPage(USER,0,1000),
    changes:store.changeSetsByGoal(USER,goal.id)}).toEqual(before)
  await h.runTool(worker,'along_conversation_read',{})
  expect(await h.runTool(worker,'along_chat_reply',{text:'目前没有已保存的运动时间偏好。'})).toMatchObject({status:'replied'})
},30_000)

it('reuses a durable remembered reply after withdrawal without publishing twice or authorizing a new reply',async()=>{
  syntheticSdk()
  const {h,along,store,headers}=await configured()
  store.appendMessage({userId:USER,eventId:'early_walk',role:'user',direction:'inbound',text:'以后运动尽量排在午休'})
  await along.memory.runBatch(USER)
  const worker=await dispatch(h,headers,'walk_question','我平时喜欢什么时候运动？')
  const statement=((await h.runTool(worker,'along_memory_list',{})).items as {id:string;evidence_id:string}[])[0]!
  const args={text:'你通常偏好午休运动。',memory_evidence:[statement.evidence_id]}
  expect(await h.runTool(worker,'along_chat_reply',args)).toMatchObject({status:'replied',reused:false})
  along.memory.forget({userId:USER},statement.id)
  const before=store.syncPage(USER,0,1000)
  expect(await h.runTool(worker,'along_chat_reply',args)).toMatchObject({status:'replied',reused:true})
  expect(store.syncPage(USER,0,1000)).toEqual(before)
},25_000)

it('shows a withdrawn quotation only for a new trusted, topical history request and never as actionable evidence',async()=>{
  syntheticSdk()
  const {h,along,store,headers}=await configured()
  const original='我在散步时只听爵士乐。',privateDiet='早餐我只喝燕麦奶。'
  for(const [id,text] of [['music',original],['breakfast',privateDiet]])store.appendMessage({userId:USER,eventId:id!,text:text!,role:'user',direction:'inbound'})
  const echoed=store.appendMessage({userId:USER,eventId:'echo_music',text:'收到，我记下的是「'+original+'」',role:'assistant',direction:'outbound'})
  await along.memory.runBatch(USER)
  for(const row of store.memory.effective(USER))along.memory.forget({userId:USER},row.id)
  const ordinary=await dispatch(h,headers,'weekly_walk','给我一个散步计划')
  const lookup=await h.runTool(ordinary,'along_memory_search',{query:'请追溯已撤回的散步偏好'})
  expect(JSON.stringify(lookup)).not.toContain(original)
  expect(JSON.stringify(await h.runTool(ordinary,'along_conversation_read',{}))).not.toContain(original)
  expect(along.memory.context({userId:USER},[echoed]).messages).toEqual([])
  expect(store.getMessage(USER,echoed.id)?.text).toContain(original)
  const requested=await dispatch(h,headers,'trace_walk','请追溯已撤回的散步偏好原话')
  const trace=await h.runTool(requested,'along_memory_search',{query:'散步'})
  expect(trace).toMatchObject({memories:[],history:[{status:'withdrawn',content:original}]})
  expect(JSON.stringify(trace)).not.toContain('evidence_id')
  expect(JSON.stringify(await h.runTool(requested,'along_memory_search',{query:'早餐'}))).not.toContain(privateDiet)
},30_000)

it('keeps one governed decision when the nightly extractor reclassifies immediate statements from the same source',async()=>{
  const {h,store,along,headers}=await configured()
  const goal=store.insertGoal({userId:USER,domain:'custom'})
  store.appendGoalRevision({userId:USER,goalId:goal.id,title:'运动',status:'active'});store.ensureInputVersion(USER,goal.id)
  const standing='以后散步安排在午休。',music='我喜欢散步时听爵士。',updated='以后散步改成晚上。'
  const first=await dispatch(h,headers,'initial_two',standing+music,goal.id)
  const args={topic:'运动时间',category:'preference',scope:'account'}
  const old=await h.runTool(first,'along_memory_remember',{...args,quote:standing})
  const second=await dispatch(h,headers,'replace_time',updated,goal.id)
  const fresh=await h.runTool(second,'along_memory_remember',{...args,quote:updated,replaces:old.memory_id})
  const make=(event:string,quote:string,topic:string)=>({quote,topic,category:'preference' as const,assertion:'explicit' as const,
    goalId:goal.id,sourceMessageIds:[`msg:${USER}:${event}`],backendIds:['sdk-node'],replaces:[],conflictsWith:[]})
  vi.spyOn(HyMemoryBackend.prototype,'extract').mockResolvedValue({backendIds:['sdk-node'],candidates:[
    make('initial_two','散步安排在午休','午饭后步行'),make('replace_time',updated,'晚上步行'),make('initial_two',music,'散步音乐')]})
  expect(await along.memory.runBatch(USER)).toMatchObject({status:'done'})
  expect(store.memory.memories(USER)).toHaveLength(3)
  expect(store.memory.memories(USER).find(m=>m.id===old.memory_id)?.status).toBe('superseded')
  expect(store.memory.effective(USER)).toMatchObject([{id:fresh.memory_id,topic:'运动时间',backendIds:['sdk-node']}])
  expect(store.memory.effective(USER,goal.id).map(m=>m.content).sort()).toEqual([music,updated].sort())
},30_000)

it('records a standing preference in direct chat immediately, applies a civil-week exception in another session, and restores the original afterward',async()=>{
  const {h,store,headers}=await configured()
  const goal=store.insertGoal({userId:USER,domain:'custom'})
  store.appendGoalRevision({userId:USER,goalId:goal.id,title:'散步和运动',status:'active'})
  store.ensureInputVersion(USER,goal.id)
  const standing='以后运动尽量排在午休。',travel='这周出差，只能晚上走。',topic='运动时间偏好'
  const save=async(worker:string,quote:string,category:string)=>h.runTool(worker,'along_memory_remember',{quote,topic,category,scope:'account'})
  const first=await dispatch(h,headers,'save_lunch',standing,goal.id)
  const saved=await save(first,standing,'preference')
  expect(saved).toMatchObject({status:'active',reused:false})
  expect(await save(first,standing,'preference')).toMatchObject({memory_id:saved.memory_id,reused:true})
  // A new session and goal read freshly written SQLite without an SDK maintenance pass.
  const second=await dispatch(h,headers,'travel_week',travel)
  expect(await save(second,travel,'temporary')).toMatchObject({status:'active'})
  const later=await dispatch(h,headers,'later_walk','安排下一次运动。',goal.id)
  const context=await h.runTool(later,'along_conversation_read',{})
  const memories=context.memories as {id:string;content:string;expiresAt:string;evidence_id:string}[]
  expect(memories).toHaveLength(1)
  expect(memories[0]).toMatchObject({content:travel,evidence_id:expect.stringMatching(/^me_/)})
  expect(store.memory.effective(USER,goal.id,Date.parse(memories[0]!.expiresAt)-1).map(m=>m.content)).toEqual([travel])
  expect(store.memory.effective(USER,goal.id,Date.parse(memories[0]!.expiresAt)).map(m=>m.content)).toEqual([standing])
  const before=store.counts(USER)
  expect(await save(later,standing,'preference')).toMatchObject({status:'unavailable'})
  expect(store.counts(USER)).toEqual(before)
},30_000)

it('keeps quoted, hypothetical, withdrawn and goal-only statements out of the account preference fast path',async()=>{
  const {h,store,headers}=await configured()
  const goal=store.insertGoal({userId:USER,domain:'custom'})
  store.appendGoalRevision({userId:USER,goalId:goal.id,title:'运动',status:'active'})
  store.ensureInputVersion(USER,goal.id)
  const text='我朋友说“以后早上跑步”。如果我也喜欢早上跑步就好了。只在这个目标里，我喜欢听音乐散步。'
  const worker=await dispatch(h,headers,'quoted_preferences',text,goal.id)
  for(const quote of ['以后早上跑步','我朋友说“以后早上跑步”。','如果我也喜欢早上跑步就好了。','只在这个目标里，我喜欢听音乐散步。']){
    expect(await h.runTool(worker,'along_memory_remember',{quote,topic:'散步',category:'preference',scope:'account'})).toMatchObject({status:'unavailable'})
  }
  const goalArgs={quote:'只在这个目标里，我喜欢听音乐散步。',topic:'散步',category:'preference',scope:'goal'}
  expect(await h.runTool(worker,'along_memory_remember',goalArgs)).toMatchObject({status:'active'})
  expect(store.memory.effective(USER)).toEqual([])
  const wrong=await dispatch(h,headers,'no_forget','提醒我不要忘记散步。',goal.id)
  const memory=store.memory.effective(USER,goal.id)[0]!
  await expect(h.runTool(wrong,'along_memory_forget',{memory_id:memory.id})).rejects.toThrow('forget request')
  expect(store.memory.effective(USER,goal.id).map(m=>m.id)).toEqual([memory.id])
  const other=await dispatch(h,headers,'forget_music_only','请忘掉英语听力的偏好。',goal.id)
  await expect(h.runTool(other,'along_memory_forget',{memory_id:memory.id})).rejects.toThrow('forget request')
  expect(store.memory.effective(USER,goal.id).map(m=>m.id)).toEqual([memory.id])
},30_000)
