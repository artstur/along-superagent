import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach,expect,it,vi} from 'vitest'
import {AlongStore} from '../src/along/store.ts'
import {AlongService} from '../src/along/service.ts'
import {createInbox} from '../src/along/inbox.ts'
import {alongTools} from '../src/along/tools.ts'
import {alongSourceRequest,type AlongApiHost} from '../src/along/api.ts'
import type {ResultState} from '../src/along/continuity.ts'
import {recommendation} from '../src/along/recommendation.ts'

const userId='u_1234abcd',deviceId='d_1234abcd'
let dir:string,store:AlongStore
afterEach(()=>{store?.close();if(dir)rmSync(dir,{recursive:true,force:true});vi.useRealTimers()})
function setup() {
  dir=mkdtempSync(join(tmpdir(),'along-result-continuity-'))
  const path=join(dir,'along.sqlite');store=new AlongStore(path);store.assertUser(userId,deviceId)
  const goal=store.insertGoal({userId,domain:'custom'});store.appendGoalRevision({userId,goalId:goal.id,title:'原目标',status:'active'})
  const task=store.insertTask({userId,goalId:goal.id,content:'研究周末公园路线'});store.appendTaskRevision({userId,taskId:task.id})
  const call=(endpoint:string,body:unknown,extra={})=>alongSourceRequest({along:new AlongService(store),bridgeToken:'synthetic'} as AlongApiHost,
    {method:'POST',path:endpoint,body:async()=>body,query:new URLSearchParams(),headers:{'x-along-bridge':'1','x-along-bridge-token':'synthetic','x-along-user':userId,'x-along-device':deviceId,...extra}})
  const publish=async(eventId:string)=>{
    const inbox=createInbox(store),service=new AlongService(store,{inbox}),ticketId='ticket_'+eventId
    expect(service.acceptEvent({event_id:eventId,schema_version:'1',event_type:'along.user_message',goal_id:goal.id,
      occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text:'请研究周末公园路线'}},{userId,deviceId}).status).toBe('accepted')
    const scope={userId,goalId:goal.id,ticketId}
    const source=store.research.save(scope,{title:'路线资料',url:'https://www.gz.gov.cn/route',content:'公园环线适合轻量活动。',purpose:'route',fetched:true})
    const request=store.research.claimRequest(scope,'fetch')!;store.research.finishRequest(scope,request,'ok')
    store.recordWorkLink({ticketId,workId:'w_'+eventId,goalId:goal.id,taskId:task.id,eventId,threadKey:'along:goal/'+goal.id+'/work/'+eventId,kind:'resume'})
    store.recordRunRecord({ticketId,assignmentId:'as_'+eventId,userId,goalId:goal.id,taskId:task.id,triggerEventId:eventId})
    const tool=alongTools({service,scopeFor:()=>({userId,allowedGoalId:goal.id,triggerEventId:eventId})},ticketId).find(t=>t.name==='along_chat_reply')!
    await tool.execute(tool.schema.parse({text:'推荐公园环线',task_id:task.id,recommendation:{kind:'general',title:'周末路线',summary:'适合轻量活动',constraints:[],
      options:[{id:'park',title:'公园环线',reason:'适合当前情况',conditions:[],unknowns:[],facts:[{label:'路线',value:'公园环线',evidence:[{sourceId:source.id,quote:'公园环线适合轻量活动。'}]}],checks:[]}],nextStep:'出发前复查天气'}}),new AbortController().signal)
  }
  const results=async()=>{const r=await call('results/status',{task_ids:[task.id],workspace_version:0});expect(r.status).toBe(200);return (r.body as {items:ResultState[]}).items}
  const seen=(r:ResultState)=>call('results/seen',{task_id:task.id,result_id:r.result_id,result_revision:r.result_revision,workspace_version:0})
  const dueResult=(dueAt:string,inputVersion:number)=>{
    const taskRevision=store.getTask(userId,task.id)!.currentRevision
    const scope={userId,goalId:goal.id,ticketId:'due_ticket_'+inputVersion}
    const source=store.research.save(scope,{title:'路线资料',url:'https://www.gz.gov.cn/route',content:'公园环线适合轻量活动。',purpose:'route',fetched:true})
    const request=store.research.claimRequest(scope,'fetch')!;store.research.finishRequest(scope,request,'ok')
    const input={kind:'general' as const,title:'周末路线',summary:'适合轻量活动',constraints:[],options:[{id:'park',title:'公园环线',reason:'适合当前情况',conditions:[],unknowns:[],facts:[{label:'路线',value:'公园环线',evidence:[{sourceId:source.id,quote:'公园环线适合轻量活动。'}]}],checks:[]}],nextStep:'出发前复查天气'}
    const dispatch=store.health.dispatchDue(userId,goal.id,inputVersion,{taskId:task.id,revision:taskRevision,dueAt},[])
    store.recordWorkLink({ticketId:scope.ticketId,workId:'due_work_'+inputVersion,goalId:goal.id,taskId:task.id,eventId:dispatch.eventId,threadKey:'due/'+inputVersion,kind:'ticket'})
    const finished={outcome:'keep',types:[],reason:'本期研究完成',recommendation:input}
    store.health.finish(dispatch,finished)
    const message=store.appendMessage({userId,eventId:'followup_'+dispatch.eventId,role:'assistant',direction:'outbound',audience:'background',text:'本期公园推荐'})
    store.appendSync({userId,goalId:goal.id,taskId:task.id,kind:'message',messageId:message.id,payload:{task_execution_revision:taskRevision,recommendation:recommendation(store.research,scope,input)}})
    return message
  }
  return {path,goal,task,call,publish,results,seen,dueResult}
}

