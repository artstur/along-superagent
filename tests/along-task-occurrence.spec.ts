import { mkdtempSync, rmSync, copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach,beforeEach,it,expect,vi } from 'vitest'
import { alongTools } from '../src/along/tools.ts'
import { AlongStore } from '../src/along/store.ts'
import { EventEnvelopeSchema } from '../src/along/envelope.ts'
import { actionableRecommendation, recommendation } from '../src/along/recommendation.ts'
import { civilDayBounds, civilMinutesAfter } from '../src/along/task-schedule.ts'
import { createInbox } from '../src/along/inbox.ts'
import { createChangeSetModule } from '../src/along/changeset.ts'
import { TaskActivation } from '../src/along/task-activation.ts'
import type { ChangeSetOp } from '../src/along/changeset.ts'

const who={userId:'u_test',deviceId:'d_test'},goalId='g_test'
const arrangement={title:'周六徒步',detail:'走 A 线，遇雨返回。',prepare_at:'2026-11-27T09:00:00+08:00',
  scheduled_at:'2026-11-28T09:00:00+08:00',action_at:'2026-11-28T09:00:00+08:00',confirm_until:'2026-11-28T22:00:00+08:00'}
let dir:string,db:AlongStore
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-11-27T03:00Z'))
  dir=mkdtempSync(join(tmpdir(),'along-occ-'));db=new AlongStore(join(dir,'along.sqlite'))
  db.assertUser(who.userId,who.deviceId);db.insertGoal({...who,goalId,domain:'custom'})
  db.appendGoalRevision({...who,goalId,title:'周末',status:'active'});db.ensureInputVersion(who.userId,goalId)
})
afterEach(()=>{db.close();vi.useRealTimers();rmSync(dir,{recursive:true,force:true})})
function chat(eventId:string,text:string) {
  expect(createInbox(db).acceptEvent({schema_version:'1',event_id:eventId,event_type:'along.user_message',goal_id:goalId,
    occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text}},who).status).toBe('accepted')
}
function change(eventId:string,ops:ChangeSetOp[]) {
  return createChangeSetModule(db).commitChangeSet({idempotency_key:'commit_'+eventId,goal_id:goalId,
    base_revision:db.currentRevision('goal',goalId),input_version:db.inputVersion(goalId),reason:'落实本次安排',ops},
    {userId:who.userId,allowedGoalId:goalId,triggerEventId:eventId})
}
function plan() {
  chat('instruction','这周六早上九点徒步，周五开始准备。')
  expect(change('instruction',[{op:'task.create',content:'周六徒步',trigger:{actor:'user',capability:'reminder',kind:'immediate'},
    arrangement}])).toMatchObject({status:'applied'})
  return db.goalDetail(who.userId,goalId).tasks[0]!
}
function action(taskId:string,id:string,revision:number,eventId:string,kind='task.completed') {
  return {event_id:eventId,event_type:'along.message',kind,schema_version:'1',goal_id:goalId,task_id:taskId,
    occurred_at:'2026-11-28T10:00:00+08:00',timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind,task_id:taskId,occurrence_id:id,expected_revision:revision}}
}
function dailyReminder() {
  const task=db.insertTask({...who,goalId,content:'拉伸\n保持十分钟',scheduledAt:'2026-11-27T09:45:00+08:00'})
  db.health.savePlan(task.id,{state:'scheduled',source:'user',repeat:'daily',explanation:'每天九点四十五提醒'})
  db.health.setDaily(task.id,{eventId:'reminder_mandate',zone:'Asia/Shanghai',wallTime:task.scheduledAt!})
  db.triggers.put(task,{kind:'time',actor:'user',capability:'reminder'},db.inputVersion(goalId))
  return task
}
it('archives the current manual reminder when completed and opens a different one at the next local midnight',()=>{
  vi.setSystemTime(new Date('2026-11-27T01:00:00Z'))
  const task=dailyReminder()
  const current=()=>db.goalDetail(who.userId,goalId).tasks.find(t=>t.id===task.id)!
  const today=current().occurrence
  expect(today).toMatchObject({result:'pending',arrangement:{prepare_at:'2026-11-26T16:00:00.000Z',
    remind_at:'2026-11-27T01:45:00.000Z'}})
  const inbox=createInbox(db)
  const complete=action(task.id,today!.id,today!.revision,'complete_today')
  expect(inbox.acceptEvent(complete,who).status).toBe('accepted')
  expect(inbox.acceptEvent({...complete,event_id:'second_device'},who).status).toBe('duplicate')
  expect(db.taskExecution(who.userId,task.id).count).toBe(1)
  expect(db.listTasks(who.userId,{goalId,history:true}).items[0]?.occurrence).toMatchObject({id:today!.id,result:'completed'})
  expect(current()).toMatchObject({status:'open',occurrence:{result:'pending',arrangement:{prepare_at:'2026-11-27T16:00:00.000Z',
    remind_at:'2026-11-28T01:45:00.000Z'}}})
  expect(db.occurrences.dueReminders('2026-11-27T01:45:00.000Z')).toHaveLength(0)
  const tomorrow=current().occurrence!
  expect(tomorrow.id).not.toBe(today!.id)
  expect(inbox.acceptEvent(action(task.id,tomorrow.id,tomorrow.revision,'too_early'),who).reason).toBe('occurrence_action_closed')
  vi.setSystemTime(new Date('2026-11-27T16:00:00Z'))
  expect(inbox.acceptEvent(action(task.id,tomorrow.id,tomorrow.revision,'complete_tomorrow'),who).status).toBe('accepted')
  expect(db.taskExecution(who.userId,task.id).count).toBe(2)
})
it('recovers the exact legacy scheduled date, rejects a task-level tap and leaves tomorrow uncompleted',()=>{
  vi.setSystemTime(new Date('2026-11-26T12:00:00Z'))
  const task=dailyReminder(),plan=db.health.reminderPlan(task.id)!
  db.health.savePlan(task.id,undefined)
  const inbox=createInbox(db)
  const legacy={schema_version:'1',event_id:'legacy_completed',event_type:'along.message',kind:'task.completed',goal_id:goalId,
    task_id:task.id,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind:'task.completed',task_id:task.id}}
  expect(inbox.acceptEvent(legacy,who).status).toBe('accepted')
  db.health.savePlan(task.id,plan)
  vi.setSystemTime(new Date('2026-11-27T06:00:00Z'))
  expect(inbox.acceptEvent({...legacy,event_id:'stale_bare_event'},who)).toMatchObject({status:'rejected',reason:'occurrence_scope_changed'})
  const history=db.listTasks(who.userId,{goalId,history:true}).items
  expect(history).toHaveLength(1)
  expect(history[0]?.occurrence).toMatchObject({actionEventId:'legacy_completed',result:'completed',
    arrangement:{remind_at:'2026-11-27T01:45:00.000Z'}})
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({result:'pending',arrangement:{remind_at:'2026-11-28T01:45:00.000Z'}})
  expect(db.taskExecution(who.userId,task.id).count).toBe(1)
  const mandate={eventId:'reminder_mandate',zone:'Asia/Shanghai',wallTime:task.scheduledAt!}
  db.health.savePlan(task.id,{state:'scheduled',source:'user',repeat:'weekly',weekday:5,explanation:'改为每周五提醒'})
  db.health.setDaily(task.id,{...mandate,weekday:5})
  expect(db.listTasks(who.userId,{goalId,history:true}).items.map(t=>t.occurrence!.id)).toEqual([history[0]!.occurrence!.id])
  db.health.savePlan(task.id,plan)
  db.health.setDaily(task.id,mandate)
  chat('undo_legacy','误点了完成，请撤销')
  expect(change('undo_legacy',[{op:'task.occurrence_action',action:'undo',task_id:task.id,
    base_revision:db.getTask(who.userId,task.id)!.currentRevision,occurrence_id:history[0]!.occurrence!.id,
    expected_revision:history[0]!.occurrence!.revision,original_event_id:'legacy_completed',evidence:'误点了完成，请撤销'}]).status).toBe('applied')
  expect(db.goalDetail(who.userId,goalId).tasks[0]!.occurrence).toMatchObject({id:history[0]!.occurrence!.id,result:'pending'})
  expect(db.taskExecution(who.userId,task.id).count).toBe(0)
})
it('checks the recurring reminder prerequisite before accepting a completion, even before the first worker tick',()=>{
  const prerequisite=db.insertTask({...who,goalId,content:'拿到拉伸训练计划'})
  const task=dailyReminder()
  db.triggers.put(task,{kind:'time',actor:'user',capability:'reminder',conditions:[{kind:'task_completed',task_id:prerequisite.id}]},db.inputVersion(goalId))
  const occurrence=db.goalDetail(who.userId,goalId).tasks.find(t=>t.id===task.id)!.occurrence!,inbox=createInbox(db)
  expect(inbox.acceptEvent(action(task.id,occurrence.id,occurrence.revision,'before_plan'),who)).toMatchObject({status:'rejected',reason:'occurrence_action_closed'})
  const event={schema_version:'1',event_id:'got_plan',event_type:'along.message',kind:'task.completed',goal_id:goalId,
    task_id:prerequisite.id,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind:'task.completed',task_id:prerequisite.id}}
  expect(inbox.acceptEvent(event,who).status).toBe('accepted')
  expect(inbox.acceptEvent(action(task.id,occurrence.id,occurrence.revision,'after_plan'),who).status).toBe('accepted')
})
it('keeps a missed reminder in history and permits backfill without affecting the new day',()=>{
  const task=dailyReminder()
  const first=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  vi.setSystemTime(new Date('2026-11-27T16:00:00Z'))
  const old=db.listTasks(who.userId,{goalId,history:true}).items[0]!.occurrence!
  expect(old).toMatchObject({id:first.id,revision:first.revision+1,result:'unconfirmed'})
  const current=db.getTask(who.userId,task.id)!.occurrence!
  expect(createInbox(db).acceptEvent(action(task.id,old.id,old.revision,'backfill_reminder'),who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:current.id,revision:current.revision,result:'pending'})
  expect(db.listTasks(who.userId,{goalId,history:true}).items[0]?.occurrence).toMatchObject({id:first.id,result:'completed'})
})
it('restores the same reminder after an undo even though the task-level clock has advanced',()=>{
  const task=dailyReminder()
  const first=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  expect(createInbox(db).acceptEvent(action(task.id,first.id,first.revision,'complete_in_error'),who).status).toBe('accepted')
  chat('undo_reminder','误点了完成，请撤销')
  const current=db.getTask(who.userId,task.id)!
  expect(change('undo_reminder',[{op:'task.occurrence_action',action:'undo',task_id:task.id,base_revision:current.currentRevision,
    occurrence_id:first.id,expected_revision:first.revision+1,original_event_id:'complete_in_error',evidence:'误点了完成，请撤销'}]).status).toBe('applied')
  expect(db.goalDetail(who.userId,goalId).tasks[0]!.occurrence).toMatchObject({id:first.id,result:'pending'})
  expect(db.taskExecution(who.userId,task.id).count).toBe(0)
})
it('binds rescheduling and completion to the displayed version, persists the receipt and writes one delivery',()=>{
  const t=plan(),o=t.occurrence!,inbox=createInbox(db)
  expect(inbox.acceptEvent(action(t.id,o.id,1,'early'),who).reason).toBe('occurrence_action_closed')
  chat('reschedule','临时改到周日早上九点，路线不变。')
  expect(change('reschedule',[{op:'task.update',task_id:t.id,base_revision:t.currentRevision,fields:{arrangement:{...arrangement,
    scheduled_at:'2026-11-29T09:00:00+08:00',action_at:'2026-11-29T09:00:00+08:00',confirm_until:'2026-11-29T22:00:00+08:00'}}}])).toMatchObject({status:'applied'})
  expect(db.getTask(who.userId,t.id)?.occurrence).toMatchObject({id:o.id,revision:2})
  vi.setSystemTime(new Date('2026-11-29T01:01Z'))
  expect(inbox.acceptEvent(action(t.id,o.id,1,'old'),who).reason).toBe('occurrence_changed')
  const event=action(t.id,o.id,2,'complete')
  expect(inbox.acceptEvent(event,who).status).toBe('accepted')
  expect(inbox.acceptEvent(action(t.id,o.id,2,'same_action'),who).status).toBe('duplicate')
  expect(db.getDelivery('along:u_test:same_action')).toBeUndefined()
  expect(inbox.acceptEvent(action(t.id,o.id,2,'other','task.ignored'),who).status).toBe('rejected')
  db.close();db=new AlongStore(join(dir,'along.sqlite'))
  expect(createInbox(db).acceptEvent(event,who).status).toBe('duplicate')
  expect(db.getTask(who.userId,t.id)).toMatchObject({status:'done',occurrence:{id:o.id,revision:3,result:'completed'}})
  expect(db.getDelivery('along:u_test:complete')).toBeDefined()
  expect(db.getDelivery('along:u_test:other')).toBeUndefined()
})
it('archives at confirmation cutoff, allows historical completion and never treats a reminder as an activity',()=>{
  const t=plan(),o=t.occurrence!
  vi.setSystemTime(new Date(arrangement.confirm_until))
  db.workspaceSync(who.userId,0,50)
  const history=db.listTasks(who.userId,{goalId,history:true})
  expect(history.items[0]?.occurrence).toMatchObject({id:o.id,revision:2,result:'unconfirmed'})
  const backfill=action(t.id,o.id,2,'backfill')
  expect(createInbox(db).acceptEvent(backfill,who).status).toBe('accepted')
  expect(db.getTask(who.userId,t.id)?.occurrence?.result).toBe('completed')
})
it('pages completed Agent work alongside user history while open automatic queries exclude it',()=>{
  const user=plan()
  const done=db.insertTask({...who,goalId,content:'核对徒步费用'})
  db.triggers.put(done,{actor:'agent',capability:'research',kind:'immediate'},1)
  db.appendTaskRevision({...who,taskId:done.id,status:'done'})

  const open=db.insertTask({...who,goalId,content:'继续查路线'})
  db.triggers.put(open,{actor:'agent',capability:'research',kind:'immediate'},1)
  vi.setSystemTime(new Date(arrangement.confirm_until))

  const filter={goalId,history:true}
  const first=db.listTasks(who.userId,filter,{limit:1})
  expect(first.items.map(t=>t.id)).toEqual([user.id])
  expect(first.nextCursor).toBeDefined()
  expect(db.listTasks(who.userId,filter,{limit:1,cursor:first.nextCursor}).items).toMatchObject([
    {id:done.id,status:'done',trigger:{actor:'agent'}},
  ])
  expect(db.listTasks(who.userId,{goalId,automatic:true,status:'open'}).items.map(t=>t.id)).toEqual([open.id])
  expect(db.listTasks(who.userId,{goalId,automatic:true}).items.map(t=>t.id)).toEqual(expect.arrayContaining([done.id,open.id]))
})
it('accepts an ignore during preparation and refuses a completion on an automatic task',()=>{
  const t=plan(),o=t.occurrence!
  expect(createInbox(db).acceptEvent(action(t.id,o.id,1,'ignore','task.ignored'),who).status).toBe('accepted')
  expect(db.listTasks(who.userId,{goalId,history:true}).items[0]).toMatchObject({status:'cancelled',occurrence:{result:'ignored'}})
  expect(db.taskFeedbackByGoal(who.userId,goalId).map(m=>m.eventId)).toContain('ignore')
  const auto=db.insertTask({...who,goalId,content:'查天气'})
  db.triggers.put(auto,{actor:'agent',capability:'research',kind:'immediate'},1)
  expect(createInbox(db).acceptEvent({schema_version:'1',event_id:'wrong',event_type:'along.message',kind:'task.completed',
    task_id:auto.id,goal_id:goalId,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind:'task.completed',task_id:auto.id}},who).reason).toBe('task_completion_requires_executor')
})
it('reopens two independent schema-18 copies without inferring an activity clock from a legacy reminder',()=>{
  const t=db.insertTask({...who,goalId,content:'预约课程',scheduledAt:'2026-11-28T01:00:00Z'})
  db.close()
  const original=join(dir,'along.sqlite'),raw=new DatabaseSync(original)
  raw.exec("DROP TABLE task_decision_context; DROP TABLE goal_event_link; DROP TABLE task_suggestion; DROP TABLE task_route_mandate; DROP TABLE task_step_day; DROP TABLE task_weekly_arrangement; DROP TABLE task_occurrence; UPDATE meta SET value='18' WHERE key='schema_version'");raw.close()
  for(const copy of ['a.sqlite','b.sqlite']){
    const path=join(dir,copy);copyFileSync(original,path)
    for(let i=0;i<2;i++){
      const restored=new AlongStore(path)
      expect(restored.getTask(who.userId,t.id)).toMatchObject({status:'open',scheduledAt:'2026-11-28T01:00:00Z'})
      expect(restored.getTask(who.userId,t.id)?.occurrence).toBeUndefined()
      restored.close()
    }
  }
  db=new AlongStore(original)
})

