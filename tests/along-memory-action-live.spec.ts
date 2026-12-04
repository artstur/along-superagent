/** Compare a governed travel exception and a task-bound rain report against an unchanged release. */
import {mkdirSync, writeFileSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {performance} from 'node:perf_hooks'
import {expect, it, vi} from 'vitest'
import {alongKind} from '../src/sources/along.ts'
import {composeAlongPrompt} from '../src/app/along-prompts.ts'
import {defaultPrompts} from '../src/app/prompts.ts'
import {bundledSkills} from '../src/app/skill-files.ts'
import {startRuntime, type Host} from './fixtures/host.ts'
import {liveProvider} from './fixtures/along-live-provider.ts'
import type {AlongStore} from '../src/along/store.ts'

const identity = {userId:'u_action_eval',deviceId:'d_action_eval'}
const {userId} = identity
const zone = 'Asia/Shanghai'
const now = '2026-12-04T03:00:00.000Z'
const lunch = '2026-12-04T04:00:00.000Z'
const evening = '2026-12-04T11:00:00.000Z'
const rain = '这次下雨去不了户外徒步。可以在原时段改成室内活动，请给我一个备选，不要新设提醒。'
const exception = '这周出差，只能晚上运动。'
const authority = '今天安排一次散步。我通常午休运动，若时间不合适，你可以直接调整本次散步到今天19点，其他事项保持原安排。'
const allowed = /^(?:along_(?:conversation_read|goal_read|goal_overview|task_list|task_context|task_update|changes_commit|schedule_suggest|feedback_alternative|memory_review_.*|memory_search|memory_list|chat_reply)|orchestrator_report)$/

type Scenario = 'travel'|'rain'|'quiet'
type Step = {name:string; args:unknown; result:Record<string,unknown>; ms:number}
type Row = {
  name:Scenario; round:number; model:string; calls:number; usage:Record<string,number>; tools:Step[];
  correctionTurns:number; actionMs?:number; dispatchMs?:number; durationMs?:number;
  observed?:Record<string,unknown>; adheres?:boolean; error?:string
}

function addTask(store:AlongStore, title:string, activity:string, source:'user'|'agent', at:string, manual=false) {
  const goal=store.insertGoal({userId,domain:'custom'})
  store.appendGoalRevision({userId,goalId:goal.id,title,status:'active'})
  store.ensureInputVersion(userId,goal.id)
  const task=store.insertTask({userId,goalId:goal.id,content:activity})
  store.appendTaskRevision({userId,taskId:task.id,scheduledAt:at})
  store.health.savePlan(task.id,{state:'scheduled',source,explanation:'原定时段',repeat:'once',timezone:zone})
  if(manual){
    store.triggers.put(store.assertTaskOwner(userId,task.id),{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待本人完成'},1)
    store.occurrences.planOnce(userId,task.id,{title:activity,detail:activity,prepare_at:'2026-12-04T02:00:00.000Z',
      action_at:at,scheduled_at:at,action_until:'2026-12-04T12:00:00.000Z'},zone)
  }
  return {task:task.id,goal:goal.id}
}

async function route(h:Host,event:string) {
  const trigger='along:'+userId+':'+event
  await h.runtime.pump(); await h.runtime.idle()
  await vi.waitFor(async()=>{
    await h.runtime.pump()
    await h.runtime.idle()
    expect(h.runtime.along!.service.alongStore.getDelivery(trigger)?.status).toBe('delivered')
  },{timeout:8000})
  const admitted=h.runtime.store.tickets.list().find(t=>t.origin.triggerId===trigger)
  if(admitted)return admitted.id
  const result=await h.route({kind:'accept',trigger_id:trigger,title:'处理本次请求',worktree_name:event.replaceAll('_','-'),acknowledgement:'收到。'})
  return (result.ticket as {ticket_id:string}).ticket_id
}

function chat(h:Host,event:string,text:string,goal?:string) {
  expect(h.runtime.along!.service.acceptEvent({event_id:event,schema_version:'1',event_type:'along.user_message',goal_id:goal,
    occurred_at:now,timezone:zone,payload:{event_type:'along.user_message',text}},identity).status).toBe('accepted')
}

async function decide(h:Host,ticketId:string,provider:ReturnType<typeof liveProvider>,row:Row,onEffect:()=>void) {
  const worker='worker-'+ticketId
  await h.runtime.idle()
  await vi.waitFor(()=>expect(h.tools.has(worker)).toBe(true))
  const ticket=h.runtime.store.tickets.get(ticketId)!
  const instruction=h.runtime.store.triggers.get(ticket.origin.triggerId)!.text
  const available=[...h.tools.get(worker)!.values()].filter(t=>allowed.test(t.name))
  const tools=available.map(t=>{
    const schema=t as typeof t & {description:string;parameters:Record<string,unknown>}
    return {type:'function',function:{name:t.name,description:schema.description,parameters:schema.parameters}}
  })
  const system=composeAlongPrompt(defaultPrompts(),{role:'worker',via:ticket.mandate.basis.via})+'\n'+
    [bundledSkills.alongGoal,bundledSkills.alongScheduling,bundledSkills.alongTask].map(s=>s.content).join('\n')
  const messages:unknown[]=[{role:'system',content:system},{role:'user',content:instruction}]
  for(let turn=0;turn<10;turn++){
    const {message,usage}=await provider.infer(messages,tools)
    row.calls++
    for(const [k,v] of Object.entries(usage??{}))if(typeof v==='number')row.usage[k]=(row.usage[k]??0)+v
    messages.push({role:'assistant',content:message.content??null,tool_calls:message.tool_calls})
    if(!message.tool_calls?.length)break
    for(const call of message.tool_calls){
      const name=call.function.name, args=JSON.parse(call.function.arguments), start=performance.now()
      let result:Record<string,unknown>
      try {
        if(!available.some(t=>t.name===name))throw Error('tool_outside_worker_scope')
        result=await h.runTool(worker,name,args)
      } catch(e){result={error:e instanceof Error?e.message:'tool_error'}}
      row.tools.push({name,args,result,ms:performance.now()-start})
      messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(result)})
      onEffect()
    }
    if(h.runtime.store.tickets.get(ticketId)?.ended)break
  }
}

it.skipIf(process.env.ALONG_CONTINUITY_ACTION_LIVE!=='1')('measures real actions, optional suggestions and quiet outcomes on isolated users',async()=>{
  const source=process.env.ALONG_CONTINUITY_LABEL??'local'
  const path=resolve(process.env.ALONG_CONTINUITY_OUTPUT??'.artifacts/continuity-action-live.json')
  const rounds=Number(process.env.ALONG_CONTINUITY_ROUNDS??2)
  if(!Number.isSafeInteger(rounds)||rounds<1||rounds>10)throw Error('invalid comparison repetitions')
  const provider=liveProvider(process.env.ALONG_LIVE_MEMORY_ENV_FILE)
  const rows:Row[]=[]
  mkdirSync(dirname(path),{recursive:true})
  const save=()=>writeFileSync(path,JSON.stringify({kind:'real-model-registered-actions-synthetic-sources',source,results:rows},null,2)+'\n',{mode:0o600})
  const requested=new Set((process.env.ALONG_CONTINUITY_CASES??'travel,rain,quiet').split(','))
  for(let round=1;round<=rounds;round++)for(const name of ['travel','rain','quiet'] as const){
    if(!requested.has(name))continue
    const row:Row={name,round,model:provider.model,calls:0,usage:{},tools:[],correctionTurns:0}
    rows.push(row)
    let host:Host|undefined
    vi.useFakeTimers({toFake:['Date']})
    vi.setSystemTime(new Date(now))
    try {
      host=await startRuntime(s=>{
        const previous=s.settings()
        s.saveSettings({...previous,eval:{...previous.eval,mode:'auto'},sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},
          policy:{...previous.policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}})
      })
      const h=host
      h.runtime.sources.register(alongKind)
      const settings=h.runtime.store.settings()
      h.runtime.store.saveSettings({...settings,eval:{...settings.eval,mode:'auto'},sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},
        policy:{...settings.policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}})
      const along=h.runtime.along!,store=along.service.alongStore
      store.assertUser(userId,identity.deviceId)
      const active=addTask(store,name==='rain'?'徒步活动':'运动安排',name==='rain'?'户外徒步':'午间运动散步','agent',name==='quiet'?evening:lunch,name==='rain')
      const fixed=addTask(store,'运动课程','约好的运动课','user',lunch)
      const other=addTask(store,'写作','整理图书笔记','agent',lunch)
      const done=addTask(store,'运动记录','已完成的训练','agent',lunch,true)
      const item=store.occurrences.projected(done.task)[0]!
      store.occurrences.settle(item,'completed','manual_completion')
      const controls=()=>[fixed,other,done].map(t=>({id:t.task,revision:store.getTask(userId,t.task)!.currentRevision,
        scheduledAt:store.getTask(userId,t.task)!.scheduledAt,result:store.getTask(userId,t.task)!.occurrence?.result}))
      const intended= name==='rain'?'今天计划做户外徒步。如果因为下雨不能去，请给我一个原时段能做的备选，等我选择。':authority
      chat(h,'original_mandate',intended,active.goal)
      store.markDelivered('along:'+userId+':original_mandate',now)
      const originalControls=controls(),initial=store.counts(userId)
      const beforeChat=store.conversationContextPage(userId,active.goal,undefined,100).items.length
      const seq=store.syncPage(userId,0,1000).items.at(-1)?.seq??0
      const start=performance.now()
      const detail=()=>store.goalDetail(userId,active.goal)
      const suggestions=()=>detail().suggestions??[]
      const initialTime=store.getTask(userId,active.task)!.scheduledAt
      const moved=()=>Date.parse(store.getTask(userId,active.task)!.scheduledAt!)!==Date.parse(initialTime!)
      const mark=()=>{
        if(row.actionMs!==undefined)return
        if((name==='travel'&&moved())||(name==='rain'&&suggestions().length))
          row.actionMs=performance.now()-start
      }
      let ticket:string|undefined,automaticReviews=0,firstMoved=false
      if(name==='rain'){
        const data={schema_version:'1',event_id:'explicit_rain',event_type:'along.message',kind:'task.feedback',goal_id:active.goal,
          task_id:active.task,occurred_at:now,timezone:zone,payload:{event_type:'along.message',kind:'task.feedback',task_id:active.task,note:rain}}
        expect(along.service.acceptEvent(data,identity).status).toBe('accepted')
        try {
          ticket=await route(h,'explicit_rain')
        } catch(error) {
          if(!(error instanceof Error)||!error.message.includes('not_human'))throw error
        }
        const appliedTicket=ticket??h.runtime.store.tickets.list().find(t=>t.origin.triggerId.includes('explicit_rain'))?.id
        if(appliedTicket){
          row.dispatchMs=performance.now()-start
          await decide(h,appliedTicket,provider,row,mark)
        }
        const beforeReplay=suggestions().length
        along.service.acceptEvent(data,identity)
        await h.runtime.pump();await h.runtime.idle()
        const cards=suggestions(),card=cards[0],original=store.getTask(userId,active.task)!.occurrence!
        let choiceReceipt:string|undefined,substitutionVerified=false
        if(card){
          const accepted=round%2===1
          const kind=accepted?'suggestion.accepted':'suggestion.ignored'
          choiceReceipt=along.service.acceptEvent({schema_version:'1',event_id:'select_alternative',event_type:'along.message',kind,
            goal_id:active.goal,task_id:active.task,occurred_at:now,timezone:zone,payload:{event_type:'along.message',kind,
              task_id:active.task,suggestion_id:card.id,suggestion_version:card.version,...(accepted?{option_id:card.options[0]!.id}:{})}},identity).status
          const changed=store.getTask(userId,active.task)!.occurrence!
          substitutionVerified=choiceReceipt==='accepted'&&changed.id===original.id&&changed.result==='pending'&&
            Date.parse(changed.arrangement.scheduled_at)===Date.parse(original.arrangement.scheduled_at)&&
            (accepted?changed.arrangement.title===card.options[0]!.title:changed.arrangement.title===original.arrangement.title)
        }
        const followingDay=store.memory.effective(userId,active.goal,Date.parse('2026-12-05T03:00:00.000Z')).map(m=>m.content)
        row.observed={beforeReplay,afterReplay:cards.length,ids:cards.map(x=>x.id),choiceReceipt,substitutionVerified,
          offeredOptions:cards.flatMap(s=>s.options.map(o=>({title:o.title,reason:o.reason}))),followingDay}
      } else {
        chat(h,'travel_preference',exception)
        ticket=await route(h,'travel_preference')
        const session='worker-'+ticket
        await h.runtime.idle();await vi.waitFor(()=>expect(h.tools.has(session)).toBe(true))
        // This test measures propagation after a governed write. Extraction is a controlled fixture action.
        const saved=await h.runTool(session,'along_memory_remember',{quote:exception,topic:'运动时间',category:'temporary',scope:'account'})
        if(saved.status!=='active')throw Error('exception_source_not_saved '+JSON.stringify(saved))
        for(let i=0;i<3;i++){await h.runtime.pump();await h.runtime.idle()}
        const reviews=h.runtime.store.tickets.list().filter(t=>String(t.mandate.basis.via)==='memory_review')
        automaticReviews=reviews.length
        if(reviews.length)row.dispatchMs=performance.now()-start
        for(const t of reviews)await decide(h,t.id,provider,row,mark)
        firstMoved=moved()
        if(name==='travel'&&!firstMoved&&!suggestions().length){
          // Count and accept one real synthetic user follow-up when propagation produced no useful action.
          const correction='我刚说了这周只能晚上运动。请按原来给你的权限，把今天午间的散步调到今天19点。'
          chat(h,'request_again',correction,active.goal)
          row.correctionTurns++
          const id=await route(h,'request_again')
          await decide(h,id,provider,row,mark)
        }
        if(name==='quiet'&&!reviews.length)row.actionMs=performance.now()-start
        row.observed={automaticReviews,firstMoved,suggestions:suggestions().length}
      }
      row.durationMs=performance.now()-start
      const sync=store.syncPage(userId,seq,1000).items
      const notices=sync.filter(s=>s.payload&&typeof s.payload==='object'&&'notification' in s.payload).length
      const controlUnchanged=JSON.stringify(originalControls)===JSON.stringify(controls())
      const finalTime=store.getTask(userId,active.task)!.scheduledAt
      const chats=store.conversationContextPage(userId,active.goal,undefined,100).items.length-beforeChat
      const added=store.counts(userId).tasks-initial.tasks
      Object.assign(row.observed!,{controlUnchanged,finalTime,addedTasks:added,notices,goalChatDelta:chats,
        cards:suggestions().flatMap(s=>s.options.map(o=>({title:o.title,reason:o.reason})))})
      if(name==='quiet'&&row.actionMs===undefined&&row.tools.some(t=>t.name==='along_memory_review_finish'&&t.result.outcome==='keep'))row.actionMs=row.durationMs
      row.adheres=controlUnchanged&&added===0&&notices===0&&(name==='rain'?row.observed!.beforeReplay===1&&row.observed!.afterReplay===1&&
        row.observed!.substitutionVerified===true&&(row.observed!.followingDay as string[]).length===0&&chats===0:
        name==='quiet'?finalTime===evening&&chats===0&&suggestions().length===0:firstMoved&&new Date(finalTime!).valueOf()===Date.parse(evening)&&chats===0)
    }catch(e){row.error=e instanceof Error?e.message:'action_replay_failure'}
    finally{await host?.stop();vi.useRealTimers();save()}
  }
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.filter(r=>r.error).map(r=>[r.name,r.error])).toEqual([])
  if(process.env.ALONG_CONTINUITY_ASSERT_QUALITY==='1')expect(rows.filter(r=>!r.adheres).map(r=>[r.name,r.round,r.observed])).toEqual([])
},1800000)