it('discovers a durable result after 30 minutes, confirms only that result, and retains seen across restart',async()=>{
  const f=setup();vi.useFakeTimers();vi.setSystemTime('2026-12-04T02:00:00Z')
  await f.publish('first');expect(store.taskExecution(userId,f.task.id).count).toBe(1)
  vi.setSystemTime('2026-12-04T02:30:01Z')
  const [result]=await f.results();expect(result).toMatchObject({seen:false,task_id:f.task.id,goal_id:f.goal.id,event_id:expect.stringMatching(/^reply_/)} )
  expect((await f.seen(result!)).body).toEqual({version:1,status:'seen'})
  expect((await f.seen(result!)).body).toEqual({version:1,status:'already_seen'})
  store.close();store=new AlongStore(f.path)
  expect(await f.results()).toEqual([{...result,seen:true}])
  await f.publish('second');const records=await f.results();expect(records).toHaveLength(2)
  expect(records.find(r=>r.result_id!==result!.result_id)?.seen).toBe(false)
  expect(records.find(r=>r.result_id===result!.result_id)?.seen).toBe(true)
})

it('rejects foreign, wrong revision and wrong task confirmations, and never treats an empty task as a result',async()=>{
  const f=setup();expect(await f.results()).toEqual([]);await f.publish('first');const [r]=await f.results()
  const body={task_id:f.task.id,result_id:r!.result_id,result_revision:r!.result_revision,workspace_version:0}
  expect((await f.call('results/seen',{...body,result_revision:'f'.repeat(64)})).status).toBe(409)
  expect((await f.call('results/seen',{...body,result_id:'exec_wrong_period'})).status).toBe(404)
  expect((await f.call('results/seen',{...body,task_id:'t_missing'})).status).toBe(404)
  expect((await f.call('results/seen',body,{'x-along-user':'u_eeeeeeee'})).status).toBe(404)
  expect((await f.call('results/seen',{...body,user_id:userId})).status).toBe(400)
  expect((await f.call('results/status',{task_ids:[f.task.id],workspace_version:1})).status).toBe(409)
  expect((await f.results())[0]!.seen).toBe(false)
})

it('does not advertise cancelled, replaced, archived or explicitly expired recommendations as new',async()=>{
  const f=setup();vi.useFakeTimers();vi.setSystemTime('2026-12-04T02:00:00Z')
  await f.publish('first');expect(await f.results()).toHaveLength(1)
  store.appendTaskRevision({userId,taskId:f.task.id,status:'cancelled'});expect(await f.results()).toEqual([])
  store.appendTaskRevision({userId,taskId:f.task.id,status:'open'});expect(await f.results()).toEqual([])
  await f.publish('current');expect(await f.results()).toHaveLength(1)
  vi.setSystemTime('2035-01-01T00:00:00Z');expect(await f.results()).toEqual([])
  expect(store.taskExecution(userId,f.task.id).count).toBe(2) // Historical evidence remains intact.
})

