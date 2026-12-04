/** A dispatch that retries into a durable result must clear its own failure receipt, and only that. */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import { AlongStore } from '../src/along/store.ts'

const who={userId:'u_issue',deviceId:'d_issue'},goalId='g_issue'
let dir:string,db:AlongStore
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-12-03T11:00:00Z'))
  dir=mkdtempSync(join(tmpdir(),'along-issue-'));db=new AlongStore(join(dir,'along.sqlite'))
  db.assertUser(who.userId,who.deviceId);db.insertGoal({...who,goalId,domain:'custom'})
  db.appendGoalRevision({...who,goalId,title:'户外运动',status:'active'});db.ensureInputVersion(who.userId,goalId)
})
afterEach(()=>{db.close();vi.useRealTimers();rmSync(dir,{recursive:true,force:true})})

function agentTask(content='户外快走40分钟') {
  const task=db.insertTask({...who,goalId,content})
  db.triggers.put(task,{actor:'agent',kind:'immediate',capability:'reminder'},db.inputVersion(goalId))
  return task
}
function dispatch(task:{id:string;currentRevision:number},dueAt:string) {
  return db.health.dispatchDue(who.userId,goalId,db.inputVersion(goalId),{taskId:task.id,revision:task.currentRevision,dueAt},[])
}
const lastFailure=(taskId:string)=>db.goalDetail(who.userId,goalId).tasks.find(task=>task.id===taskId)?.lastFailure
const taskRows=(taskId:string)=>db.syncPage(who.userId,0,200).items.filter(item=>item.kind==='task_updated'&&item.taskId===taskId)
const failureRows=(taskId:string)=>taskRows(taskId).filter(item=>typeof (item.payload as {execution_failure?:unknown}).execution_failure==='object')

it('clears the failure receipt and sends the page a clearing update when the same dispatch retries into a result',()=>{
  const task=agentTask(),at='2026-12-03T11:01:51.932Z'
  db.issues.observe(db,who.userId,task.id,'due_same','ticket_same',at,'failed')
  expect(lastFailure(task.id)).toEqual({reason:'本次执行失败，未产出结果',at})
  expect(failureRows(task.id)).toHaveLength(1)

  vi.setSystemTime(new Date('2026-12-03T11:03:11.246Z'))
  db.issues.settled(db,who.userId,goalId,task.id,'due_same',new Date().toISOString())

  expect(lastFailure(task.id)).toBeUndefined()
  const rows=taskRows(task.id)
  expect(rows.at(-1)!.seq).toBeGreaterThan(failureRows(task.id)[0]!.seq)
  expect(rows.at(-1)!.payload).toEqual({task_id:task.id})
  expect(rows.at(-1)!.payload).not.toHaveProperty('execution_failure')
  expect(failureRows(task.id)).toHaveLength(1)
})

it('keeps the failure visible when the dispatch never produces a result',()=>{
  const task=agentTask(),at='2026-12-03T11:01:51.932Z'
  db.issues.observe(db,who.userId,task.id,'due_final','ticket_final',at,'failed')
  vi.setSystemTime(new Date('2026-12-03T11:03:11.246Z'))
  expect(lastFailure(task.id)).toEqual({reason:'本次执行失败，未产出结果',at})
  expect(taskRows(task.id).filter(item=>!('execution_failure' in (item.payload as object)))).toHaveLength(0)
})

it('never lets an older dispatch finishing late clear a newer failure, and still clears on the newer dispatch',()=>{
  const task=agentTask()
  const older=dispatch(task,'2026-12-03T11:00:00.000Z')
  vi.setSystemTime(new Date('2026-12-04T11:00:00Z'))
  const newer=dispatch(task,'2026-12-04T11:00:00.000Z')
  expect(newer.eventId).not.toBe(older.eventId)
  const at='2026-12-04T11:01:51.932Z'
  db.issues.observe(db,who.userId,task.id,newer.eventId,'ticket_newer',at,'failed')
  expect(lastFailure(task.id)).toEqual({reason:'本次执行失败，未产出结果',at})

  // The older dispatch finishes after the newer failure was observed.
  vi.setSystemTime(new Date('2026-12-04T11:05:00Z'))
  db.issues.settled(db,who.userId,goalId,task.id,older.eventId,new Date().toISOString())
  expect(lastFailure(task.id)).toEqual({reason:'本次执行失败，未产出结果',at})

  // A still newer dispatch that succeeds outranks the recorded failure.
  vi.setSystemTime(new Date('2026-12-05T11:00:00Z'))
  const newest=dispatch(task,'2026-12-05T11:00:00.000Z')
  db.issues.settled(db,who.userId,goalId,task.id,newest.eventId,new Date().toISOString())
  expect(lastFailure(task.id)).toBeUndefined()
})

it('keeps a newer failure when an older dispatch finishes late and records the newer receipt again',()=>{
  const task=agentTask()
  const older=dispatch(task,'2026-12-03T11:00:00.000Z')
  vi.setSystemTime(new Date('2026-12-04T11:00:00Z'))
  const newer=dispatch(task,'2026-12-04T11:00:00.000Z')
  const first='2026-12-04T11:01:51.932Z',second='2026-12-04T11:06:00.000Z'
  db.issues.observe(db,who.userId,task.id,newer.eventId,'ticket_newer',first,'failed')
  vi.setSystemTime(new Date('2026-12-04T11:05:00Z'))
  db.issues.settled(db,who.userId,goalId,task.id,older.eventId,new Date().toISOString())
  expect(lastFailure(task.id)).toEqual({reason:'本次执行失败，未产出结果',at:first})
  db.issues.observe(db,who.userId,task.id,newer.eventId,'ticket_newer',second,'blocked')
  expect(lastFailure(task.id)).toEqual({reason:'执行受阻，尚未取得结果',at:second})
})