it('agrees with the App occurrence action vectors',()=>{
  const cases=JSON.parse(readFileSync(new URL('./fixtures/occurrence-actions.json',import.meta.url),'utf8'))
  for (const {event,valid} of cases) expect(EventEnvelopeSchema.safeParse(event).success).toBe(valid)
})

function weekly(confirm_until?:string) {
  const text='安排每周六徒步，周五准备。'
  chat('weekly_plan',text)
  expect(change('weekly_plan',[{op:'task.create',content:'周末徒步',weekly_activity:{evidence:'安排每周六徒步',action:'徒步'},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待本次完成反馈'},
    arrangement:{...arrangement,confirm_until}}])).toMatchObject({status:'applied'})
  return db.goalDetail(who.userId,goalId).tasks[0]!
}
it('archives and backfills exactly one week while skipping the independently actionable next week',()=>{
  const task=weekly(),first=task.occurrence!,second=task.additionalOccurrences![0]!
  expect(second.arrangement.prepare_at).toBe('2026-12-04T01:00:00.000Z')
  expect(task.scheduledAt).toBeUndefined()
  vi.setSystemTime(new Date(second.arrangement.prepare_at))
  const page=db.workspaceSync(who.userId,0,200)
  expect(page.items.some(i=>(i.payload as {notification?:unknown}).notification)).toBe(false)
  const archived=db.listTasks(who.userId,{goalId,history:true}).items[0]!.occurrence!
  expect(archived).toMatchObject({id:first.id,revision:2,result:'unconfirmed'})
  const inbox=createInbox(db),backfill=action(task.id,first.id,2,'mark_last_week')
  expect(inbox.acceptEvent(backfill,who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:second.id,revision:1,result:'pending'})
  expect(inbox.acceptEvent(action(task.id,second.id,1,'skip_week','task.ignored'),who).status).toBe('accepted')
  expect(inbox.acceptEvent(action(task.id,second.id,1,'also_skip','task.ignored'),who).status).toBe('duplicate')
  expect(db.getDelivery('along:u_test:also_skip')).toBeUndefined()
  db.close();db=new AlongStore(join(dir,'along.sqlite'))
  expect(createInbox(db).acceptEvent(backfill,who).status).toBe('duplicate')
  expect(db.getTask(who.userId,task.id)?.status).toBe('open')
  const top=db.listTasks(who.userId,{goalId,history:true},{limit:1})
  expect(top.items[0]?.occurrence).toMatchObject({id:second.id,result:'skipped'})
  expect(db.listTasks(who.userId,{goalId,history:true},{limit:1,cursor:top.nextCursor}).items[0]?.occurrence)
    .toMatchObject({id:first.id,result:'completed'})
  expect(db.taskExecution(who.userId,task.id).count).toBe(1)
  vi.setSystemTime(new Date('2027-01-08T01:00:00Z'))
  const current=db.goalDetail(who.userId,goalId).tasks[0]!
  expect(current.occurrence?.arrangement.scheduled_at).toBe('2027-01-09T01:00:00.000Z')
  expect(db.listTasks(who.userId,{goalId,history:true}).items).toHaveLength(6)
})
it.each(['weekly activity','daily reminder'] as const)('keeps a new follow-up waiting after backfilling the previous %s',kind=>{
  const task=kind==='weekly activity'?weekly():dailyReminder()
  const receipt=()=>db.goalDetail(who.userId,goalId).tasks.find(item=>item.id===task.id)!
  const first=receipt(),previous=first.occurrence!
  const nextStart=first.additionalOccurrences?.[0]?.arrangement.prepare_at??previous.arrangement.confirm_until!
  vi.setSystemTime(new Date(nextStart))
  const current=receipt().occurrence!
  expect(current.id).not.toBe(previous.id)
  const archived=db.listTasks(who.userId,{goalId,history:true}).items.find(item=>item.occurrence?.id===previous.id)!.occurrence!
  expect(archived.result).toBe('unconfirmed')
  chat('follow_current_week','本次活动完成后提醒我记录感受。')
  expect(change('follow_current_week',[{op:'task.create',content:'记录本次感受',trigger:{actor:'user',kind:'event',
    capability:'reminder',repeat:'once',conditions:[{kind:'task_completed',task_id:task.id}]}}]).status).toBe('applied')
  const dependent=db.goalDetail(who.userId,goalId).tasks.find(item=>item.id!==task.id)!
  const activation=new TaskActivation({store:db}),inbox=createInbox(db)
  const ready=()=>activation.manualActionReady(db.assertTaskOwner(who.userId,dependent.id))
  expect(ready()).toBe(false)
  vi.setSystemTime(Date.now()+60_000)
  expect(inbox.acceptEvent(action(task.id,archived.id,archived.revision,'backfill_previous'),who).status).toBe('accepted')
  expect(ready()).toBe(false)
  vi.setSystemTime(Math.max(Date.now(),Date.parse(current.arrangement.action_at)))
  expect(inbox.acceptEvent(action(task.id,current.id,current.revision,'finish_current'),who).status).toBe('accepted')
  expect(ready()).toBe(true)
})
it('requires all conditions when the user taps complete on a task without an occurrence',()=>{
  const prerequisite=db.insertTask({...who,goalId,content:'整理训练安排'})
  const task=db.insertTask({...who,goalId,content:'整理训练后感受',scheduledAt:'2026-11-27T04:00:00Z'})
  db.triggers.put(task,{actor:'user',capability:'reminder',kind:'time',conditions:[
    {kind:'task_completed',task_id:prerequisite.id},{kind:'health_available',type:'workout'}]},db.inputVersion(goalId))
  const inbox=createInbox(db),at=new Date().toISOString(),timezone='Asia/Shanghai'
  const tap=(taskId:string,eventId:string)=>inbox.acceptEvent({schema_version:'1',event_id:eventId,event_type:'along.message',
    kind:'task.completed',goal_id:goalId,task_id:taskId,occurred_at:at,timezone,
    payload:{event_type:'along.message',kind:'task.completed',task_id:taskId}},who)
  expect(tap(prerequisite.id,'complete_first').status).toBe('accepted')
  const activation=new TaskActivation({store:db})
  activation.prepare()
  expect(db.getTask(who.userId,task.id)?.trigger).toMatchObject({state:'waiting',unmetTaskIds:[],conditionsReady:false})
  expect(tap(task.id,'early_tap').status).toBe('rejected')
  expect(db.getTask(who.userId,task.id)?.status).toBe('open')
  const [start,end]=civilDayBounds(at,timezone)
  expect(inbox.acceptEvent({schema_version:'1',event_id:'workout_ready',event_type:'along.health_summary_updated',occurred_at:at,timezone,
    payload:{event_type:'along.health_summary_updated',summaries:[{type:'workout',unit:'min',statistic:'sum',value:15,availability:'ok',
      metric_version:at,summarizer_version:'along-health-v1',timezone,window:{start,end}}]}},who).status).toBe('accepted')
  activation.prepare()
  expect(db.getTask(who.userId,task.id)?.trigger).toMatchObject({state:'scheduled',unmetTaskIds:[],conditionsReady:true})
  expect(tap(task.id,'complete_after_workout').status).toBe('accepted')
  expect(tap(task.id,'complete_after_workout').status).toBe('duplicate')
  expect(db.getTask(who.userId,task.id)?.status).toBe('done')
})
it('keeps a moved week alongside its successor and rejects an unscoped or stale move',()=>{
  const t=weekly(),first=t.occurrence!,second=t.additionalOccurrences![0]!
  chat('move_one','这次改到下周日，其他周照旧。')
  const window={...arrangement,prepare_at:'2026-12-04T01:00:00Z',scheduled_at:'2026-12-06T01:00:00Z',action_at:'2026-12-06T01:00:00Z',confirm_until:undefined}
  const fields={arrangement:window,occurrence_ref:{id:first.id,revision:1}}
  expect(change('move_one',[{op:'task.update',task_id:t.id,base_revision:t.currentRevision,fields}]).status).toBe('applied')
  vi.setSystemTime(new Date('2026-12-05T03:00Z'))
  const current=db.goalDetail(who.userId,goalId).tasks[0]!
  expect([current.occurrence,...current.additionalOccurrences!].map(o=>o?.id)).toEqual(expect.arrayContaining([first.id,second.id]))
  chat('stale_move','这次再晚点')
  expect(change('stale_move',[{op:'task.update',task_id:t.id,base_revision:current.currentRevision,fields}]).status).toBe('conflicted')
  expect(createInbox(db).acceptEvent(action(t.id,first.id,2,'early_move'),who).reason).toBe('occurrence_action_closed')
  expect(createInbox(db).acceptEvent(action(t.id,second.id,1,'on_time'),who).status).toBe('accepted')
})
it('preserves the original weekly wall clock after the spring gap and chooses the early fall overlap',async()=>{
  const {shiftCivilWeeks}=await import('../src/along/task-schedule.ts')
  expect(shiftCivilWeeks('2027-03-07T02:30:00-05:00','America/New_York',1)).toBe('2027-03-14T07:30:00.000Z')
  expect(shiftCivilWeeks('2027-03-07T02:30:00-05:00','America/New_York',2)).toBe('2027-03-21T06:30:00.000Z')
  expect(shiftCivilWeeks('2027-10-31T01:30:00-04:00','America/New_York',1)).toBe('2027-11-07T05:30:00.000Z')
})

