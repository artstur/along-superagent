import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import { AlongStore } from '../src/along/store.ts'
import { durations } from '../src/along/schedule-coordination.ts'
import { createInbox } from '../src/along/inbox.ts'
import { createChangeSetModule } from '../src/along/changeset.ts'
import { MemoryService } from '../src/along/memory/service.ts'
import type { ManualOccurrence } from '../src/along/task-occurrence.ts'

const user='u_owner',goal='g_study',peer='g_other',identity={userId:user,deviceId:'d_original'}
const at=(hour:number)=>new Date(Date.UTC(2026,11,4,hour)).toISOString()
let store:AlongStore,dir:string
function addGoal(userId:string,goalId:string) {
  store.assertUser(userId,userId===user?identity.deviceId:'device')
  store.insertGoal({userId,goalId,domain:'custom'})
  store.appendGoalRevision({userId,goalId,title:'私人目标 '+goalId,status:'active'})
  store.ensureInputVersion(userId,goalId)
}
function activity(goalId:string,start:number,end?:number,userId=user,actor:'user'|'agent'='user') {
  const task=store.insertTask({userId,goalId,content:'不应被披露的任务 '+goalId})
  store.triggers.put(task,{kind:'waiting',actor,capability:actor==='user'?'reminder':'research',resume:'user_input',reason:'等待反馈'},store.inputVersion(goalId))
  store.occurrences.planOnce(userId,task.id,{title:'私密安排',detail:'私密活动地点',prepare_at:at(start),scheduled_at:at(start),
    action_at:at(start),...(end?{action_until:at(end)}:{}),confirm_until:at(22)},'Asia/Shanghai')
  return store.assertTaskOwner(userId,task.id).occurrence!
}
function proposal(target:ManualOccurrence,hour=14) {
  return {task_id:target.taskId,occurrence_id:target.id,revision:target.revision,input_version:store.inputVersion(goal),scheduled_at:at(hour)}
}
function click(target:ManualOccurrence,id:string,version:number,eventId:string,accept:boolean) {
  const kind=accept?'suggestion.accepted':'suggestion.ignored'
  return createInbox(store).acceptEvent({schema_version:'1',event_id:eventId,event_type:'along.message',kind,goal_id:goal,
    task_id:target.taskId,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.message',kind,task_id:target.taskId,suggestion_id:id,suggestion_version:version,...(accept?{option_id:'move'}:{})}},identity)
}
const count=()=>store.syncPage(user,0,100).items.length
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(at(6))
  dir=mkdtempSync(join(tmpdir(),'along-coordination-'));store=new AlongStore(join(dir,'along.sqlite'));addGoal(user,goal);addGoal(user,peer)
})
afterEach(()=>{store.close();rmSync(dir,{recursive:true,force:true});vi.useRealTimers()})

