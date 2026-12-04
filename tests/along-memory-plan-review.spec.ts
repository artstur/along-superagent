import {afterEach, expect, it, vi} from 'vitest'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startRuntime, type Host} from './fixtures/host.ts'
import {Store} from '../src/app/store.ts'

const userId='u_1234abcd', deviceId='d_1234abcd'
let host:Host|undefined
const directories:string[]=[]
afterEach(async()=>{await host?.stop(); host=undefined; vi.restoreAllMocks(); for(const dir of directories.splice(0))rmSync(dir,{recursive:true,force:true})})
async function setup(dir?:string){
  const root=dir??mkdtempSync(join(tmpdir(),'along-memory-plan-'))
  if(!dir)directories.push(root)
  if(!dir){const seed=new Store(join(root,'orchestrator.sqlite'));seed.saveSettings({...seed.settings(),eval:{...seed.settings().eval,mode:'auto'},policy:{...seed.settings().policy,sources:{along:{allowed:[{id:userId}],admission:{}}}},sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}}});seed.close()}
  const h=host=await startRuntime(undefined,{dir:root})
  const settings=h.runtime.store.settings()
  h.runtime.store.saveSettings({...settings,eval:{...settings.eval,mode:'auto'},sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},policy:{...settings.policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}})
  const store=h.runtime.along!.service.alongStore
  store.assertUser(userId,deviceId)
  function goal(title:string,content:string){
    const g=store.insertGoal({userId,domain:'custom'})
    store.appendGoalRevision({userId,goalId:g.id,title,status:'active'})
    store.ensureInputVersion(userId,g.id)
    const task=store.insertTask({userId,goalId:g.id,content})
    store.appendTaskRevision({userId,taskId:task.id})
    return {goalId:g.id,taskId:task.id}
  }
  function remember(eventId:string,quote:string,expiresAt?:string){
    const msg=store.appendMessage({userId,eventId,role:'user',direction:'inbound',text:quote})
    return store.atomic(()=>store.memory.save(userId,{topic:'运动时间',quote,assertion:'explicit',category:expiresAt?'temporary':'preference',expiresAt,
      sourceMessageIds:[msg.id],backendIds:[],replaces:[],conflictsWith:[]},msg.seq,[],'active'))
  }
  const tickets=()=>h.runtime.store.tickets.list().filter(t=>String(t.mandate.basis.via)==='memory_review')
  const pump=async()=>{await h.runtime.pump();await h.runtime.idle()}
  return {root,h,store,goal,remember,tickets,pump}
}
it('admits one private registered Worker for the matching pending task, keeps quietly and survives replay',async()=>{
  const f=await setup(),match=f.goal('每周锻炼','午间散步'),other=f.goal('学习作曲','分析和弦')
  f.remember('lunch','我习惯午休运动')
  f.remember('trip','本周出差期间只能晚上运动',new Date(Date.now()+86400000).toISOString())
  await f.pump()
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)},{timeout:4000})
  const ticket=f.tickets()[0]!,session='worker-'+ticket.id
  await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true))
  const context=await f.h.runTool(session,'along_memory_review_context',{})
  expect(context).toMatchObject({goal_id:match.goalId,tasks:[{id:match.taskId}],current_statements:[{content:'本周出差期间只能晚上运动'}]})
  expect(JSON.stringify(context)).not.toContain(other.taskId)
  expect(f.h.tools.get(session)!.has('along_chat_reply')).toBe(false)
  await f.h.runTool(session,'along_memory_review_finish',{outcome:'keep',reason:'此次散步尚无既定时间，可以保留。'})
  expect(f.store.health.state(match.goalId)).toBeUndefined()
  expect(f.store.messagesByGoal(userId,match.goalId).items).toHaveLength(0)
  await f.pump()
  expect(f.tickets()).toHaveLength(1)
})
it('moves only a delegated clock with cited evidence and rejects stale work before the next pump',async()=>{
  const f=await setup(),match=f.goal('运动安排','散步'),fixed=f.goal('运动预约','运动课')
  const day=new Date(Date.now()+2*86400000).toISOString().slice(0,10)
  const old=day+'T04:00:00.000Z',later=day+'T11:00:00.000Z'
  for(const [item,source] of [[match,'agent'],[fixed,'user']] as const){
    f.store.appendTaskRevision({userId,taskId:item.taskId,scheduledAt:old})
    f.store.health.savePlan(item.taskId,{state:'scheduled',source,explanation:'原安排',repeat:'once',timezone:'Asia/Shanghai'})
  }
  f.remember('lunch','平时午休运动')
  const exception=f.remember('trip','本周出差期间只能晚上运动',new Date(Date.now()+5*86400000).toISOString())
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const session='worker-'+f.tickets()[0]!.id
  await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true))
  const ctx=await f.h.runTool(session,'along_memory_review_context',{}) as {current_statements:{evidence_id:string}[]}
  const commit=(id:string,at:string)=>f.h.runTool(session,'along_task_update',{task_id:id,base_revision:f.store.getTask(userId,id)!.currentRevision,
    goal_revision:f.store.getGoal(userId,match.goalId)!.currentRevision,input_version:f.store.inputVersion(match.goalId),
    fields:{scheduled_at:at},idempotency_key:'narrow_'+id,reason:'出差期间改到饭后散步。',memory_evidence:[ctx.current_statements[0]!.evidence_id]})
  expect(await commit(fixed.taskId,later)).toMatchObject({status:'invalid'})
  const result=await commit(match.taskId,later);expect(result,JSON.stringify(result)).toMatchObject({status:'applied'})
  expect(f.store.getTask(userId,match.taskId)?.scheduledAt).toBe(later)
  expect(f.store.getTask(userId,fixed.taskId)?.scheduledAt).toBe(old)
  await f.h.runTool(session,'along_memory_review_finish',{outcome:'revise',reason:'已调整本次散步。'})
  await f.h.runTool(session,'orchestrator_report',{state:'ready',summary:'已复评。'})
  f.store.memory.forget(userId,exception.id)
  await f.pump()
  expect(f.store.messagesByGoal(userId,match.goalId).items).toHaveLength(0)
})
it('recovers after restart, invalidates an in-flight read on correction and wakes an expired local exception once',async()=>{
  const f=await setup(),match=f.goal('运动安排','散步'),old=f.remember('lunch','平时午休运动')
  f.remember('trip','本周只能晚上运动','2031-01-05T16:00:00.000Z')
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const orig=f.tickets()[0]!,d=f.h.runtime.along!.healthFollowup.forTicket(orig.id)!
  await vi.waitFor(()=>expect(f.h.tools.has('worker-'+orig.id)).toBe(true))
  await f.h.runTool('worker-'+orig.id,'along_memory_review_context',{})
  await host!.stop();host=undefined
  const again=await setup(f.root)
  await again.pump()
  expect(again.tickets().map(t=>t.id)).toEqual([orig.id])
  const boundary=Date.parse('2031-01-05T16:00:00.000Z')
  expect(again.store.memoryReviews.current(d,boundary-1)).toBe(true)
  expect(again.store.memoryReviews.current(d,boundary)).toBe(false)
  vi.spyOn(Date,'now').mockReturnValue(boundary)
  again.store.atomic(()=>again.store.memoryReviews.prepare(new Date(boundary).toISOString()))
  const resumed=again.store.health.pending().find(r=>r.eventId!==d.eventId&&r.goalId===match.goalId)!
  const ctx=again.store.atomic(()=>again.store.memoryReviews.context(resumed,'read_expiry'))
  expect(ctx.current_statements.map(m=>m.id)).toEqual([old.id])
  again.store.atomic(()=>again.store.memoryReviews.prepare(new Date(boundary+60000).toISOString()))
  expect(again.store.health.pending().filter(r=>!r.memoryReview?.superseded)).toHaveLength(1)
  again.store.memory.forget(userId,old.id)
  expect(again.store.memoryReviews.current(resumed,boundary)).toBe(false)
  expect(()=>again.store.memoryReviews.finish(resumed,{outcome:'keep',reason:'旧判断'})).toThrow('current')
})
it('offers one same-occurrence choice without a peer conflict and removes it when its basis expires',async()=>{
  const f=await setup(),match=f.goal('运动安排','傍晚散步')
  const task=f.store.getTask(userId,match.taskId)!,future=(hours:number)=>new Date(Date.now()+hours*3600000).toISOString()
  f.store.triggers.put(task,{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待本次完成记录'},f.store.inputVersion(match.goalId))
  f.store.occurrences.planOnce(userId,task.id,{title:'散步',detail:'轻松散步',scheduled_at:future(24),prepare_at:future(23),action_at:future(24),confirm_until:future(30)},'Asia/Shanghai')
  const item=f.store.getTask(userId,task.id)!.occurrence!
  f.remember('trip','本周出差只能晚间运动',future(72))
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const session='worker-'+f.tickets()[0]!.id
  await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true))
  const context=await f.h.runTool(session,'along_memory_review_context',{}) as {current_statements:{evidence_id:string}[]}
  const args={task_id:task.id,occurrence_id:item.id,revision:item.revision,input_version:f.store.inputVersion(match.goalId),scheduled_at:future(27),memory_evidence:[context.current_statements[0]!.evidence_id]}
  expect(await f.h.runTool(session,'along_schedule_suggest',args)).toMatchObject({status:'suggested'})
  expect(await f.h.runTool(session,'along_schedule_suggest',args)).toMatchObject({status:'unchanged'})
  await f.h.runTool(session,'along_memory_review_finish',{outcome:'suggest',reason:'提供本次活动可以选择的晚间时段。'})
  expect(f.store.getTask(userId,task.id)!.occurrence!.revision).toBe(item.revision)
  expect(f.store.messagesByGoal(userId,match.goalId).items).toHaveLength(0)
  f.store.memory.forget(userId,f.store.memory.memories(userId)[0]!.id)
  f.store.atomic(()=>f.store.coordination.reconcile(userId,new Date().toISOString()))
  expect(f.store.suggestions.visible(userId,match.goalId,new Date().toISOString())).toHaveLength(0)
})