it('rejects an example, a different weekday, and a superseded weekly mandate',()=>{
  const fields={op:'task.create' as const,content:'徒步',arrangement,trigger:{actor:'user' as const,capability:'reminder' as const,
    kind:'waiting' as const,resume:'user_input' as const,reason:'等待完成'}}
  for (const [eventId,text,evidence] of [
    ['example','例如安排每周六徒步','每周六徒步'],['wrong_day','每周日徒步','每周日徒步'],
    ['denied','我不想每周六徒步','每周六徒步'],['multi','每周六徒步两次','每周六徒步'],
    ['conditional','比如，安排每周六徒步','安排每周六徒步'],
  ]) {
    chat(eventId!,text!)
    expect(change(eventId!,[{...fields,weekly_activity:{action:'徒步',evidence:evidence!}}]).status).toBe('invalid')
  }
  chat('old_request','安排每周六徒步')
  chat('new_instruction','取消这个计划')
  expect(change('old_request',[{...fields,weekly_activity:{action:'徒步',evidence:'每周六徒步'}}]).status).toBe('invalid')
  expect(db.goalDetail(who.userId,goalId).tasks).toEqual([])
})

it('keeps the weekly contract when both generated weeks have already been skipped',()=>{
  const task=weekly(),inbox=createInbox(db),first=task.occurrence!,next=task.additionalOccurrences![0]!
  expect(inbox.acceptEvent(action(task.id,first.id,1,'skip_first','task.ignored'),who).status).toBe('accepted')
  chat('move_next','下一次提前到今天，其余周照旧')
  expect(change('move_next',[{op:'task.update',task_id:task.id,base_revision:task.currentRevision,
    fields:{occurrence_ref:{id:next.id,revision:1},arrangement}}]).status).toBe('applied')
  expect(inbox.acceptEvent(action(task.id,next.id,2,'skip_next','task.ignored'),who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)).toMatchObject({status:'open',occurrence:{weekly:true,result:'skipped'}})
  const legacy={event_id:'bare_complete',event_type:'along.message',kind:'task.completed',schema_version:'1',
    goal_id:goalId,task_id:task.id,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind:'task.completed',task_id:task.id}}
  expect(inbox.acceptEvent(legacy,who)).toMatchObject({status:'rejected',reason:'occurrence_scope_changed'})
})

