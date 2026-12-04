/** Real Runtime/Engine/tools: a due dispatch that fails once and then retries into a result must clear its failure receipt. */
import { afterEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { alongKind } from '../src/sources/along.ts'

const user='u_15e0a1b2',device='d_15e0a1b2'
let host:Host|undefined
afterEach(async()=>{vi.useRealTimers();await host?.stop();host=undefined})

it('clears the failure receipt and sends the clearing update when the same due dispatch retries into a result',async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2027-01-04T02:00:00Z'))
  const h=host=await startRuntime(s=>s.saveSettings({...s.settings(),sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},
    policy:{...s.settings().policy,sources:{along:{allowed:[{id:user}],admission:{}}}}}))
  h.runtime.sources.register(alongKind)
  const settings=h.runtime.store.settings()
  h.runtime.store.saveSettings({...settings,sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}},feishu:{enabled:false,config:{}}}})
  const along=h.runtime.along!,store=along.service.alongStore
  const paired=await h.alongApi('POST','pairing',{user_id:user,device_id:device},{'x-along-bridge':'1','x-along-bridge-token':along.bridgeToken!,'x-along-user':user,'x-along-device':device})
  expect(paired.status).toBe(200)
  const goal=store.insertGoal({userId:user,domain:'custom'})
  store.appendGoalRevision({userId:user,goalId:goal.id,title:'户外运动',status:'active'});store.ensureInputVersion(user,goal.id)
  const task=store.insertTask({userId:user,goalId:goal.id,content:'户外快走40分钟',scheduledAt:'2027-01-04T02:00:00.000Z'})
  store.triggers.put(task,{kind:'time',actor:'agent',capability:'reminder'},store.inputVersion(goal.id))
  const lastFailure=()=>store.goalDetail(user,goal.id).tasks.find(t=>t.id===task.id)?.lastFailure
  const rows=()=>store.syncPage(user,0,200).items.filter(item=>item.kind==='task_updated'&&item.taskId===task.id)

  await h.runtime.pump();await h.runtime.idle()
  const due=h.runtime.store.tickets.list().find(t=>t.mandate.basis.via==='task_due'&&!t.ended)
  expect(due,'no due ticket: '+JSON.stringify(h.runtime.store.tickets.list().map(t=>({via:t.mandate.basis.via,ended:t.ended})))).toBeDefined()
  const worker='worker-'+due!.id
  await vi.waitFor(()=>expect(h.tools.has(worker)).toBe(true))
  await h.runTool(worker,'along_task_context',{})
  await h.runTool(worker,'orchestrator_report',{state:'failed',summary:'合成：首次尝试没有留下持久结果'})

  // The pump observes the failed assignment and retries the same dispatch after its backoff.
  vi.setSystemTime(new Date('2027-01-04T02:02:00Z'))
  await h.runtime.pump();await h.runtime.idle()
  expect(lastFailure()?.reason).toBe('本次执行失败，未产出结果')
  expect(h.runtime.store.tickets.get(due!.id)!.assignments.length).toBeGreaterThan(1)

  await vi.waitFor(()=>expect(h.tools.has(worker)).toBe(true))
  await h.runTool(worker,'along_health_read',{})
  expect(await h.runTool(worker,'along_task_finish',{outcome:'keep',types:[],reason:'已复查到期提醒，保留原安排',text:'今天的户外快走提醒按原计划保留。'})).toMatchObject({status:'recorded'})

  expect(lastFailure()).toBeUndefined()
  const clearing=rows().at(-1)!
  expect(clearing.payload).not.toHaveProperty('execution_failure')
  expect(rows().some(item=>typeof (item.payload as {execution_failure?:unknown}).execution_failure==='object')).toBe(true)
},30_000)