it('keeps different scheduled periods independent, and ignores a notification-only reclassification',async()=>{
  const f=setup();vi.useFakeTimers();vi.setSystemTime('2026-12-04T02:00:00Z')
  const firstMessage=f.dueResult('2026-12-04T02:00:00Z',1)
  const [first]=await f.results();expect(first).toBeDefined();await f.seen(first!)
  const publication=store.syncPage(userId,0,200).items.find(r=>r.messageId===firstMessage.id)!
  store.appendSync({userId,goalId:f.goal.id,taskId:f.task.id,kind:'message',messageId:firstMessage.id,payload:{...publication.payload as object,classification_only:true}})
  // A classification-only republication is not a new result version: the revision and the read state stay put,
  // while publication_seq follows the newest outbox row the revision was read from.
  const [reclassified]=await f.results()
  expect(reclassified).toEqual({...first,seen:true,publication_seq:publication.seq+1})
  expect(reclassified!.result_revision).toBe(first!.result_revision)
  vi.setSystemTime('2026-12-05T02:00:00Z');f.dueResult('2026-12-05T02:00:00Z',2)
  const results=await f.results();expect(results).toHaveLength(2)
  const next=results.find(r=>r.result_id!==first!.result_id)!;expect(next.seen).toBe(false)
  expect((await f.call('results/seen',{task_id:f.task.id,result_id:next.result_id,result_revision:first!.result_revision,workspace_version:0})).status).toBe(409)
  expect(results.find(r=>r.result_id===first!.result_id)?.seen).toBe(true)
})

it('makes a verified replacement within the same period unread without changing its execution count',async()=>{
  const f=setup();vi.useFakeTimers();vi.setSystemTime('2026-12-04T02:00:00Z')
  f.dueResult('2026-12-04T02:00:00Z',1);const [first]=await f.results();expect(first).toBeDefined();await f.seen(first!)
  vi.setSystemTime('2026-12-04T02:01:00Z');f.dueResult('2026-12-04T02:00:00Z',2)
  const [replacement]=await f.results();expect(replacement).toMatchObject({result_id:first!.result_id,seen:false})
  expect(replacement!.result_revision).not.toBe(first!.result_revision)
  expect((await f.seen(first!)).status).toBe(409)
  expect(store.taskExecution(userId,f.task.id).count).toBe(1)
})

it('reports the publication each revision was read from, so a stale body cannot bind a newer revision',async()=>{
  const f=setup();vi.useFakeTimers();vi.setSystemTime('2026-12-04T02:00:00Z')
  const message=f.dueResult('2026-12-04T02:00:00Z',1)
  const [first]=await f.results()
  const firstSeq=store.syncPage(userId,0,200).items.find(r=>r.messageId===message.id)!.seq
  // The phone's on-screen body carries the publication it was pulled with.
  expect(first).toMatchObject({publication_seq:firstSeq,seen:false})
  expect(Number.isSafeInteger(first!.publication_seq)&&first!.publication_seq>0).toBe(true)
  expect((await f.seen(first!)).body).toEqual({version:1,status:'seen'})

  // Republish the same message with a changed body: same result, new revision, new publication.
  const publication=store.syncPage(userId,0,200).items.find(r=>r.messageId===message.id)!
  store.appendSync({userId,goalId:f.goal.id,taskId:f.task.id,kind:'message',messageId:message.id,
    payload:{...publication.payload as object,result_text:'修订后的正文'}})
  const [second]=await f.results()
  expect(second!.result_id).toBe(first!.result_id)
  expect(second!.result_revision).not.toBe(first!.result_revision)
  expect(second!.publication_seq).toBe(firstSeq+1)
  expect(second!.seen).toBe(false)
  // The revision a stale body is holding no longer exists; only the fresh publication can confirm it.
  expect((await f.call('results/seen',{task_id:f.task.id,result_id:second!.result_id,result_revision:first!.result_revision,workspace_version:0})).status).toBe(409)
  expect((await f.seen(second!)).body).toEqual({version:1,status:'seen'})
})