it('can choose the weekday within an explicit once-per-week activity mandate',()=>{
  chat('once_a_week','每周一次徒步，具体时间你安排。')
  expect(change('once_a_week',[{op:'task.create',content:'周末徒步',weekly_activity:{action:'徒步',evidence:'每周一次徒步'},
    arrangement,trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待反馈'}}]).status).toBe('applied')
})

it('evaluates daily steps from the matching civil window and revises history without changing today',()=>{
  const text='每天走满 8,000 步'
  chat('step_plan',text)
  expect(change('step_plan',[{op:'task.create',content:'每日步数',daily_steps:{target:8000,evidence:text},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待健康汇总'}}])).toMatchObject({status:'applied'})
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,day=task.occurrence!,inbox=createInbox(db)
  const followup=db.insertTask({...who,goalId,content:'达标以后整理今天的活动'})
  db.triggers.put(followup,{actor:'agent',kind:'event',capability:'research',
    conditions:[{kind:'task_completed',task_id:task.id}]},db.inputVersion(goalId))
  const activation=new TaskActivation({store:db})
  const read=(id:string,value:number|null,at:string)=>{
    const event={schema_version:'1',event_id:id,event_type:'along.health_summary_updated',occurred_at:at,timezone:day.timezone,
      payload:{event_type:'along.health_summary_updated',summaries:[{type:'steps',unit:'count',statistic:'sum',availability:value===null?'unavailable':'ok',
        value,metric_version:at,summarizer_version:'along-health-v1',timezone:day.timezone,window:{start:day.arrangement.prepare_at,end:day.steps!.endAt}}]}}
    expect(inbox.acceptEvent(event,who).status).toBe('accepted')
    expect(inbox.acceptEvent(event,who).status).toBe('duplicate')
  }
  expect(day.steps).toMatchObject({target:8000})
  expect(day.arrangement.title).toBe('走满 8,000 步')
  expect(inbox.acceptEvent(action(task.id,day.id,1,'manual'),who).status).toBe('rejected')
  read('noon',6000,new Date().toISOString())
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({result:'pending',steps:{value:6000}})
  activation.prepare()
  expect(db.triggers.get(who.userId,followup.id)?.state).toBe('waiting')
  const firstRead=db.getTask(who.userId,task.id)!.occurrence!
  read('retry_other_device',6000,new Date().toISOString())
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({revision:firstRead.revision,actionEventId:firstRead.actionEventId})
  vi.setSystemTime(new Date('2026-11-27T12:00Z'))
  read('evening',8100,new Date().toISOString())
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:day.id,result:'completed'})
  expect(db.listTasks(who.userId,{goalId,history:true}).items.map(t=>t.occurrence?.id)).toEqual([day.id])
  activation.prepare()
  const firstKey=db.triggers.get(who.userId,followup.id)?.lastKey
  expect(firstKey).toMatch(/^event:/)
  read('evening_update',8400,new Date().toISOString())
  expect(completionNotices()).toHaveLength(1)
  activation.prepare()
  expect(db.triggers.get(who.userId,followup.id)?.lastKey).toBe(firstKey)
  vi.setSystemTime(Date.now()+60_000)
  read('corrected_below_target',7500,new Date().toISOString())
  activation.prepare()
  expect(db.triggers.get(who.userId,followup.id)?.state).toBe('waiting')
  expect(db.listTasks(who.userId,{goalId,history:true}).items.some(row=>row.occurrence?.id===day.id)).toBe(false)
  vi.setSystemTime(Date.now()+60_000)
  read('corrected_above_target',8400,new Date().toISOString())
  activation.prepare()
  expect(db.listTasks(who.userId,{goalId,history:true}).items.map(row=>row.occurrence?.id)).toEqual([day.id])
  const saved=new DatabaseSync(join(dir,'along.sqlite'),{readOnly:true})
  try {
    expect(saved.prepare('SELECT COUNT(*) AS n FROM task_trigger_occurrence WHERE task_id=?').get(followup.id)?.n).toBe(1)
  } finally {saved.close()}
  vi.setSystemTime(new Date('2026-11-28T05:00Z'))
  const today=db.goalDetail(who.userId,goalId).tasks.find(t=>t.id===task.id)!.occurrence!
  expect(today.id).not.toBe(day.id)
  read('closed_without_data',null,new Date().toISOString())
  expect(db.occurrences.byId(who.userId,task.id,day.id)).toMatchObject({result:'completed',steps:{value:8400}})
  read('full_day',6400,new Date().toISOString())
  read('late_partial',8222,'2026-11-27T13:00:00Z')
  db.close();db=new AlongStore(join(dir,'along.sqlite'))
  expect(db.listTasks(who.userId,{goalId,history:true}).items[0]?.occurrence).toMatchObject({id:day.id,result:'missed',steps:{value:6400}})
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:today.id,result:'pending'})
})

it.each(['task.cancel','goal.archive'] as const)('freezes previously settled and future step days after %s',op=>{
  const text='每天走满 6000 步',timezone='Asia/Shanghai'
  chat('freeze_step_plan',text)
  expect(change('freeze_step_plan',[{op:'task.create',content:'每日步数',daily_steps:{target:6000,evidence:text},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待步数'}}]).status).toBe('applied')
  const initial=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  vi.setSystemTime(Date.now()+24*60*60_000)
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,today=task.occurrence!,tomorrow=task.additionalOccurrences![0]!
  const period=(id:string)=>db.occurrences.byId(who.userId,task.id,id)!
  const observe=(day:typeof today,id:string,value:number)=>{
    const at=new Date().toISOString()
    expect(createInbox(db).acceptEvent({schema_version:'1',event_id:id,event_type:'along.health_summary_updated',occurred_at:at,timezone,
      payload:{event_type:'along.health_summary_updated',summaries:[{type:'steps',unit:'count',statistic:'sum',availability:'ok',value,
        metric_version:at,summarizer_version:'along-health-v1',timezone,window:{start:day.arrangement.prepare_at,end:day.steps!.endAt}}]}},who).status).toBe('accepted')
  }
  observe(today,'before_stop',6100)
  const completed=period(today.id),planned=period(tomorrow.id)
  expect(completed.result).toBe('completed')
  expect(planned.result).toBe('pending')
  chat('stop_plan',op==='task.cancel'?'取消步数任务。':'归档这个目标。')
  expect(change('stop_plan',[op==='task.cancel'?{op,task_id:task.id,base_revision:task.currentRevision}:{op}]).status).toBe('applied')
  vi.setSystemTime(Date.now()+60_000)
  observe(today,'correct_after_stop',200)
  vi.setSystemTime(Date.parse(tomorrow.arrangement.prepare_at)+3600000)
  observe(tomorrow,'next_day_after_stop',6500)
  expect([period(today.id),period(tomorrow.id)]).toEqual([completed,planned])
  vi.setSystemTime(Date.parse(tomorrow.steps!.endAt)+60_000)
  const history=db.listTasks(who.userId,{goalId,history:true}).items.map(row=>row.occurrence?.id)
  expect(history).toEqual(op==='goal.archive'?[today.id,initial.id]:[today.id])
})

it('settles a bedtime target only from sleep evidence for that night',()=>{
  const text='每天 23:00 前睡觉'
  chat('bedtime_plan',text)
  expect(change('bedtime_plan',[{op:'task.create',content:'23:00 前入睡',
    daily_sleep:{before:'23:00',evidence:text},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待睡眠汇总'}} ]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,inbox=createInbox(db)
  expect(task.trigger).toBeUndefined()
  expect(task.occurrence?.arrangement.prepare_at).toBe('2026-11-27T10:00:00.000Z')
  vi.setSystemTime(new Date('2026-11-27T14:00Z'))
  const night=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  expect(night).toMatchObject({result:'pending',sleep:{before:'23:00'}})
  expect(inbox.acceptEvent(action(task.id,night.id,1,'manual_sleep'),who)).toMatchObject({status:'rejected',reason:'task_completion_requires_data'})
  const legacy={schema_version:'1',event_id:'legacy_manual_sleep',event_type:'along.message',kind:'task.completed',
    goal_id:goalId,task_id:task.id,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind:'task.completed',task_id:task.id}}
  expect(inbox.acceptEvent(legacy,who)).toMatchObject({status:'rejected',reason:'task_completion_requires_data'})
  const observe=(eventId:string,at:string,asleep:string,segments?:number,wake='2026-11-27T22:20:00Z')=>{
    vi.setSystemTime(new Date(at))
    const minutes=Math.floor((Date.parse(wake)-Date.parse(asleep))/60_000)
    return inbox.acceptEvent({schema_version:'1',event_id:eventId,event_type:'along.health_summary_updated',occurred_at:at,timezone:'Asia/Shanghai',
      payload:{event_type:'along.health_summary_updated',summaries:[{type:'sleep',unit:'min',statistic:'night_sum',availability:'ok',
        value:minutes,metric_version:at,summarizer_version:'along-health-v1',timezone:'Asia/Shanghai',
        window:{start:'2026-11-27T10:00:00Z',end:'2026-11-28T10:00:00Z'},
        context:{windowDays:7,daysWithData:1,averageThroughAt:'2026-11-27T10:00:00Z',latestWindowOpen:Date.parse(at)<Date.parse('2026-11-28T10:00:00Z'),
          latestNightMinutes:minutes,...(segments===undefined?{}:{latestAsleepSegmentCount:segments}),latestSleepStartAt:asleep,latestWakeAt:wake}}]}},who)
  }
  expect(observe('fragmented','2026-11-27T23:00:00Z','2026-11-27T14:40:00Z',2).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,night.id)?.result).toBe('pending')
  expect(observe('night_on_time','2026-11-28T00:00:00Z','2026-11-27T14:40:00Z',1).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,night.id)).toMatchObject({result:'completed',actionEventId:'night_on_time'})
  expect(completionNotices()).toHaveLength(1)
  expect(observe('sleep_without_segments','2026-11-28T01:00:00Z','2026-11-27T15:20:00Z').status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,night.id)).toMatchObject({result:'completed',actionEventId:'night_on_time'})
  expect(observe('night_late','2026-11-28T10:05:00Z','2026-11-27T15:20:00Z',1).status).toBe('accepted')
  expect(db.listTasks(who.userId,{goalId,history:true}).items[0]?.occurrence).toMatchObject({id:night.id,result:'unconfirmed',actionEventId:'night_late'})
  expect(db.goalDetail(who.userId,goalId).tasks[0]?.occurrence).toMatchObject({result:'pending'})
  expect(observe('short_nap','2026-11-28T10:30:00Z','2026-11-28T01:00:00Z',1,'2026-11-28T01:05:00Z').status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,night.id)?.result).toBe('pending')
  chat('cancel_bedtime','取消这条入睡目标。')
  expect(change('cancel_bedtime',[{op:'task.cancel',task_id:task.id,base_revision:task.currentRevision}]).status).toBe('applied')
  expect(observe('late_after_cancel','2026-11-28T10:50:00Z','2026-11-27T15:20:00Z',1).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,night.id)?.result).toBe('pending')
  expect(db.listTasks(who.userId,{goalId,history:true}).items).toHaveLength(0)
})

it('replaces a manual bedtime plan only through a current explicit chat and keeps the old task revision',()=>{
  const task=db.insertTask({...who,goalId,content:'每日 23:00 前睡觉',scheduledAt:'2026-11-27T14:30:00Z'})
  const oldRevision=db.appendTaskRevision({...who,taskId:task.id,status:'open'})
  const bedtime={op:'task.create',content:'23:00 前入睡',daily_sleep:{before:'23:00',evidence:'每天 23:00 前睡觉'},
    trigger:{actor:'user',kind:'waiting',capability:'reminder',resume:'user_input',reason:'等待睡眠汇总'}} satisfies ChangeSetOp
  chat('sleep_hypothetical','如果每天 23:00 前睡觉会怎样？')
  expect(change('sleep_hypothetical',[bedtime])).toMatchObject({status:'invalid',reason:'daily_sleep_requires_current_mandate'})
  expect(db.getTask(who.userId,task.id)?.status).toBe('open')
  chat('sleep_instruction','每天 23:00 前睡觉，用 Apple 健康判定。')
  expect(change('sleep_instruction',[{op:'task.cancel',task_id:task.id,base_revision:oldRevision},bedtime]).status).toBe('applied')
  expect(db.getTask(who.userId,task.id)?.status).toBe('cancelled')
  expect(db.goalDetail(who.userId,goalId).tasks.find(item=>item.status==='open')?.occurrence?.sleep?.before).toBe('23:00')
})

it('keeps a sleep cutoff on its local clock through a daylight-saving change',()=>{
  const zone='America/New_York'
  const [start,end]=civilDayBounds('2026-03-08T00:00:00Z',zone,18)
  expect([start,end]).toEqual(['2026-03-07T23:00:00.000Z','2026-03-08T22:00:00.000Z'])
  expect(civilMinutesAfter(start,zone,9*60+30)).toBe('2026-03-08T07:30:00.000Z')
})

it('persists all selected health metric events independently of task rules',()=>{
  const at=new Date().toISOString()
  const metrics=[
    ['steps','count','sum',5000],['workout','min','sum',40],['active_energy','kcal','sum',500],
    ['weight','kg','latest',70],['resting_heart_rate','bpm','latest',58],['wrist_temperature','degC','latest',36],['sleep','min','night_sum',450],
  ] as const
  const event={schema_version:'1',event_id:'all_health_metrics',event_type:'along.health_summary_updated',occurred_at:at,timezone:'Asia/Shanghai',
    payload:{event_type:'along.health_summary_updated',summaries:metrics.map(([type,unit,statistic,value])=>({
      type,unit,statistic,value,availability:'ok',metric_version:at,timezone:'Asia/Shanghai',summarizer_version:'along-health-v1',
      window:{start:'2026-11-27T00:00:00Z',end:statistic==='latest'?'2026-11-27T00:00:00Z':'2026-11-27T12:00:00Z'}
    }))}}
  const inbox=createInbox(db)
  expect(inbox.acceptEvent(event,who).status).toBe('accepted')
  expect(inbox.acceptEvent(event,who).status).toBe('duplicate')
  expect(db.latestHealthSummaries(who.userId).map(({type,value})=>[type,value]).sort())
    .toEqual(metrics.map(([type,,,value])=>[type,value]).sort())
})

const dataCases = [
  ['steps','今天走满 8,000 步','at_least',8000,'count','sum',8100,'8100 步'],
  ['workout','今天健身至少 30 分钟','at_least',30,'min','sum',50,'35 分钟'],
  ['active_energy','今天活动消耗至少 400 千卡','at_least',400,'kcal','sum',420,'420 千卡'],
  ['weight','今天记录体重','recorded',undefined,'kg','latest',69.5,'69.5 公斤'],
  ['weight','今天体重不超过 70 公斤','at_most',70,'kg','latest',69.5,'69.5 公斤'],
  ['resting_heart_rate','今天静息心率不超过 65 次/分','at_most',65,'bpm','latest',60,'60 次/分'],
  ['wrist_temperature','今天手腕温度不超过 37°C','at_most',37,'degC','latest',36.2,'36.2 °C'],
  ['sleep','今天睡眠至少 7 小时','at_least',420,'min','night_sum',445,'445 分钟'],
] as const

it.each(dataCases)('settles the %s task from its own authorized evidence (%s)',(metric,evidence,comparison,target,unit,statistic,value,observation)=>{
  const captured=new Date().toISOString(),zone='Asia/Shanghai'
  chat('health_rule_plan',evidence)
  expect(change('health_rule_plan',[{op:'task.create',content:evidence,
    health_rule:{metric,repeat:'once',comparison,target,evidence},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待健康汇总'}}]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,o=task.occurrence!,inbox=createInbox(db)
  expect(o).toMatchObject({result:'pending',health:{endAt:expect.any(String)}})
  expect(task.trigger).toBeUndefined()
  expect(inbox.acceptEvent(action(task.id,o.id,1,'manual_metric'),who)).toMatchObject({status:'rejected',reason:'task_completion_requires_data'})
  const observed='2026-11-27T02:00:00Z'
  const window=statistic==='latest'?{start:observed,end:observed}:metric==='workout'
    ?{start:'2026-11-22T16:00:00Z',end:'2026-11-29T16:00:00Z'}
    :{start:o.arrangement.prepare_at,end:o.health!.endAt}
  const summary={type:metric,unit,statistic,availability:'ok',value,timezone:zone,
    summarizer_version:'along-health-v1',metric_version:captured,window,
    ...(metric==='workout'?{context:{windowDays:28,weekStartAt:window.start,todayMinutes:35,todayCount:1,yesterdayMinutes:15,latestWorkoutAt:observed,patterns:[]}}:{})}
  const event={schema_version:'1',event_id:'metric_result',event_type:'along.health_summary_updated',occurred_at:captured,timezone:zone,
    payload:{event_type:'along.health_summary_updated',summaries:[summary]}}
  expect(inbox.acceptEvent(event,{userId:'u_other',deviceId:'d_other'}).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,o.id)?.result).toBe('pending')
  expect(inbox.acceptEvent(event,who).status).toBe('accepted')
  expect(inbox.acceptEvent(event,who).status).toBe('duplicate')
  expect(completionNotices()).toHaveLength(1)
  expect(db.occurrences.byId(who.userId,task.id,o.id)).toMatchObject({result:'completed',health:{observation},actionEventId:'metric_result',revision:2})
})

it('uses the measurement timestamp and the newest reading of the matching day, not delivery order',()=>{
  chat('weight_rule','每天体重不超过 70 公斤')
  expect(change('weight_rule',[{op:'task.create',content:'体重达标',health_rule:{metric:'weight',repeat:'daily',comparison:'at_most',
    target:70,evidence:'每天体重不超过 70 公斤'},trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待体重'}}]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,id=task.occurrence!.id,inbox=createInbox(db)
  function record(eventId:string,time:string,value:number) {
    const at=new Date().toISOString()
    return inbox.acceptEvent({schema_version:'1',event_id:eventId,event_type:'along.health_summary_updated',occurred_at:at,timezone:'Asia/Shanghai',
      payload:{event_type:'along.health_summary_updated',summaries:[{type:'weight',unit:'kg',statistic:'latest',availability:'ok',
        value,timezone:'Asia/Shanghai',summarizer_version:'along-health-v1',metric_version:at,window:{start:time,end:time}}]}},who)
  }
  expect(record('yesterday','2026-11-26T10:00:00Z',69).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,id)?.result).toBe('pending')
  expect(record('morning_latest','2026-11-27T02:30:00Z',71).status).toBe('accepted')
  expect(record('late_older','2026-11-27T02:00:00Z',69).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,id)).toMatchObject({result:'unconfirmed',health:{observation:'71 公斤'},actionEventId:'morning_latest'})
})
it('waits for a closed energy window before marking a cumulative target missed',()=>{
  const evidence='每天活动消耗至少 500 千卡',zone='Asia/Shanghai'
  chat('energy_rule',evidence)
  expect(change('energy_rule',[{op:'task.create',content:'活动消耗',health_rule:{metric:'active_energy',repeat:'daily',comparison:'at_least',target:500,evidence},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待活动消耗汇总'}}]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,o=task.occurrence!,inbox=createInbox(db)
  function sum(eventId:string,value:number) {
    const at=new Date().toISOString()
    return inbox.acceptEvent({schema_version:'1',event_id:eventId,event_type:'along.health_summary_updated',occurred_at:at,timezone:zone,
      payload:{event_type:'along.health_summary_updated',summaries:[{type:'active_energy',unit:'kcal',statistic:'sum',availability:'ok',
        value,metric_version:at,timezone:zone,summarizer_version:'along-health-v1',window:{start:o.arrangement.prepare_at,end:o.health!.endAt}}]}},who)
  }
  expect(sum('energy_partial',333).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,o.id)).toMatchObject({result:'pending',health:{observation:'333 千卡'}})
  vi.setSystemTime(new Date('2026-11-28T02:00:00Z'))
  expect(sum('energy_closed',412).status).toBe('accepted')
  expect(db.listTasks(who.userId,{goalId,history:true}).items[0]?.occurrence).toMatchObject({id:o.id,result:'unconfirmed',actionEventId:'energy_closed'})
  expect(db.goalDetail(who.userId,goalId).tasks[0]?.occurrence).toMatchObject({result:'pending'})
})

it('rejects an aggregate workout rule for a named activity and an unsupported threshold',()=>{
  const workout='每天跑步至少 30 分钟'
  chat('running_rule',workout)
  expect(change('running_rule',[{op:'task.create',content:workout,health_rule:{metric:'workout',repeat:'daily',comparison:'at_least',target:30,evidence:workout},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待健身记录'}}]).status).toBe('invalid')
  const weight='今天体重不超过 70 公斤'
  chat('mismatched_weight_rule',weight)
  expect(change('mismatched_weight_rule',[{op:'task.create',content:weight,health_rule:{metric:'weight',repeat:'once',comparison:'at_most',target:75,evidence:weight},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待体重'}}]).status).toBe('invalid')
  expect(db.goalDetail(who.userId,goalId).tasks).toHaveLength(0)
})

it('corrects an exact historical action while retaining the next week and rejecting an old click',()=>{
  const t=weekly(),o=t.occurrence!,inbox=createInbox(db)
  const first=action(t.id,o.id,1,'skip_button','task.ignored')
  expect(inbox.acceptEvent(first,who).status).toBe('accepted')
  const undo={op:'task.occurrence_action' as const,task_id:t.id,base_revision:t.currentRevision,occurrence_id:o.id,
    expected_revision:2,action:'undo' as const,original_event_id:'skip_button',evidence:'刚才误点忽略了'}
  chat('undo_skip',undo.evidence)
  expect(change('undo_skip',[undo]).status).toBe('applied')
  expect(db.occurrences.byId(who.userId,t.id,o.id)).toMatchObject({result:'pending',revision:3})
  expect(change('undo_skip',[undo])).toMatchObject({reused:true})
  expect(inbox.acceptEvent({...first,event_id:'late_click'},who).status).toBe('rejected')
  chat('skip_chat','这周不去了')
  expect(change('skip_chat',[{...undo,original_event_id:undefined,expected_revision:3,action:'skip',evidence:'这周不去了'}]).status).toBe('applied')
  expect(db.occurrences.byId(who.userId,t.id,o.id)).toMatchObject({result:'skipped',actionEventId:'skip_chat'})
  expect(db.getTask(who.userId,t.id)?.occurrence?.id).toBe(t.additionalOccurrences![0]!.id)
})

it('schedules weekly reminder instances on their own clock and withdraws only the skipped instance',()=>{
  const text='每周六徒步，每周六八点提醒我徒步'
  chat('schedule',text)
  const remind_at='2026-11-28T08:00:00+08:00'
  expect(change('schedule',[{op:'task.create',content:'周六徒步',weekly_activity:{evidence:'每周六徒步',action:'徒步',
    reminder:{state:'scheduled',source:'user',action:'徒步',explanation:'按指定时间提醒',evidence:'每周六八点提醒我徒步'}},
    arrangement:{...arrangement,remind_at},trigger:{actor:'user',kind:'waiting',capability:'reminder',resume:'user_input',reason:'等待完成'}}]).status).toBe('applied')
  const t=db.goalDetail(who.userId,goalId).tasks[0]!,o=t.occurrence!
  expect(db.occurrences.dueReminders('2026-11-28T00:01:00.000Z')).toHaveLength(1)
  expect(createInbox(db).acceptEvent(action(t.id,o.id,1,'skip','task.ignored'),who).status).toBe('accepted')
  expect(db.occurrences.dueReminders('2026-11-28T00:01:00.000Z')).toHaveLength(0)
  expect(db.occurrences.dueReminders('2026-12-05T00:01:00.000Z')).toHaveLength(1)
})

function research() {
  const task=db.insertTask({...who,goalId,content:'查询路线'})
  db.triggers.put(task,{actor:'agent',kind:'immediate',capability:'research'},db.inputVersion(goalId))
  return task
}
function verified(title='湖边 B 线') {
  const scope={userId:who.userId,goalId,ticketId:'synthetic_research'}
  const source=db.research.save(scope,{title:'路线介绍',url:'https://example.org/route',purpose:'route',fetched:true,content:'开放步道有湖边段。'})
  return recommendation(db.research,scope,{kind:'general',title:'路线选择',summary:'请选择路线',constraints:[],nextStep:'准备出发',
    options:[{id:'lake',title,reason:'有开放步道',conditions:[],unknowns:[],checks:[],
      facts:[{label:'路线',value:'湖边步道',evidence:[{sourceId:source.id,quote:'开放步道有湖边段'}]}]}]})
}
function choose(task:string,suggestion:string,version:number,id:string,accept=true) {
  const kind=accept?'suggestion.accepted':'suggestion.ignored'
  return {schema_version:'1',event_id:id,event_type:'along.message',kind,goal_id:goalId,task_id:task,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind,task_id:task,suggestion_id:suggestion,suggestion_version:version,...(accept?{option_id:'lake'}:{})}}
}
function note(task:string,event:string,text:string) {
  return createInbox(db).acceptEvent({schema_version:'1',event_id:event,event_type:'along.message',kind:'task.feedback',
    occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.message',kind:'task.feedback',task_id:task,note:text}},who)
}
function alternative(task:ReturnType<typeof plan>,event:string,bound={userId:who.userId,allowedGoalId:goalId}) {
  const tool=alongTools({service:{alongStore:db,commitChangeSet:createChangeSetModule(db).commitChangeSet},
    scopeFor:()=>({...bound,triggerEventId:event})},'feedback_isolated').find(t=>t.name==='along_feedback_alternative')!
  return tool.execute({task_id:task.id,occurrence_id:task.occurrence!.id,revision:task.occurrence!.revision,
    input_version:db.inputVersion(goalId),title:'室内拉伸',detail:'在原时段做室内拉伸'},new AbortController().signal)
}
it('offers one reversible alternative for this activity after an explicit note, even with only payload task scope',async()=>{
  const task=plan(),original=task.occurrence!
  expect(note(task.id,'rain','这次因为下雨，不能去徒步了').status).toBe('accepted')
  expect(db.findInboxEvent(who.userId,'rain')).toMatchObject({goalId,taskId:task.id})
  const offered=await alternative(task,'rain') as {status:string,id:string,version:number}
  expect(offered.status).toBe('suggested')
  expect(await alternative(task,'rain')).toMatchObject({status:'unchanged'})
  db.close();db=new AlongStore(join(dir,'along.sqlite'))
  const card=db.goalDetail(who.userId,goalId).suggestions![0]!
  expect(card).toMatchObject({sourceTaskId:task.id,options:[{id:'alternative',title:'室内拉伸'}]})
  expect(db.getTask(who.userId,task.id)?.occurrence).toEqual(original)
  const accept=choose(task.id,card.id,card.version,'use_alternative')
  expect(createInbox(db).acceptEvent({...accept,payload:{...accept.payload,option_id:'alternative'}},who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:original.id,revision:2,result:'pending',
    arrangement:{title:'室内拉伸',scheduled_at:original.arrangement.scheduled_at}})
  expect(db.goalDetail(who.userId,goalId).tasks).toHaveLength(1)
  chat('undo_substitute','误点了刚才的建议，请撤销')
  expect(change('undo_substitute',[{op:'suggestion.undo',suggestion_id:card.id,suggestion_version:card.version,
    original_event_id:'use_alternative',evidence:'误点了刚才的建议'}]).status).toBe('applied')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:original.id,arrangement:original.arrangement})
})
it('binds a direct report to its own goal, rechecks a changed cause before click, and keeps background sync silent',async()=>{
  const task=plan()
  chat('direct_rain','这次因下雨不去，换个室内活动')
  const result=await alternative(task,'direct_rain') as {id:string,version:number}
  expect(result).toMatchObject({version:1})
  expect(await alternative(task,'direct_rain',{userId:'foreign',allowedGoalId:goalId})).toMatchObject({status:'quiet'})
  expect(await alternative(task,'direct_rain',{userId:who.userId,allowedGoalId:'other'})).toMatchObject({status:'quiet'})
  expect(note(task.id,'cleared','不用换了，按原计划').status).toBe('accepted')
  const click=choose(task.id,result.id,result.version,'late')
  expect(createInbox(db).acceptEvent({...click,payload:{...click.payload,option_id:'alternative'}},who).status).toBe('rejected')
  expect(db.goalDetail(who.userId,goalId).suggestions).toEqual([])
  const sync=db.syncPage(who.userId,0,100).items
  expect(sync.filter(i=>(i.payload as {notification?:unknown}).notification)).toEqual([])
  expect(sync.filter(i=>i.kind==='message')).toHaveLength(2) // original instruction and direct user report
  const cursor=sync.at(-1)!.seq
  expect(await alternative(task,'direct_rain')).toMatchObject({status:'quiet'})
  expect(db.syncPage(who.userId,cursor,100).items).toEqual([])
})
it('accepts a morning report before preparation and does not attach an earlier report to an activity created later',async()=>{
  vi.setSystemTime(new Date('2026-11-28T00:00:00Z'))
  chat('early','今天下雨，午后的徒步不能去了')
  const task=db.insertTask({...who,goalId,content:'午后徒步'})
  db.triggers.put(task,{actor:'user',kind:'waiting',capability:'reminder',resume:'user_input',reason:'等待活动'},db.inputVersion(goalId))
  db.occurrences.planOnce(who.userId,task.id,{title:'午后徒步',detail:'到公园走一圈',prepare_at:'2026-11-28T13:00:00+08:00',
    scheduled_at:'2026-11-28T14:00:00+08:00',action_at:'2026-11-28T14:00:00+08:00',action_until:'2026-11-28T15:00:00+08:00'},'Asia/Shanghai')
  const current=db.getTask(who.userId,task.id)!
  expect(await alternative(current,'early')).toMatchObject({status:'quiet'})
  chat('morning','今天下雨，午后的徒步不能去了，原时段改室内吧')
  expect(await alternative(current,'morning')).toMatchObject({status:'suggested'})
  const card=db.goalDetail(who.userId,goalId).suggestions![0]!
  expect(card).toMatchObject({sourceTaskId:task.id,scheduledAt:current.occurrence!.arrangement.scheduled_at,timezone:'Asia/Shanghai'})
  expect(card).not.toHaveProperty('occurrenceId') // existing before-preparation actionable card wire contract
  const accept=choose(task.id,card.id,card.version,'early_accept')
  expect(createInbox(db).acceptEvent({...accept,payload:{...accept.payload,option_id:'alternative'}},who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:current.occurrence!.id,arrangement:{title:'室内拉伸',
    scheduled_at:current.occurrence!.arrangement.scheduled_at}})
})
it('reports the actual activity as unknown after a confirmation window expires without user evidence',async()=>{
  const task=plan()
  vi.setSystemTime(new Date('2026-11-29T04:00:00Z'))
  db.refreshOccurrenceDeadlines(who.userId,new Date().toISOString())
  const list=alongTools({service:{alongStore:db,commitChangeSet:createChangeSetModule(db).commitChangeSet},
    scopeFor:()=>({userId:who.userId,allowedGoalId:goalId})},'read_history').find(t=>t.name==='along_task_list')!
  expect(await list.execute({history:true},new AbortController().signal)).toMatchObject({tasks:[
    {task_id:task.id,occurrence:{id:task.occurrence!.id,result:'unconfirmed',activity_performed:'unknown'}}]})
})
it('keeps silent on a corrected note, a declined fallback, a completion and absent feedback',async()=>{
  const task=plan(),inbox=createInbox(db)
  expect(await alternative(task,'unknown')).toMatchObject({status:'quiet'})
  note(task.id,'rain','下雨这次没法去徒步')
  const {id,version}=await alternative(task,'rain') as {id:string,version:number}
  expect(inbox.acceptEvent(choose(task.id,id,version,'no_alternative',false),who).status).toBe('accepted')
  note(task.id,'rain_again','下雨这次没法去徒步')
  expect(await alternative(task,'rain_again')).toMatchObject({status:'unchanged'})
  note(task.id,'explained_again','这次雨太大，去不了')
  expect(await alternative(task,'explained_again')).toMatchObject({status:'unchanged'})
  note(task.id,'fixed','雨停了，原计划照常')
  expect(await alternative(task,'fixed')).toMatchObject({status:'quiet'})
  expect(await alternative(task,'rain')).toMatchObject({status:'quiet'})
  const old=choose(task.id,id,version,'old_choice')
  expect(inbox.acceptEvent({...old,payload:{...old.payload,option_id:'alternative'}},who).status).toBe('rejected')
  vi.setSystemTime(new Date('2026-11-28T02:00:00Z'))
  expect(inbox.acceptEvent(action(task.id,task.occurrence!.id,1,'completed'),who).status).toBe('accepted')
  expect(await alternative(task,'rain')).toMatchObject({status:'quiet'})
  expect(db.goalDetail(who.userId,goalId).suggestions).toEqual([])
})
it('binds option decisions to verified versions, replays once, and reverses only the accepted route',()=>{
  const task=plan(),o=task.occurrence!,auto=research(),inbox=createInbox(db)
  const target={kind:'route' as const,task_id:task.id,occurrence_id:o.id,revision:o.revision}
  const publish=(ev:string,title?:string)=>db.atomic(()=>db.suggestions.publish(db,who.userId,goalId,auto.id,ev,verified(title),target))
  publish('verified1')
  const query=()=>db.goalDetail(who.userId,goalId).suggestions!
  const s=query()[0]!
  expect(s.options).toMatchObject([{id:'lake',title:'湖边 B 线'}])
  expect(inbox.acceptEvent(choose(auto.id,s.id,1,'ignore',false),who).status).toBe('accepted')
  publish('verified2')
  expect(query()).toEqual([])
  const regenerated=verified()
  regenerated.options[0]!.id='new_generated_id'
  const declined=db.suggestions.publish(db,who.userId,goalId,auto.id,'regenerated',regenerated,target)
  expect(declined).toEqual(['new_generated_id'])
  expect(actionableRecommendation(regenerated,[declined])).toMatchObject({status:'unavailable',options:[]})
  expect(regenerated.options[0]?.status).toBe('recommended') // persisted research authority is independent
  expect(query()).toEqual([])
  publish('verified3','海边 C 线')
  expect(query()[0]?.version).toBe(2)
  expect(inbox.acceptEvent(choose(auto.id,s.id,1,'stale'),who).status).toBe('rejected')
  const event=choose(auto.id,s.id,2,'choose_C')
  expect(inbox.acceptEvent(event,who).status).toBe('accepted')
  expect(inbox.acceptEvent(event,who).status).toBe('duplicate')
  expect(inbox.acceptEvent({...event,event_id:'double_click'},who).status).toBe('duplicate')
  expect(db.getDelivery('along:u_test:double_click')).toBeUndefined()
  db.close();db=new AlongStore(join(dir,'along.sqlite'))
  expect(db.occurrences.byId(who.userId,task.id,o.id)).toMatchObject({revision:2,result:'pending',arrangement:{route:'海边 C 线'}})
  chat('undo_choice','误点了刚才的路线建议，撤销')
  expect(change('undo_choice',[{op:'suggestion.undo',suggestion_id:s.id,suggestion_version:2,original_event_id:'choose_C',evidence:'误点了刚才的路线建议'}]).status).toBe('applied')
  expect(db.occurrences.byId(who.userId,task.id,o.id)?.arrangement.route).toBeUndefined()
  expect(query()[0]).toMatchObject({id:s.id,version:3})
  vi.setSystemTime(new Date(Date.parse(query()[0]!.expiresAt)+1))
  expect(createInbox(db).acceptEvent(choose(auto.id,s.id,3,'expired'),who).status).toBe('rejected')
  expect(query()).toHaveLength(0)
})
it('applies a delegated route, preserves an explicit route, and creates an extra activity only on acceptance',()=>{
  chat('delegate','每周六徒步，每周帮我选路线，这次已选 A 线')
  expect(change('delegate',[{op:'task.create',content:'徒步',route_delegation:'帮我选路线',weekly_activity:{evidence:'每周六徒步',action:'徒步'},
    arrangement:{...arrangement,route:'已选 A 线'},trigger:{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待反馈'}}]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,first=task.occurrence!,second=task.additionalOccurrences![0]!,auto=research(),rec=verified()
  for(const [i,o] of [first,second].entries()) db.atomic(()=>db.suggestions.publish(db,who.userId,goalId,auto.id,'run'+i,rec,{kind:'route',
    task_id:task.id,occurrence_id:o.id,revision:o.revision}))
  expect(db.occurrences.byId(who.userId,task.id,first.id)?.arrangement.route).toBe('已选 A 线')
  expect(db.occurrences.byId(who.userId,task.id,second.id)).toMatchObject({result:'pending',arrangement:{route:'湖边 B 线'}})
  const target={kind:'create' as const,timezone:'Asia/Shanghai',action_key:'tickets',arrangement:{...arrangement,title:'订票'}}
  db.suggestions.publish(db,who.userId,goalId,auto.id,'followup_tickets',rec,target)
  expect(db.listTasks(who.userId,{goalId}).items).toHaveLength(2)
  const choice=db.goalDetail(who.userId,goalId).suggestions!.find(s=>'title' in s && s.title==='订票')!
  expect(createInbox(db).acceptEvent(choose(auto.id,choice.id,1,'book'),who).status).toBe('accepted')
  expect(createInbox(db).acceptEvent(choose(auto.id,choice.id,1,'book_again'),who).status).toBe('duplicate')
  expect(db.listTasks(who.userId,{goalId}).items.filter(t=>t.content==='订票')).toHaveLength(1)
})
it('updates linked progress once and retracts it when the original event is corrected',()=>{
  const t=weekly(),o=t.occurrence!,target='g_training',text='把周末徒步的这一次完成计入训练进度'
  db.insertGoal({...who,goalId:target,domain:'custom'});db.appendGoalRevision({...who,goalId:target,title:'训练进度',status:'active'});db.ensureInputVersion(who.userId,target)
  const inbox=createInbox(db)
  expect(inbox.acceptEvent({event_id:'link_chat',schema_version:'1',goal_id:target,event_type:'along.user_message',occurred_at:new Date().toISOString(),
    timezone:o.timezone,payload:{event_type:'along.user_message',text}},who).status).toBe('accepted')
  expect(db.links.namedSources(db,who.userId,target,'link_chat')).toEqual([expect.objectContaining({task_id:t.id,
    occurrences:expect.arrayContaining([expect.objectContaining({id:o.id})])})])
  expect(db.links.namedSources(db,who.userId,target)).toEqual([])
  expect(createChangeSetModule(db).commitChangeSet({idempotency_key:'link',goal_id:target,base_revision:1,input_version:db.inputVersion(target),reason:'关联进度',
    ops:[{op:'goal.link_event',link:{evidence:text,source_task_id:t.id,source:{kind:'occurrence',id:o.id}}}]},{userId:who.userId,allowedGoalId:target,triggerEventId:'link_chat'}).status).toBe('applied')
  vi.setSystemTime(new Date('2026-11-28T01:15Z'))
  const completed=action(t.id,o.id,1,'completed')
  expect(inbox.acceptEvent(completed,who).status).toBe('accepted')
  expect(inbox.acceptEvent(completed,who).status).toBe('duplicate')
  expect(db.goalDetail(who.userId,target).linkedProgress).toEqual([expect.stringContaining('已完成')])
  chat('undo_link','点错了完成，请撤销')
  expect(change('undo_link',[{op:'task.occurrence_action',action:'undo',task_id:t.id,base_revision:t.currentRevision,
    occurrence_id:o.id,expected_revision:2,original_event_id:'completed',evidence:'点错了完成'}]).status).toBe('applied')
  expect(db.goalDetail(who.userId,target).linkedProgress).toEqual([])
  expect(db.occurrences.byId(who.userId,t.id,t.additionalOccurrences![0]!.id)?.revision).toBe(1)
})
it('reports a failed fetch on the bound card, persists the actual reason and clears it on recovery',()=>{
  const t=weekly(),o=t.occurrence!,auto=research(),now=new Date().toISOString(),scope={userId:who.userId,goalId,ticketId:'ticket'}
  db.issues.bind(auto.id,o.id,'weather')
  const request=db.research.claimRequest(scope,'fetch')!
  db.research.finishRequest(scope,request,'WEB_FETCH_TIMEOUT')
  db.issues.observe(db,who.userId,auto.id,'dispatch',scope.ticketId,now,'failed')
  const detail=db.goalDetail(who.userId,goalId)
  expect(detail.decisionIssues).toEqual([{occurrenceId:o.id,text:'天气待核实'}])
  expect(detail.tasks.find(task=>task.id===auto.id)?.lastFailure?.reason).toBe('读取网页超时')
  db.issues.recovered(db,who.userId,goalId,auto.id,now)
  expect(db.goalDetail(who.userId,goalId).decisionIssues).toEqual([])
  expect(db.taskExecution(who.userId,auto.id).failures).toEqual([{reason:'读取网页超时',at:now}])
})
it('uses local midnight over DST and keeps a one-day step target out of subsequent days',()=>{
  const [start,end]=civilDayBounds('2026-11-01T06:30:00Z','America/New_York')
  expect(Date.parse(end)-Date.parse(start)).toBe(25*3600000)
  chat('today','今天走满 8000 步')
  expect(change('today',[{op:'task.create',content:'今天的步数',daily_steps:{target:8000,evidence:'今天走满 8000 步',repeat:'once'},
    trigger:{actor:'user',kind:'waiting',capability:'reminder',resume:'user_input',reason:'等待步数'}}]).status).toBe('applied')
  const first=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  vi.setSystemTime(new Date('2026-12-01T03:00Z'))
  const task=db.goalDetail(who.userId,goalId).tasks[0]!
  expect(task.additionalOccurrences).toBeUndefined()
  expect(db.listTasks(who.userId,{goalId,history:true}).items.map(t=>t.occurrence?.id)).toEqual([first.id])
})

it('returns future display boundaries and includes active tasks outside the bounded history snapshot in notification inventory',()=>{
  const planned=plan()
  expect(db.displayClock(who.userId)).toMatchObject({nextBoundary:planned.occurrence!.arrangement.action_at})
  for(let i=0;i<205;i++) db.insertTask({...who,goalId,content:'任务 '+i})
  const inventory=db.notificationPlan(who.userId)
  expect(inventory.complete).toBe(true)
  expect(inventory.tasks).toHaveLength(206)
  expect(inventory.tasks.some(item=>item.id===planned.id)).toBe(true)
  expect(db.notificationPlan('another_user').tasks).toHaveLength(0)
})
it('reconciles the exact linked suggestion on ignore, restore, acceptance and expiry',()=>{
  const t=plan(),o=t.occurrence!,auto=research(),target='g_second',inbox=createInbox(db)
  db.suggestions.publish(db,who.userId,goalId,auto.id,'verified',verified(),{kind:'route',task_id:t.id,occurrence_id:o.id,revision:o.revision})
  const s=db.goalDetail(who.userId,goalId).suggestions![0]!
  db.insertGoal({...who,goalId:target,domain:'custom'});db.appendGoalRevision({...who,goalId:target,title:'训练',status:'active'});db.ensureInputVersion(who.userId,target)
  const text='关联这次查询路线的建议'
  expect(inbox.acceptEvent({schema_version:'1',goal_id:target,event_id:'link_s',event_type:'along.user_message',occurred_at:new Date().toISOString(),
    timezone:o.timezone,payload:{event_type:'along.user_message',text}},who).status).toBe('accepted')
  expect(db.links.authorize(db,who.userId,target,'link_s',{source_task_id:auto.id,source:{kind:'suggestion',id:s.id,version:1},evidence:text})).toBe(true)
  const notes=()=>db.goalDetail(who.userId,target).linkedProgress
  expect(notes()).toEqual(['查询路线 · 待选建议'])
  expect(inbox.acceptEvent(choose(auto.id,s.id,1,'ignore_link',false),who).status).toBe('accepted')
  expect(notes()).toEqual([])
  chat('undo_linked_s','误点了忽略')
  expect(change('undo_linked_s',[{op:'suggestion.undo',suggestion_id:s.id,suggestion_version:1,original_event_id:'ignore_link',evidence:'误点了忽略'}]).status).toBe('applied')
  expect(notes()).toEqual(['查询路线 · 待选建议'])
  expect(inbox.acceptEvent(choose(auto.id,s.id,2,'accept_link'),who).status).toBe('accepted')
  expect(notes()).toEqual(['查询路线 · 建议已接受'])
  chat('undo_accept','误点了接受')
  expect(change('undo_accept',[{op:'suggestion.undo',suggestion_id:s.id,suggestion_version:2,original_event_id:'accept_link',evidence:'误点了接受'}]).status).toBe('applied')
  expect(notes()).toEqual(['查询路线 · 待选建议'])
  vi.setSystemTime(Date.parse(s.expiresAt)+1)
  expect(notes()).toEqual([])
})

it('retries a failed linked move and reapplies it after undo without overwriting a later independent edit',()=>{
  const t=plan(),o=t.occurrence!,goal='g_training',inbox=createInbox(db)
  db.insertGoal({...who,goalId:goal,domain:'custom'});db.appendGoalRevision({...who,goalId:goal,title:'训练',status:'active'})
  db.ensureInputVersion(who.userId,goal)
  const dest=db.insertTask({...who,goalId:goal,content:'训练复盘'})
  db.occurrences.planOnce(who.userId,dest.id,arrangement,o.timezone)
  const item=db.getTask(who.userId,dest.id)!.occurrence!,text='把周六徒步完成联动训练复盘，改到 2026-11-29 09:00'
  expect(inbox.acceptEvent({schema_version:'1',goal_id:goal,event_id:'authorize_move',event_type:'along.user_message',occurred_at:new Date().toISOString(),
    timezone:o.timezone,payload:{event_type:'along.user_message',text}},who).status).toBe('accepted')
  const link={source_task_id:t.id,source:{kind:'occurrence' as const,id:o.id},move:{task_id:dest.id,occurrence_id:item.id,revision:1,scheduled_at:'2026-11-29T01:00:00.000Z'},evidence:text}
  expect(db.links.authorize(db,who.userId,goal,'authorize_move',{...link,move:{...link.move,scheduled_at:'2026-11-30T01:00:00.000Z'}})).toBe(false)
  expect(db.links.authorize(db,who.userId,goal,'authorize_move',link)).toBe(true)
  vi.setSystemTime(new Date('2026-11-28T01:05Z'))
  expect(inbox.acceptEvent(action(t.id,o.id,1,'one_done'),who).status).toBe('accepted')
  const spy=vi.spyOn(db.occurrences,'reschedule').mockImplementationOnce(()=>{throw Error('transient')})
  expect(db.goalDetail(who.userId,goal).linkedProgress).toEqual([])
  spy.mockRestore()
  const moved=()=>db.goalDetail(who.userId,goal).tasks[0]!.occurrence!
  expect(moved().arrangement.scheduled_at).toBe(link.move.scheduled_at)
  function undo(event:string,original:string) {
    chat(event,'误点了完成')
    const src=db.getTask(who.userId,t.id)!
    expect(change(event,[{op:'task.occurrence_action',task_id:t.id,base_revision:src.currentRevision,occurrence_id:o.id,
      expected_revision:src.occurrence!.revision,action:'undo',original_event_id:original,evidence:'误点了完成'}]).status).toBe('applied')
  }
  undo('undo_one','one_done')
  expect(moved().arrangement.scheduled_at).toBe(item.arrangement.scheduled_at)
  expect(inbox.acceptEvent(action(t.id,o.id,3,'two_done'),who).status).toBe('accepted')
  const second=moved()
  expect(second.arrangement.scheduled_at).toBe(link.move.scheduled_at)
  db.occurrences.reschedule(second,{...second.arrangement,title:'后来独立修改'},o.timezone)
  db.links.enqueue(who.userId,dest.id)
  expect(db.goalDetail(who.userId,goal).linkedProgress).toEqual(['关联安排已变更，请通过聊天确认改期。'])
  undo('undo_two','two_done')
  expect(moved().arrangement.title).toBe('后来独立修改')
})

it.each(['steps','health','sleep'] as const)('anchors delayed %s planning to the day of the accepted chat',kind=>{
  const text=kind==='steps'?'今天至少走 6000 步':kind==='health'?'今天活动消耗至少 400 千卡':'每天 23:00 前睡觉'
  vi.setSystemTime(new Date('2026-11-27T22:59:00+08:00'))
  chat('late_plan',text)
  vi.setSystemTime(new Date('2026-11-28T22:00:00+08:00'))
  const requirement=kind==='steps'?{daily_steps:{target:6000,repeat:'once' as const,evidence:text}}
    :kind==='health'?{health_rule:{metric:'active_energy' as const,repeat:'once' as const,comparison:'at_least' as const,target:400,evidence:text}}
    :{daily_sleep:{before:'23:00',evidence:text}}
  expect(change('late_plan',[{op:'task.create',content:text,...requirement,
    trigger:{actor:'user',kind:'waiting',capability:'reminder',resume:'user_input',reason:'等待健康汇总'}}]).status).toBe('applied')
  const prior=db.listTasks(who.userId,{goalId,history:true}).items
  const start=kind==='sleep'?'2026-11-27T10:00:00.000Z':'2026-11-26T16:00:00.000Z'
  expect(prior.map(t=>t.occurrence?.arrangement.prepare_at)).toContain(start)
})

it.each(['daily_steps','health_rule'] as const)('matches %s step evidence by the complete absolute day after a timezone change',field=>{
  const evidence='今天至少走 6000 步'
  chat('zone_plan',evidence)
  const rule=field==='daily_steps'?{daily_steps:{target:6000,repeat:'once' as const,evidence}}
    :{health_rule:{metric:'steps' as const,repeat:'once' as const,comparison:'at_least' as const,target:6000,evidence}}
  expect(change('zone_plan',[{op:'task.create',content:evidence,...rule,
    trigger:{actor:'user',kind:'waiting',capability:'reminder',resume:'user_input',reason:'等待步数'}}]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,o=task.occurrence!
  const observation=()=>db.occurrences.byId(who.userId,task.id,o.id)
  const stamp=new Date().toISOString(),inbox=createInbox(db)
  function send(id:string,timezone:string,start:string,end:string){
    const summary={type:'steps',unit:'count',statistic:'sum',availability:'ok',value:6500,metric_version:stamp,
      summarizer_version:'along-health-v1',timezone,window:{start,end}}
    return inbox.acceptEvent({schema_version:'1',event_id:id,event_type:'along.health_summary_updated',occurred_at:stamp,timezone,
      payload:{event_type:'along.health_summary_updated',summaries:[summary]}},who).status
  }
  const [start,end]=civilDayBounds(stamp,'Asia/Shanghai')
  const [otherStart,otherEnd]=civilDayBounds(stamp,'Asia/Tokyo')
  expect(send('overlap','Asia/Tokyo',otherStart,otherEnd)).toBe('accepted')
  expect(observation()?.result).toBe('pending')
  expect(send('same_window','Asia/Singapore',start,end)).toBe('accepted')
  expect(observation()).toMatchObject({result:'completed',actionEventId:'same_window',revision:2})
  expect(send('same_window','Asia/Singapore',start,end)).toBe('duplicate')
  expect(observation()?.revision).toBe(2)
})

const walkMandate='今天散步至少20分钟'
const walkPlan={title:'散步',detail:walkMandate,prepare_at:'2026-11-27T00:00:00+08:00',scheduled_at:'2026-11-27T12:00:00+08:00',
  action_at:'2026-11-27T00:00:00+08:00',action_until:'2026-11-28T00:00:00+08:00',walking_evidence:{evidence:walkMandate,minimum_minutes:20}}
const walkOp={op:'task.create' as const,content:walkMandate,arrangement:walkPlan,trigger:{actor:'user' as const,capability:'reminder' as const,kind:'immediate' as const}}
const walkStart='2026-11-27T02:00:00Z',walkEnd='2026-11-27T02:30:00Z'
function workoutEvent(eventId:string,activity:string,startAt=walkStart,endAt=walkEnd,durationMinutes=24) {
  const observed=new Date().toISOString()
  return {schema_version:'1',event_id:eventId,event_type:'along.health_summary_updated',occurred_at:observed,timezone:'Asia/Shanghai',
    payload:{event_type:'along.health_summary_updated',summaries:[{type:'workout',metric_version:observed,unit:'min',statistic:'sum',
      timezone:'Asia/Shanghai',availability:'ok',summarizer_version:'along-health-v1',value:120,window:{start:'2026-11-23T00:00:00+08:00',end:observed},
      context:{windowDays:28,weekStartAt:'2026-11-23T00:00:00+08:00',todayMinutes:120,todayCount:2,yesterdayMinutes:40,latestWorkoutAt:endAt,patterns:[],
        recentSessions:[{activity,startAt,endAt,durationMinutes,location:'unknown'}]}}]}}
}
it('keeps the walking evidence contract after an activity feedback and resolves only from qualifying workout data',async()=>{
  chat('request_walk',walkMandate)
  expect(change('request_walk',[walkOp]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,item=task.occurrence!
  expect(note(task.id,'rain','这次因为下雨不能去公园了').status).toBe('accepted')
  expect(await alternative(task,'rain')).toMatchObject({status:'quiet'})
  expect(db.goalDetail(who.userId,goalId).suggestions).toEqual([])
  const inbox=createInbox(db)
  expect(inbox.acceptEvent(workoutEvent('short_walk','walking',walkStart,walkEnd,8),who).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,item.id)).toEqual(item)
  expect(inbox.acceptEvent(workoutEvent('full_walk','walking'),who).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,item.id)).toMatchObject({id:item.id,result:'completed',
    completionSource:'health',arrangement:{walking_evidence:{minimum_minutes:20}}})
})
it('changes this weekly slot while preserving the following week and its clock',async()=>{
  const task=weekly(),current=task.occurrence!,next=task.additionalOccurrences![0]!
  note(task.id,'rain','这次因为下雨不能去徒步了')
  const card=await alternative(task,'rain') as {id:string,version:number}
  expect(card).toMatchObject({status:'suggested'})
  const accept=choose(task.id,card.id,card.version,'one_week_only')
  expect(createInbox(db).acceptEvent({...accept,payload:{...accept.payload,option_id:'alternative'}},who).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,task.id,current.id)).toMatchObject({id:current.id,arrangement:{title:'室内拉伸',
    scheduled_at:current.arrangement.scheduled_at}})
  expect(db.occurrences.byId(who.userId,task.id,next.id)).toEqual(next)
})
it.each(['before-plan','after-deadline','manual','ignored','revoked'] as const)('uses a matching authorized walking session for the task period (%s)',scenario=>{
  const inbox=createInbox(db),good=workoutEvent('verified_walk','walking')
  if(scenario==='before-plan'||scenario==='revoked')expect(inbox.acceptEvent(good,who).status).toBe('accepted')
  if(scenario==='revoked'){
    const revoked=workoutEvent('revoked_walk','walking')
    Object.assign(revoked.payload.summaries[0]!,{availability:'no_permission',value:null,context:undefined})
    expect(inbox.acceptEvent(revoked,who).status).toBe('accepted')
  }
  chat('request_walk',walkMandate)
  expect(change('request_walk',[walkOp]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,occ=task.occurrence!
  const current=()=>db.getTask(who.userId,task.id)!.occurrence!
  if(scenario==='revoked'){expect(current().result).toBe('pending');return}
  if(scenario!=='before-plan'){
    expect(inbox.acceptEvent(workoutEvent('cross_user','walking'),{userId:'u_other',deviceId:'d_other'}).status).toBe('accepted')
    for(const item of [workoutEvent('different_activity','running'),workoutEvent('too_short','walking',walkStart,walkEnd,19),
      workoutEvent('outside','walking','2026-11-26T02:00:00Z','2026-11-26T02:30:00Z')])expect(inbox.acceptEvent(item,who).status).toBe('accepted')
    expect(current().result).toBe('pending')
    if(scenario==='manual'||scenario==='ignored'){
      expect(inbox.acceptEvent(action(task.id,occ.id,occ.revision,'own_decision',scenario==='manual'?'task.completed':'task.ignored'),who).status).toBe('accepted')
      expect(inbox.acceptEvent(good,who).status).toBe('accepted')
      expect(current()).toMatchObject({id:occ.id,result:scenario==='manual'?'completed':'ignored',actionEventId:'own_decision'})
      expect(current().completionSource).toBeUndefined();return
    }
    vi.setSystemTime(new Date('2026-11-28T01:00:00Z'))
    expect(db.listTasks(who.userId,{goalId,history:true}).items[0]?.occurrence?.result).toBe('unconfirmed')
    expect(inbox.acceptEvent(good,who).status).toBe('accepted')
  }
  expect(inbox.acceptEvent(good,who).status).toBe('duplicate')
  expect(current()).toMatchObject({id:occ.id,result:'completed',completionSource:'health',actionEventId:'verified_walk'})
  expect(db.getTask(who.userId,task.id)?.status).toBe('done')
  expect(db.taskExecution(who.userId,task.id)).toMatchObject({count:1,records:[{executedAt:new Date(walkEnd).toISOString()}]})
})

it('finds one-time deadlines without a phone sync, preserves grace and open-ended work, and backfills the original period once',()=>{
  chat('manual_window','今天十点至十二点散步，午餐后还可确认。')
  const clock='2026-11-27T04:00:00.000Z'
  const create=(content:string,action_until?:string,confirm_until?:string):ChangeSetOp=>({op:'task.create',content,
    trigger:{actor:'user',capability:'reminder',kind:'immediate'},arrangement:{title:content,detail:content,
      prepare_at:walkPlan.prepare_at,action_at:walkStart,scheduled_at:walkStart,action_until,confirm_until}})
  expect(change('manual_window',[create('散步',clock),create('可晚点确认的散步',clock,'2026-11-27T06:00:00.000Z'),create('阅读')]).status).toBe('applied')
  expect(db.occurrences.dueUsers('2026-11-27T03:59:59.999Z')).not.toContain(who.userId)
  vi.setSystemTime(new Date(clock))
  expect(db.occurrences.dueUsers(clock)).toContain(who.userId)
  const cursor=db.workspaceSync(who.userId,0,100).items.at(-1)!.seq
  expect(db.occurrences.dueUsers(clock)).not.toContain(who.userId)
  db.refreshOccurrenceDeadlines(who.userId,clock)
  expect(db.workspaceSync(who.userId,cursor,100).items).toHaveLength(0)
  const historical=db.listTasks(who.userId,{goalId,history:true}).items
  expect(historical.map(t=>[t.content,t.occurrence?.result])).toEqual([['散步','unconfirmed']])
  const grace=db.goalDetail(who.userId,goalId).tasks.find(t=>t.content==='可晚点确认的散步')!
  expect(grace.occurrence?.result).toBe('pending')
  const inbox=createInbox(db)
  expect(inbox.acceptEvent(action(grace.id,grace.occurrence!.id,1,'confirmed_late'),who).status).toBe('accepted')
  const old=historical[0]!
  expect(inbox.acceptEvent(action(old.id,old.occurrence!.id,1,'stale_history'),who).status).toBe('rejected')
  const fact=action(old.id,old.occurrence!.id,old.occurrence!.revision,'backfill')
  expect(inbox.acceptEvent(fact,who).status).toBe('accepted')
  expect(inbox.acceptEvent(fact,who).status).toBe('duplicate')
  expect(db.goalDetail(who.userId,goalId).tasks.find(t=>t.content==='阅读')?.occurrence?.result).toBe('pending')
})

it('declines unsupported walking qualifiers, unquoted durations and widened activity windows',()=>{
  for(const [i,text] of ['今天散步至少20分钟去公园','今天散步至少40分钟','今天19:00至20:00散步至少20分钟','如果有空今天散步至少20分钟'].entries()){
    chat('walk_constraint_'+i,text)
    const arrangement={...walkPlan,walking_evidence:{evidence:text,minimum_minutes:20}}
    expect(change('walk_constraint_'+i,[{...walkOp,arrangement}]).status).toBe('invalid')
  }
})

it.each([
  ['今天散步 20 分钟，走完后帮我记一下','今天散步 20 分钟','散步 20 分钟'],
  ['请帮我安排今天散步 20 分钟','请帮我安排今天散步 20 分钟','完成今天的散步'],
  ['今天 09:00 到 11:00 步行至少 20 分钟。完成后帮我记录','今天 09:00 到 11:00 步行至少 20 分钟','步行20分钟'],
])('accepts a plain walking request with its natural card description: %s',(text,evidence,content)=>{
  chat('natural_walk',text)
  const clock=text.includes('09:00')?{action_at:'2026-11-27T09:00:00+08:00',action_until:'2026-11-27T11:00:00+08:00'}:{}
  expect(change('natural_walk',[{...walkOp,content,arrangement:{...walkPlan,...clock,title:'今日散步计划',
    detail:'在今天合适的时候出门走一走，走完后可以确认。',walking_evidence:{evidence,minimum_minutes:20}}}]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!
  expect(task.occurrence?.arrangement.detail).toContain('20 分钟')
  expect(createInbox(db).acceptEvent(workoutEvent('natural_summary','walking'),who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({result:'completed',completionSource:'health'})
})

it.each(['一起带妈妈去公园','沿河边走','全程 2 公里','仅限晚饭后','并跑步一会儿','不要自动记录'])(
  'retains manual confirmation when the quotation leaves out a constraint: %s',condition=>{
    const evidence='今天散步 20 分钟',text=evidence+'，'+condition
    chat('qualified_walk',text)
    expect(change('qualified_walk',[{...walkOp,arrangement:{...walkPlan,walking_evidence:{evidence,minimum_minutes:20}}}]).status).toBe('invalid')
    const {walking_evidence:rule,...manual}=walkPlan
    chat('manual_fallback',text)
    expect(change('manual_fallback',[{...walkOp,content:text,arrangement:{...manual,detail:text}}]).status).toBe('applied')
    const task=db.goalDetail(who.userId,goalId).tasks[0]!
    expect(createInbox(db).acceptEvent(workoutEvent('uncertain_summary','walking'),who).status).toBe('accepted')
    expect(db.getTask(who.userId,task.id)?.occurrence?.result).toBe('pending')
  })

it('uses the explicit weekly cutoff before rollover for background and read-side expiration',()=>{
  const cutoff='2026-12-05T15:00:00.000Z'
  chat('long_week','每周六徒步，允许在后一周的周六晚上十一点前完成。')
  expect(change('long_week',[{op:'task.create',content:'周六徒步',weekly_activity:{evidence:'每周六徒步',action:'徒步'},
    trigger:{actor:'user',capability:'reminder',kind:'waiting',resume:'user_input',reason:'等待这次完成'},
    arrangement:{...arrangement,confirm_until:undefined,action_until:cutoff}}]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,first=task.occurrence!,second=task.additionalOccurrences![0]!
  expect(first.rolloverAt).toBeUndefined()
  vi.setSystemTime(new Date(second.arrangement.prepare_at))
  db.refreshOccurrenceDeadlines(who.userId,new Date().toISOString())
  expect(db.occurrences.byId(who.userId,task.id,first.id)?.result).toBe('pending')
  expect(db.occurrences.dueUsers(cutoff)).toContain(who.userId)
  db.refreshOccurrenceDeadlines(who.userId,cutoff)
  expect(db.occurrences.byId(who.userId,task.id,first.id)?.result).toBe('unconfirmed')
})

it('anchors today to receipt and preserves a user correction across refreshed workout evidence',()=>{
  const inbox=createInbox(db),event='skewed_walk'
  expect(inbox.acceptEvent({schema_version:'1',event_id:event,event_type:'along.user_message',goal_id:goalId,
    occurred_at:'2026-11-26T02:00:00Z',timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text:walkMandate}},who).status).toBe('accepted')
  expect(change(event,[walkOp]).status).toBe('applied')
  expect(inbox.acceptEvent(workoutEvent('first_walk','walking'),who).status).toBe('accepted')
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,o=task.occurrence!
  expect(o).toMatchObject({result:'completed',completionSource:'health'})
  const evidence='这条运动记录弄错了，撤销散步完成'
  chat('correct_walk',evidence)
  expect(change('correct_walk',[{op:'task.occurrence_action',action:'undo',task_id:task.id,base_revision:task.currentRevision,
    occurrence_id:o.id,expected_revision:o.revision,original_event_id:'first_walk',evidence}]).status).toBe('applied')
  expect(inbox.acceptEvent(workoutEvent('refreshed_same_session','walking'),who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({id:o.id,result:'pending'})
  expect(db.taskExecution(who.userId,task.id).count).toBe(0)
  expect(inbox.acceptEvent(workoutEvent('separate_session','walking','2026-11-27T01:00:00Z','2026-11-27T01:30:00Z'),who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({result:'completed',actionEventId:'separate_session'})
})

it('keeps a linked route manual and rechecks its original walk only when the choice is corrected',()=>{
  const auto=research(),rec=verified(),inbox=createInbox(db)
  expect(()=>db.suggestions.publish(db,who.userId,goalId,auto.id,'background_walk',rec,{kind:'create',timezone:'Asia/Shanghai',
    action_key:'new_walk',arrangement:walkPlan})).toThrow('invalid_suggestion_arrangement')
  chat('walk_source',walkMandate)
  expect(change('walk_source',[walkOp]).status).toBe('applied')
  const task=db.goalDetail(who.userId,goalId).tasks.find(t=>t.id!==auto.id)!,occ=task.occurrence!
  db.suggestions.publish(db,who.userId,goalId,auto.id,'walking_route',rec,{kind:'route',task_id:task.id,occurrence_id:occ.id,revision:occ.revision})
  const s=db.goalDetail(who.userId,goalId).suggestions![0]!
  expect(inbox.acceptEvent(choose(auto.id,s.id,1,'accept_route'),who).status).toBe('accepted')
  expect(inbox.acceptEvent(workoutEvent('same_period_walk','walking'),who).status).toBe('accepted')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({result:'pending',arrangement:{route:'湖边 B 线'}})
  const evidence='误点了路线选择，撤销'
  chat('correct_route',evidence)
  expect(change('correct_route',[{op:'suggestion.undo',suggestion_id:s.id,suggestion_version:1,original_event_id:'accept_route',evidence}]).status).toBe('applied')
  expect(db.getTask(who.userId,task.id)?.occurrence).toMatchObject({result:'completed',completionSource:'health',actionEventId:'same_period_walk'})
})

function recurringWalk(actor:'user'|'agent'='agent',content='户外快走40分钟',quote='每天晚上提醒我户外快走',action='户外快走30分钟',message=quote) {
  chat('walk_schedule',message)
  const task=db.insertTask({...who,goalId,content,scheduledAt:'2026-11-27T19:00:00+08:00'})
  db.health.savePlan(task.id,{state:'scheduled',source:'agent',repeat:'daily',explanation:'每天晚上提醒'})
  db.health.setDaily(task.id,{eventId:'walk_schedule',zone:'Asia/Shanghai',wallTime:task.scheduledAt!,quote,action})
  db.triggers.put(task,{kind:'time',actor,capability:'reminder',notify_before:true},db.inputVersion(goalId))
  return task
}
function outdoorWalk(event:string,minutes=48,start='2026-11-27T01:00:00Z',end='2026-11-27T02:00:00Z') {
  const data=workoutEvent(event,'walking',start,end,minutes)
  data.payload.summaries[0]!.context.recentSessions[0]!.location='outdoor'
  return data
}
const completionNotices=()=>db.syncPage(who.userId,0,100).items.filter(i=>
  (i.payload as {notification?:{kind:string}}).notification?.kind==='task_completed')
it('daily walking evidence settles the activity before reminder and notifies once',()=>{
  const t=recurringWalk()
  const inbox=createInbox(db)
  db.goalDetail(who.userId,goalId)
  const event=outdoorWalk('walk_ok'),receipt=inbox.acceptEvent(event,who)
  const history=db.listTasks(who.userId,{goalId,history:true}).items
  expect(history.map(x=>x.occurrence?.result)).toEqual(['completed'])
  const today=history[0]!.occurrence!
  const reminders=[{goalId,taskId:t.id,occurrenceId:today.id}]
  expect(receipt).toMatchObject({status:'accepted',completed_reminders:reminders})
  expect(inbox.acceptEvent(event,who)).toMatchObject({status:'duplicate',completed_reminders:reminders})
  expect(inbox.acceptEvent(outdoorWalk('walk_ok',10),who)).toEqual({status:'conflict',event_id:'walk_ok'})
  expect(today).toMatchObject({completionSource:'health',reminderRepeat:'daily'})
  expect(db.occurrences.dueReminders('2026-11-27T11:00:01.000Z')).toHaveLength(0)
  expect(db.getTask(who.userId,t.id)).toMatchObject({status:'open',occurrence:{result:'pending',
    arrangement:{remind_at:'2026-11-28T11:00:00.000Z'}}})
  expect(inbox.acceptEvent(outdoorWalk('walk_replay'),who).status).toBe('accepted')
  expect(completionNotices()).toHaveLength(1)
  expect(completionNotices()[0]).toMatchObject({taskId:t.id,payload:{notification:{occurrence_id:today.id}}})
})
it('one-off walking receipt publishes a completion notice',()=>{
  chat('request_walk',walkMandate)
  expect(change('request_walk',[walkOp]).status).toBe('applied')
  expect(createInbox(db).acceptEvent(workoutEvent('full_walk','walking'),who).status).toBe('accepted')
  expect(db.goalDetail(who.userId,goalId).tasks[0]?.status).toBe('done')
  expect(completionNotices()).toHaveLength(1)
})

it('uses a real scheduled chat mandate, only a qualified outdoor session, and keeps the post-reminder day actionable',()=>{
  const text='每天19:00提醒我户外快走40分钟'
  chat('direct_walk',text)
  const result=change('direct_walk',[{op:'task.create',content:'户外快走40分钟',repeat:'daily',
    scheduled_at:'2026-11-27T19:00:00+08:00',trigger:{kind:'time',actor:'user',capability:'reminder'},
    reminder_plan:{state:'scheduled',source:'user',action:'户外快走',evidence:text,explanation:'每天晚上七点'}}])
  expect(result).toMatchObject({status:'applied'})
  const task=db.goalDetail(who.userId,goalId).tasks[0]!,day=task.occurrence!,inbox=createInbox(db)
  expect(day.walking).toMatchObject({target:40,outdoor:true})
  expect(inbox.acceptEvent(action(task.id,day.id,day.revision,'manual_walk'),who)).toMatchObject({status:'rejected',reason:'task_completion_requires_data'})
  for(const kind of ['short','unknown','indoor','cycling','other']) {
    const event=outdoorWalk('walk_'+kind,kind==='short'?39:40)
    const session=event.payload.summaries[0]!.context.recentSessions[0]!
    if(kind==='indoor'||kind==='unknown')session.location=kind
    if(kind==='cycling')session.activity=kind
    expect(inbox.acceptEvent(event,kind==='other'?{userId:'u_else',deviceId:'d_else'}:who).status).toBe('accepted')
    expect(db.occurrences.byId(who.userId,task.id,day.id)?.result).toBe('pending')
  }
  expect(completionNotices()).toHaveLength(0)
  vi.setSystemTime(new Date('2026-11-27T11:00:01Z'))
  const activation=new TaskActivation({store:db})
  activation.prepare()
  expect(activation.allowDue(db.assertTaskOwner(who.userId,task.id))).toBe(false)
  expect(db.occurrences.dueReminders(new Date().toISOString()).map(r=>r.id)).toEqual([day.id])
  vi.setSystemTime(new Date('2026-11-27T13:00:00Z'))
  expect(inbox.acceptEvent(outdoorWalk('evening_walk',40,'2026-11-27T11:31:00Z','2026-11-27T12:11:00Z'),who).status).toBe('accepted')
  expect(db.taskExecution(who.userId,task.id).count).toBe(1)
  expect(completionNotices()).toHaveLength(1)
  db.close();db=new AlongStore(join(dir,'along.sqlite'))
  expect(db.occurrences.byId(who.userId,task.id,day.id)).toMatchObject({result:'completed',walking:{minutes:40}})
  expect(db.getTask(who.userId,task.id)?.scheduledAt).toBe('2026-11-28T11:00:00.000Z')
  expect(completionNotices()).toHaveLength(1)
})

it('matches a recorded walk before a revised plan is projected and does not use the original target',()=>{
  const inbox=createInbox(db)
  expect(inbox.acceptEvent(outdoorWalk('before_plan',35),who).status).toBe('accepted')
  const t=recurringWalk('agent','户外快走40分钟\n不需预约、不需门票；走40分钟，穿运动鞋','户外快走没问题，室内的不算')
  const today=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  expect(today).toMatchObject({result:'pending',walking:{target:40}})
  expect(inbox.acceptEvent(outdoorWalk('later_walk',48),who).status).toBe('accepted')
  const item=db.workspaceSync(who.userId,0,100).items.find(i=>(i.payload as {notification?:unknown}).notification)
  expect(item).toMatchObject({taskId:t.id,payload:{changed_task:{occurrence:{id:today.id,walking:{minutes:48}}},
    snapshot:{tasks:[{trigger:{actor:'user'},additionalOccurrences:[{id:today.id,result:'completed'}]}]}}})
})
it('matches pre-existing data without a second health upload',()=>{
  expect(createInbox(db).acceptEvent(outdoorWalk('morning'),who).status).toBe('accepted')
  recurringWalk('user')
  db.goalDetail(who.userId,goalId)
  expect(completionNotices()).toHaveLength(1)
  expect(db.listTasks(who.userId,{goalId,history:true}).items[0]?.occurrence?.completionSource).toBe('health')
})
it('keeps unrelated conditions, extra actions, and unsupported schedules out of automatic walking',()=>{
  const t=recurringWalk('user','户外快走40分钟\n去公园接人')
  expect(createInbox(db).acceptEvent(outdoorWalk('not_proof'),who).status).toBe('accepted')
  const day=db.getTask(who.userId,t.id)!.occurrence!
  expect(day.walking).toBeUndefined()
  expect(day.result).toBe('pending')
  expect(completionNotices()).toHaveLength(0)
})
it('a late workout corrects yesterday only, with no stale alert and no change to the new day',()=>{
  const t=recurringWalk(),day=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  vi.setSystemTime(new Date('2026-11-28T02:30:00Z'))
  const inbox=createInbox(db)
  expect(inbox.acceptEvent(outdoorWalk('delayed'),who).status).toBe('accepted')
  expect(db.occurrences.byId(who.userId,t.id,day.id)?.result).toBe('completed')
  expect(db.goalDetail(who.userId,goalId).tasks[0]?.occurrence?.result).toBe('pending')
  expect(completionNotices()).toHaveLength(0)
  expect(inbox.acceptEvent(outdoorWalk('new_day',42,'2026-11-28T01:05:00Z','2026-11-28T02:00:00Z'),who).status).toBe('accepted')
  expect(completionNotices()).toHaveLength(1)
})
it('checks the whole mandate even if only the walking clause was quoted',()=>{
  const quote='每天提醒我户外快走'
  const t=recurringWalk('user','户外快走40分钟',quote,'户外快走',quote+'，然后去取快递')
  expect(createInbox(db).acceptEvent(outdoorWalk('not_enough'),who).completed_reminders).toBeUndefined()
  expect(db.getTask(who.userId,t.id)?.occurrence).toMatchObject({result:'pending'})
  expect(db.getTask(who.userId,t.id)?.occurrence?.walking).toBeUndefined()
  expect(completionNotices()).toHaveLength(0)
})
it.each(['skip','cancel','archive'] as const)('does not settle or notify after %s',mode=>{
  const t=recurringWalk('user'),day=db.goalDetail(who.userId,goalId).tasks[0]!.occurrence!
  expect(day.walking?.target).toBe(40)
  const evidence='今天跳过'
  chat('stop_walk',mode==='skip'?evidence:mode==='cancel'?'取消快走任务':'归档这个目标')
  const edit={task_id:t.id,base_revision:t.currentRevision}
  expect(change('stop_walk',[mode==='skip'?{...edit,op:'task.occurrence_action',occurrence_id:day.id,
    expected_revision:day.revision,action:'skip',evidence}:mode==='cancel'?{...edit,op:'task.cancel'}:{op:'goal.archive'}]).status).toBe('applied')
  expect(createInbox(db).acceptEvent(outdoorWalk('no_settlement'),who).completed_reminders).toBeUndefined()
  expect(db.occurrences.byId(who.userId,t.id,day.id)?.result).not.toBe('completed')
  expect(completionNotices()).toHaveLength(0)
})
it('uses the scheduled weekday and renews the same weekly walk after early completion',()=>{
  const quote='每周五19:00提醒我步行20分钟'
  chat('weekly_walk',quote)
  const t=db.insertTask({...who,goalId,content:'步行20分钟',scheduledAt:'2026-11-27T19:00:00+08:00'})
  db.health.savePlan(t.id,{state:'scheduled',source:'user',repeat:'weekly',weekday:5,explanation:'每周五提醒'})
  db.health.setDaily(t.id,{eventId:'weekly_walk',zone:'Asia/Shanghai',wallTime:t.scheduledAt!,weekday:5,quote,action:'步行'})
  db.triggers.put(t,{kind:'time',actor:'user',capability:'reminder'},db.inputVersion(goalId))
  const inbox=createInbox(db)
  expect(inbox.acceptEvent(outdoorWalk('friday',25),who).completed_reminders).toHaveLength(1)
  vi.setSystemTime(new Date('2026-11-27T11:03:00Z'))
  new TaskActivation({store:db}).prepare()
  expect(db.getTask(who.userId,t.id)).toMatchObject({status:'open',scheduledAt:'2026-12-04T11:00:00.000Z',
    occurrence:{reminderRepeat:'weekly',walking:{target:20,outdoor:false},result:'pending'}})
  expect(db.occurrences.dueReminders(new Date().toISOString())).toHaveLength(0)
  expect(completionNotices()).toHaveLength(1)
})
