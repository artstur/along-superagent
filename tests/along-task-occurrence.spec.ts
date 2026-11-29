import { mkdtempSync, rmSync, copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach,beforeEach,it,expect,vi } from 'vitest'
import { AlongStore } from '../src/along/store.ts'
import { EventEnvelopeSchema } from '../src/along/envelope.ts'
import { createInbox } from '../src/along/inbox.ts'
import { createChangeSetModule } from '../src/along/changeset.ts'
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
  raw.exec("DROP TABLE task_occurrence; UPDATE meta SET value='18' WHERE key='schema_version'");raw.close()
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