it('discloses actual foreign activity times, never another goal’s content, account, reminder, execution or confirmation deadline',()=>{
  const target=activity(goal,10,11),external=activity(peer,10,12),point=activity(peer,15)
  activity(peer,16,17,user,'agent')
  activity(peer,11,13);activity(peer,13,14)
  addGoal('u_other','g_private');activity('g_private',13,14,'u_other')
  const reminder=store.insertTask({userId:user,goalId:peer,content:'提醒时间',scheduledAt:at(8)})
  store.triggers.put(reminder,{kind:'time',actor:'user',capability:'reminder'},store.inputVersion(peer))
  const result=store.coordination.read(user,goal)
  expect(result.busy).toEqual([{start:at(10),end:at(14)},{start:at(15)}])
  for (const secret of ['私密','待反馈',external.taskId,external.id,point.taskId,peer,target.id,at(22)]) expect(JSON.stringify(result)).not.toContain(secret)
  expect(()=>store.coordination.read('u_other',goal)).toThrow()
})
it('publishes one scoped proposal and accepts once, moving only the chosen occurrence; a later explicit undo restores its original clock',()=>{
  const target=activity(goal,10,11),external=activity(peer,10,12),input=proposal(target)
  const prior=count()
  const advice=store.coordination.suggest(user,goal,input)
  expect(advice.status).toBe('suggested')
  if(advice.status!=='suggested') throw Error('missing advice')
  expect(store.coordination.suggest(user,goal,proposal(target,15)).status).toBe('unchanged')
  expect(count()).toBe(prior+1)
  const card=store.goalDetail(user,goal).suggestions![0]!
  expect(card).toMatchObject({id:advice.id,kind:'reschedule',sourceTaskId:target.taskId,occurrenceId:target.id,options:[{id:'move'}]})
  expect(store.getTask(user,target.taskId)!.occurrence!.arrangement.scheduled_at).toBe(at(10))
  expect(click(target,card.id,card.version,'accept',true).status).toBe('accepted')
  expect(click(target,card.id,card.version,'accept',true).status).toBe('duplicate')
  expect(store.getTask(user,target.taskId)!.occurrence!.arrangement).toMatchObject({scheduled_at:at(14),action_until:at(15)})
  expect(store.getTask(user,external.taskId)!.occurrence!).toEqual(external)
  const quote='误点了改期，撤销'
  expect(createInbox(store).acceptEvent({schema_version:'1',event_id:'undo_chat',event_type:'along.user_message',goal_id:goal,
    occurred_at:at(6),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text:quote}},identity).status).toBe('accepted')
  expect(createChangeSetModule(store).commitChangeSet({goal_id:goal,base_revision:store.currentRevision('goal',goal),input_version:store.inputVersion(goal),
    idempotency_key:'undo_schedule',reason:quote,ops:[{op:'suggestion.undo',suggestion_id:card.id,suggestion_version:1,original_event_id:'accept',evidence:quote}]},
    {userId:user,allowedGoalId:goal,triggerEventId:'undo_chat'}).status).toBe('applied')
  expect(store.getTask(user,target.taskId)!.occurrence!.arrangement).toEqual(target.arrangement)
})
it('keeps a non-conflict, a busy alternative and an already completed or foreign target fully silent',()=>{
  const target=activity(goal,10,11),boundary=activity(peer,11,12)
  const prior=count()
  expect(store.coordination.suggest(user,goal,proposal(target)).status).toBe('quiet')
  const collision=activity(peer,10,13)
  expect(store.coordination.suggest(user,goal,proposal(target,12)).status).toBe('quiet')
  activity(goal,14,16)
  expect(store.coordination.suggest(user,goal,proposal(target)).status).toBe('quiet')
  expect(store.coordination.suggest(user,goal,proposal(boundary)).status).toBe('quiet')
  store.occurrences.settle(target,'completed','own_completion')
  expect(store.coordination.suggest(user,goal,proposal(target,16)).status).toBe('quiet')
  expect(store.getTask(user,collision.taskId)!.occurrence).toEqual(collision)
  expect(count()).toBe(prior)
  expect(store.messagesByGoal(user,goal).items).toHaveLength(0)
})
it.each(['peer completed','new conflict','input corrected','target completed'])('withdraws a stale card across sync and rejects late acceptance after %s',change=>{
  const target=activity(goal,10,11),external=activity(peer,10,12)
  const input=proposal(target),advice=store.coordination.suggest(user,goal,input)
  if(advice.status!=='suggested') throw Error('missing advice')
  const cursor=store.syncPage(user,0,100).items.at(-1)!.seq
  if(change==='peer completed') store.occurrences.settle(external,'completed','foreign_completion')
  if(change==='new conflict') activity(peer,14,15)
  if(change==='input corrected') store.raiseInputVersion(user,goal,'correction')
  if(change==='target completed') store.occurrences.settle(target,'completed','target_completion')
  expect(click(target,advice.id,advice.version,'late',true).status).toBe('rejected')
  const sync=store.workspaceSync(user,cursor,100)
  expect(sync.items).toHaveLength(1)
  expect(sync.items[0]).toMatchObject({goalId:goal,kind:'task_updated'})
  expect(store.goalDetail(user,goal).suggestions).toEqual([])
  expect(store.workspaceSync(user,sync.items[0]!.seq,100).items).toEqual([])
  expect(store.messagesByGoal(user,goal).items).toHaveLength(0)
})
it('respects ignoring a suggestion across retries, including a different proposed time',()=>{
  const target=activity(goal,10,11);activity(peer,10,12)
  const advice=store.coordination.suggest(user,goal,proposal(target))
  if(advice.status!=='suggested') throw Error('missing advice')
  expect(click(target,advice.id,advice.version,'ignore',false).status).toBe('accepted')
  const prior=count()
  expect(store.coordination.suggest(user,goal,proposal(target,16)).status).toBe('unchanged')
  expect(count()).toBe(prior)
  expect(store.goalDetail(user,goal).suggestions).toEqual([])
})
it('rechecks the preference behind a stored proposal after restart without exposing memory receipts to the client',async()=>{
  const {MemoryService}=await import('../src/along/memory/service.ts')
  const text='我同意把乘车时听课计入当天学习'
  const source=store.appendMessage({userId:user,eventId:'preference',role:'user',direction:'inbound',timezone:'Asia/Shanghai',text})
  const memory=store.memory.save(user,{quote:text,topic:'学习时段',category:'preference',assertion:'explicit',backendIds:['node'],
    sourceMessageIds:[source.id],replaces:[],conflictsWith:[]},source.seq,['node'],'active')
  const service=new MemoryService(store,{search:async()=>['node'],clearUser:async()=>{},close:async()=>{},extract:async()=>({backendIds:[],candidates:[]})})
  const scope={userId:user,goalId:goal,ticketId:'ticket'}
  const hit=(await service.search(scope,'学习时段')).memories[0]!
  const used=service.verifyEvidence(scope,'ticket',[hit.evidence_id!])!
  expect(used).toHaveLength(1)
  const target=activity(goal,10,11);activity(peer,10,12)
  const fact='今天乘车时可以听课'
  direct('trusted_activity',goal,fact)
  const input={...proposal(target),combine:{preference_quote:text,activity_quote:fact}}
  expect(store.coordination.suggest(user,goal,input).status).toBe('quiet')
  const advice=store.coordination.suggest(user,goal,input,used)
  if(advice.status!=='suggested') throw Error('missing advice')
  const card=store.goalDetail(user,goal).suggestions![0]!
  expect(card.options[0]!.reason).toContain(text)
  expect(JSON.stringify(card)).not.toContain(memory.id)
  await service.close();store.close();store=new AlongStore(join(dir,'along.sqlite'))
  expect(store.goalDetail(user,goal).suggestions).toHaveLength(1)
  store.memory.forget(user,memory.id)
  expect(store.goalDetail(user,goal).suggestions).toEqual([])
  expect(click(target,advice.id,advice.version,'late_after_forget',true).status).toBe('rejected')
  expect(store.getTask(user,target.taskId)!.occurrence!.arrangement.scheduled_at).toBe(at(10))
})

