/** Real registered loopback handlers + Engine + SQLite; model choices alone are fixture-controlled. */
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach,expect,it,vi} from 'vitest'
import {startRuntime,type Host} from './fixtures/host.ts'
import {triggerForDelivery} from '../src/along/delivery.ts'
import {Store} from '../src/app/store.ts'
import {AlongStore} from '../src/along/store.ts'
import type {RequestState} from '../src/along/continuity.ts'

const userId='u_1234abcd',deviceId='d_1234abcd'
let host:Host|undefined
const dirs:string[]=[]
afterEach(async()=>{await host?.stop();host=undefined;vi.useRealTimers();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
async function setup() {
  const dir=mkdtempSync(join(tmpdir(),'along-continuity-runtime-'));dirs.push(dir)
  const db=new Store(join(dir,'orchestrator.sqlite'))
  db.saveSettings({...db.settings(),eval:{...db.settings().eval,mode:'auto'},sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},policy:{...db.settings().policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}});db.close()
  const h=host=await startRuntime(undefined,{dir})
  const store=h.runtime.along!.service.alongStore;store.assertUser(userId,deviceId)
  const goal=store.insertGoal({userId,domain:'custom'});store.appendGoalRevision({userId,goalId:goal.id,title:'学习语言',status:'active'});store.ensureInputVersion(userId,goal.id)
  const headers={'x-along-bridge':'1','x-along-bridge-token':readFileSync(join(dir,'along-data','bridge-token'),'utf8').trim(),'x-along-user':userId,'x-along-device':deviceId}
  const call=(path:string,body:unknown,extra={})=>h.alongApi('POST',path,body,{...headers,...extra})
  const say=(event_id:string,causation_id?:string)=>{
    const receipt=h.runtime.along!.service.acceptEvent({event_id,schema_version:'1',event_type:'along.user_message',goal_id:goal.id,
      occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',...(causation_id?{causation_id}:{}),payload:{event_type:'along.user_message',text:'帮我安排学习计划'}},{userId,deviceId})
    expect(receipt.status).toBe('accepted')
    return triggerForDelivery(store,store.getDelivery('along:'+userId+':'+event_id)!)
  }
  const status=async(event='request')=>{
    const response=await call('requests/status',{event_ids:[event],workspace_version:0});expect(response.status).toBe(200)
    return (response.body.items as RequestState[])[0]!
  }
  return {h,store,goal,headers,call,say,status,dir}
}

it('does not invent timeout failure; projects accepted, running, real failure, same-ticket recovery and direct answer',async()=>{
  const f=await setup(),trigger=f.say('request')
  expect(await f.status()).toMatchObject({state:'queued',can_resume:false})
  const {ticket,sessionId}=await f.h.acceptedTicket(trigger)
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  expect(await f.status()).toMatchObject({state:'running',can_resume:false})
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+3_600_000)
  expect(await f.status()).toMatchObject({state:'running',can_resume:false})
  vi.useRealTimers()
  await f.h.runTool(sessionId,'orchestrator_report',{state:'failed',summary:'temporary tool failure'})
  const failed=await f.status();expect(failed).toMatchObject({state:'recoverable',can_resume:true})
  const count=f.store.conversationContextPage(userId,f.goal.id,undefined,100).items.length
  const body={event_id:'request',workspace_version:0,revision:failed.revision}
  expect((await f.call('requests/resume',body)).status).toBe(200)
  expect((await f.call('requests/resume',body)).status).toBe(200)
  expect(f.h.runtime.store.tickets.list()).toHaveLength(1)
  expect(f.h.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(2)
  expect(f.store.conversationContextPage(userId,f.goal.id,undefined,100).items).toHaveLength(count)
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  await f.h.runTool(sessionId,'along_chat_reply',{text:'计划已经安排好了'})
  expect(await f.status()).toMatchObject({state:'answered',can_resume:false,conversation_id:'request'})
},30_000)

it('continues a real idle turn once, never on status polling, and retains the bound across runtime restart',async()=>{
  const f=await setup(),{ticket,sessionId}=await f.h.acceptedTicket(f.say('request'))
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  const before=f.h.runtime.store.tickets.get(ticket.id)!,assignment=before.assignments.at(-1)!
  f.h.runtime.engine.turnEnded(ticket.id,assignment.id)
  f.h.runtime.engine.report(ticket.id,{state:'waiting',summary:'quiet completed turn',origin:'executor_idle'})
  const idle=await f.status();expect(idle).toMatchObject({state:'waiting',can_resume:true})
  for(let i=0;i<3;i++)await f.status()
  expect(f.h.runtime.store.tickets.get(ticket.id)!.inputs).toEqual(before.inputs)
  await f.h.runtime.pump();await f.h.runtime.idle()
  const continued=f.h.runtime.store.tickets.get(ticket.id)!
  expect(continued.inputs.filter(i=>i.kind==='note')).toHaveLength(1)
  await f.h.runtime.pump();await f.h.runtime.idle()
  expect(f.h.runtime.store.tickets.get(ticket.id)!.inputs.filter(i=>i.kind==='note')).toHaveLength(1)
  expect(f.store.conversationContextPage(userId,f.goal.id,undefined,100).items.filter(m=>m.role==='user')).toHaveLength(1)
  await f.h.stop();host=undefined
  const restarted=host=await startRuntime(undefined,{dir:f.dir});await restarted.runtime.pump();await restarted.runtime.idle()
  expect(restarted.runtime.store.tickets.get(ticket.id)!.inputs.filter(i=>i.kind==='note')).toHaveLength(1)
},30_000)

it('leaves real input/dependency waits alone and invalidates recovery on new input, scope, authority or stop',async()=>{
  const f=await setup(),{ticket,sessionId}=await f.h.acceptedTicket(f.say('request'))
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  f.h.runtime.engine.report(ticket.id,{state:'waiting',summary:'waiting for authorized source receipt'})
  f.h.runtime.engine.turnEnded(ticket.id,ticket.assignments.at(-1)!.id)
  await f.h.runtime.pump();expect(await f.status()).toMatchObject({state:'waiting',can_resume:false})
  expect(f.h.runtime.store.tickets.get(ticket.id)!.inputs.filter(i=>i.kind==='note')).toHaveLength(0)
  await f.h.runTool(sessionId,'orchestrator_report',{state:'blocked',summary:'需要确认地点',human_action:'想在哪个城市学习？'})
  expect(await f.status()).toMatchObject({state:'needs_input',can_resume:false})
  const privateState=await f.status();expect(JSON.stringify(privateState)).not.toContain('哪个城市')
  await f.h.runTool(sessionId,'along_chat_reply',{text:'你想在哪个城市学习？'})
  expect(await f.status()).toMatchObject({state:'needs_input',can_resume:false})
  expect((await f.call('requests/status',{event_ids:['request'],workspace_version:0},{'x-along-device':'d_eeeeeeee'})).status).toBe(404)
  expect((await f.call('requests/status',{event_ids:['request'],workspace_version:0},{'x-along-user':'u_eeeeeeee'})).status).toBe(404)
  expect((await f.call('requests/status',{event_ids:['request'],workspace_version:1})).status).toBe(409)
  f.say('new_request','request')
  expect(await f.status()).toMatchObject({state:'answered',can_resume:false})
  expect((await f.call('requests/resume',{event_id:'request',workspace_version:0,revision:privateState.revision})).status).toBe(409)
},30_000)

it('does not resurrect stopped, revoked or version-changed work',async()=>{
  const f=await setup(),{ticket,sessionId}=await f.h.acceptedTicket(f.say('request'))
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  f.h.runtime.engine.stopTicket(ticket.id,'human stop')
  expect(await f.status()).toMatchObject({state:'stopped',can_resume:false})
  const state=f.h.runtime.store.settings()
  f.h.runtime.store.saveSettings({...state,policy:{...state.policy,sources:{along:{allowed:[],admission:{}}}}})
  await f.h.runtime.pump();expect(f.h.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(1)
},30_000)

it('uses the real Executor idle proof, and rejects stale goal versions and withdrawn authority',async()=>{
  const f=await setup(),{ticket,sessionId}=await f.h.acceptedTicket(f.say('request'))
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  const agent=f.h.agents.get(sessionId)!;agent.status='idle'
  f.h.ctx.emit('agent/status',{agent,status:'idle'} as never)
  await vi.waitFor(()=>expect(f.h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toMatchObject({state:'waiting',origin:'executor_idle'}))
  const settings=f.h.runtime.store.settings()
  f.h.runtime.store.saveSettings({...settings,policy:{...settings.policy,sources:{along:{allowed:[],admission:{}}}}})
  expect(await f.status()).toMatchObject({state:'stopped',reason_code:'authority_unavailable',can_resume:false})
  f.h.runtime.store.saveSettings(settings)
  await new Promise(resolve=>setTimeout(resolve,2))
  f.store.appendGoalRevision({userId,goalId:f.goal.id,title:'新的目标版本',status:'active',originEventId:'other_goal_change'})
  expect(await f.status()).toMatchObject({state:'superseded',reason_code:'goal_revision_changed',can_resume:false})
},30_000)

it('projects a real Router unavailable decision and requeues that same event idempotently',async()=>{
  const f=await setup(),trigger=f.say('request')
  f.h.runtime.receive(trigger);await f.h.runtime.idle()
  f.h.runtime.engine.decide(trigger.id,{kind:'unavailable',reason:'isolated assessor unavailable'})
  const state=await f.status();expect(state).toMatchObject({state:'recoverable',reason_code:'routing_unavailable',can_resume:true})
  const body={event_id:'request',workspace_version:0,revision:state.revision}
  expect((await f.call('requests/resume',body)).status).toBe(200)
  expect((await f.call('requests/resume',body)).status).toBe(200)
  expect(f.h.runtime.store.tickets.list()).toHaveLength(0)
  expect(f.store.conversationContextPage(userId,f.goal.id,undefined,100).items.filter(m=>m.role==='user')).toHaveLength(1)
  await f.h.runtime.pump();expect(await f.status()).toMatchObject({state:'queued',can_resume:false})
},30_000)

it('refuses to continue a ticket whose persisted goal scope no longer matches the original request',async()=>{
  const f=await setup(),{ticket,sessionId}=await f.h.acceptedTicket(f.say('request'))
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  const other=f.store.insertGoal({userId,domain:'custom'});f.store.appendGoalRevision({userId,goalId:other.id,title:'另一个目标',status:'active'})
  f.store.recordWorkLink({ticketId:ticket.id,workId:'other_work',goalId:other.id,eventId:'request',threadKey:'along:other-work',kind:'resume'})
  const state=await f.status();expect(state).toMatchObject({state:'stopped',reason_code:'request_scope_changed',can_resume:false})
  expect((await f.call('requests/resume',{event_id:'request',workspace_version:0,revision:state.revision})).status).toBe(409)
},30_000)

it('supersedes an unanswered original input instead of restarting it after a newer request',async()=>{
  const f=await setup(),{ticket,sessionId}=await f.h.acceptedTicket(f.say('request'))
  await vi.waitFor(()=>expect(f.h.tools.has(sessionId)).toBe(true))
  await f.h.runTool(sessionId,'orchestrator_report',{state:'failed',summary:'original operation failed'})
  const old=await f.status();expect(old.can_resume).toBe(true)
  f.say('replacement','request')
  expect(await f.status()).toMatchObject({state:'superseded',can_resume:false})
  expect((await f.call('requests/resume',{event_id:'request',workspace_version:0,revision:old.revision})).status).toBe(409)
  expect(f.h.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(1)
},30_000)

// message.seq 按用户分配（message_user_seq），全局 ORDER BY seq 会让一个用户的历史把其他用户饿死。
it('scans every user for automatic continuation even when one user has more than 100 messages',()=>{
  const dir=mkdtempSync(join(tmpdir(),'along-continuity-scan-'));dirs.push(dir)
  const store=new AlongStore(join(dir,'along.sqlite'))
  try {
    for(const user of ['u_busy','u_quiet']) {
      store.assertUser(user,'d_'+user)
      for(let i=0;i<(user==='u_busy'?120:1);i++) store.appendMessage({userId:user,eventId:`e_${i}`,role:'user',direction:'inbound',text:`消息 ${i}`})
    }
    const scanned=new Set<string>()
    store.continuity.tick({tickets:user=>{scanned.add(user);return []},permitted:()=>true,retry:()=>{},continue:()=>false,resume:()=>{}})
    expect([...scanned].sort()).toEqual(['u_busy','u_quiet'])
  } finally { store.close() }
})