function direct(event:string,goalId:string,text:string) {
  expect(createInbox(store).acceptEvent({schema_version:'1',event_id:event,event_type:'along.user_message',goal_id:goalId,
    occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text}},identity).status).toBe('accepted')
}
const comboRule='通勤听满二十分钟的课程也计入当天学习'
it.each([[10,14,'quiet'],[14,10,'quiet'],[10,12,'suggested']] as const)('checks an ordinary chat receipt for both clocks when moving %s to %s',async(start,end,expected)=>{
  const text='这次学习只能安排在我的空闲时段。'
  const msg=store.appendMessage({userId:user,eventId:'limited',role:'user',direction:'inbound',text})
  store.memory.save(user,{quote:text,topic:'学习时段',category:'temporary',expiresAt:at(13),assertion:'explicit',
    backendIds:[],sourceMessageIds:[msg.id],replaces:[],conflictsWith:[]},msg.seq,[],'active')
  const memory=new MemoryService(store,{extract:async()=>({backendIds:[],candidates:[]}),search:async()=>[],clearUser:async()=>{},close:async()=>{}})
  const scope={userId:user,goalId:goal,ticketId:'ordinary_chat'},read=memory.context(scope,[],{query:'学习时段'}).memories[0]!
  const used=memory.verifyEvidence(scope,scope.ticketId,[read.evidence_id!])!
  expect(used[0]?.taskWindow).toBeUndefined()
  const target=activity(goal,start,start+1);activity(peer,start,start+1)
  const result=store.coordination.suggest(user,goal,proposal(target,end),used)
  expect(result.status).toBe(expected)
  expect(store.goalDetail(user,goal).suggestions??[]).toHaveLength(expected==='suggested'?1:0)
  if(result.status==='suggested')expect(click(target,result.id,result.version,'keep_window',true)).toMatchObject({status:'accepted'})
  expect(store.occurrences.byId(user,target.taskId,target.id)?.arrangement.scheduled_at).toBe(at(expected==='suggested'?end:start))
  await memory.close()
})
it('adds local times to anonymous windows only for the current direct goal chat with a trusted timezone',()=>{
  const other=activity(peer,15,17),point=activity(peer,19)
  direct('timing',goal,'明天有哪些已经占用的时间？')
  const overview=store.coordination.read(user,goal,'timing')
  expect(overview).toMatchObject({timezone:'Asia/Shanghai',busy:[
    {start:at(15),end:at(17),local_start:expect.stringContaining('2026-12-04 23:00'),local_end:expect.stringContaining('2026-12-05 01:00')},
    {start:at(19),local_start:expect.stringContaining('2026-12-05 03:00')}]})
  expect(overview.busy[1]).not.toHaveProperty('local_end')
  for(const word of [peer,other.taskId,point.taskId,'私密'])expect(JSON.stringify(overview)).not.toContain(word)
  direct('new_direct',goal,'换一个问题')
  for(const eventId of [undefined,'timing','new_other_goal']) {
    const fallback=store.coordination.read(user,goal,eventId)
    expect(fallback).not.toHaveProperty('timezone')
    expect(fallback.busy).toEqual([{start:at(15),end:at(17)},{start:at(19)}])
  }
})
const comboActivity='今天地铁上有三十分钟可以听课'
it('explains how a real activity can satisfy the goal without writing a completion or moving either task',()=>{
  const target=activity(goal,10,11),other=activity(peer,10,12)
  direct('combo',goal,comboRule+'。'+comboActivity+'。')
  const input={...proposal(target),combine:{preference_quote:comboRule,activity_quote:comboActivity}}
  const baseline=count()
  expect(store.coordination.suggest(user,goal,input).status).toBe('suggested')
  const card=store.goalDetail(user,goal).suggestions![0]!
  expect(card.options[0]!.reason).toContain(comboRule)
  expect(card.options[0]!.reason).toContain(comboActivity)
  expect(JSON.stringify(card)).not.toContain(other.taskId)
  expect(store.getTask(user,target.taskId)!.occurrence).toEqual(target)
  expect(count()).toBe(baseline+1)
})
it.each(['missing preference','missing activity','ordinary preference','negated preference','foreign activity','corrected instruction','different day','too short','too early'])(
  'keeps a proposed combination silent when the evidence is insufficient: %s',scenario=>{
  const target=activity(goal,10,11);activity(peer,10,12)
  const preference=scenario==='ordinary preference'?'我喜欢听课程':comboRule
  const activityQuote=scenario==='too short'?'今天地铁上只有十分钟可以听课':scenario==='too early'?'今天最早23:00乘车，三十分钟可以听课':comboActivity
  direct('mandate',goal,(scenario==='negated preference'?'不再将':'')+preference+'。'+(scenario==='foreign activity'?'请安排学习':activityQuote)+'。')
  if(scenario==='foreign activity')direct('private',peer,comboActivity)
  if(scenario==='corrected instruction')direct('latest',goal,'今天取消听课，改坐车休息。')
  const input={...proposal(target),combine:{preference_quote:scenario==='missing preference'?undefined:preference,
    activity_quote:scenario==='missing activity'?undefined:activityQuote}}
  if(scenario==='different day')input.scheduled_at=at(38)
  const prior=count()
  expect(store.coordination.suggest(user,goal,input).status).toBe('quiet')
  expect(store.goalDetail(user,goal).suggestions).toEqual([])
  expect(count()).toBe(prior)
})
it('checks the duration the person actually gave when a combined activity lasts longer than this task',()=>{
  const target=activity(goal,10,11);activity(peer,10,12);activity(peer,15,16)
  const fact='今天在高铁上听课固定两小时'
  direct('long_activity',goal,comboRule+'。'+fact+'。')
  const input={...proposal(target),combine:{preference_quote:comboRule,activity_quote:fact}}
  const prior=count()
  expect(store.coordination.suggest(user,goal,input).status).toBe('quiet')
  expect(count()).toBe(prior)
})

it('does not turn an explicit lack of separate time into a standalone schedule suggestion',()=>{
  const target=activity(goal,10,11);activity(peer,10,12)
  direct('no_extra_slot',goal,'今天不能另外抽出一段学习时间，可以利用通勤。')
  const prior=count()
  expect(store.coordination.suggest(user,goal,proposal(target)).status).toBe('quiet')
  expect(store.goalDetail(user,goal).suggestions).toEqual([])
  expect(count()).toBe(prior)
})

// 「一个半小时」是 1.5 小时：原来的正则只在「一」后找单位，匹配失败后回退到「半」+「小时」，
// 把 90 分钟读成 30 分钟，合并建议的活动窗口随之被缩短。
it('reads N-and-a-half durations as N plus one half, not as half an hour', () => {
  for (const [text, minutes] of [['一个半小时', 90], ['1个半小时', 90], ['两个半小时', 150], ['半小时', 30], ['三十分钟', 30], ['十分钟', 10], ['2小时', 120]] as const)
    expect(durations(text)[0]?.minutes, text).toBe(minutes)
})
