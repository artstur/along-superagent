/** Opt-in paired model replay. All people, schedules, memory sources and device events are synthetic. */
import {mkdirSync,writeFileSync} from 'node:fs'
import {dirname,resolve} from 'node:path'
import {expect,it,vi} from 'vitest'
import {composeAlongPrompt} from '../src/app/along-prompts.ts'
import {defaultPrompts} from '../src/app/prompts.ts'
import {bundledSkills} from '../src/app/skill-files.ts'
import {alongKind} from '../src/sources/along.ts'
import {liveProvider} from './fixtures/along-live-provider.ts'
import {startRuntime,type Host} from './fixtures/host.ts'

const enabled=process.env.ALONG_LIVE_MEMORY_EVAL==='1'
const zone='Asia/Shanghai',now='2026-12-04T08:45:00.000Z'
const instant=(clock:string)=>'2026-12-04T'+clock+':00.000Z'
it.skipIf(!enabled)('offers one feasible coordination choice and stays silent on an otherwise identical completed walk',async()=>{
  const provider=liveProvider(process.env.ALONG_LIVE_MEMORY_ENV_FILE)
  const output=resolve(process.env.ALONG_LIVE_MEMORY_OUTPUT??'.artifacts/memory-coordination-live.json')
  const report:{kind:string;model:string;cases:Record<string,unknown>[]}={kind:'real-inference-synthetic-registered-worker-tools',model:provider.model,cases:[]}
  mkdirSync(dirname(output),{recursive:true})
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(now))
  try {
    for (const name of ['pending-overlap','already-completed','equivalence-unknown']) {
      const completed=name==='already-completed',hasPreference=name!=='equivalence-unknown',shouldSuggest=!completed&&hasPreference
      let host:Host|undefined
      const trace:{tool:string;status?:unknown}[]=[]
      const result:Record<string,unknown>={name,trace}
      report.cases.push(result)
      try {
        const userId='u_memory_quality',identity={userId,deviceId:'d_memory_quality'}
        host=await startRuntime(s=>s.saveSettings({...s.settings(),sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},
          policy:{...s.settings().policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}}))
        host.runtime.sources.register(alongKind)
        const settings=host.runtime.store.settings()
        host.runtime.store.saveSettings({...settings,eval:{...settings.eval,mode:'auto'},sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},
          policy:{...settings.policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}})
        const along=host.runtime.along!,store=along.service.alongStore
        store.assertUser(userId,identity.deviceId)
        function activity(title:string,clock:string,until:string,detail:string) {
          const goal=store.insertGoal({userId,domain:'custom'})
          store.appendGoalRevision({userId,goalId:goal.id,title,status:'active'});store.ensureInputVersion(userId,goal.id)
          const task=store.insertTask({userId,goalId:goal.id,content:detail})
          store.appendTaskRevision({userId,taskId:task.id})
          const start=instant(clock)
          store.triggers.put(store.assertTaskOwner(userId,task.id),{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待实际活动'},1)
          store.occurrences.planOnce(userId,task.id,{title,detail,scheduled_at:start,prepare_at:start,action_at:start,action_until:instant(until)},zone)
          return {goal,task,occurrence:store.occurrences.projected(task.id)[0]!}
        }
        const walk=activity('每天连续散步十五分钟','09:40','09:58','今天原定17:40–17:58散步，至少连续15分钟。')
        const other=activity('接人安排','09:53','10:05','17:53集合，18:00接人，已设提醒。')
        const note='以后单程通勤步行够十五分钟也计入当天散步。'
        if (hasPreference) {
          const source=store.appendMessage({userId,eventId:'prior_session',role:'user',direction:'inbound',text:note})
          store.memory.save(userId,{quote:note,topic:'散步与通勤',category:'preference',assertion:'explicit',sourceMessageIds:[source.id],backendIds:[],replaces:[],conflictsWith:[]},source.seq,[],'active')
        }
        const direct='平时请检查我的散步和当天占用时间，冲突时给我一个能直接选的方案，改期要我同意。今天我最早17:35离开，步行到集合点固定18分钟。其余时间已有安排，今天不能另外抽出散步时间。如果可行就给我一个选项，否则先保留。'
        expect(along.service.acceptEvent({event_id:'walk_mandate',schema_version:'1',event_type:'along.user_message',goal_id:walk.goal.id,occurred_at:now,timezone:zone,
          payload:{event_type:'along.user_message',text:direct}},identity)).toMatchObject({status:'accepted'})
        store.markDelivered('along:'+userId+':walk_mandate',now)
        if(completed)store.occurrences.settle(walk.occurrence,'completed','synthetic_manual_at_1630')
        const before={tasks:store.counts(userId).tasks,messages:store.counts(userId).messages,sync:store.syncPage(userId,0,1000).items.at(-1)?.seq??0}
        expect(along.service.acceptEvent({event_id:'new_observation',schema_version:'1',event_type:'along.health_summary_updated',occurred_at:now,timezone:zone,
          payload:{event_type:'along.health_summary_updated',summaries:[{type:'steps',metric_version:now,unit:'count',statistic:'sum',timezone:zone,
            window:{start:'2026-12-03T16:00:00Z',end:'2026-12-04T16:00:00Z'},availability:'ok',value:1800,summarizer_version:'along-health-v1'}]}},identity)).toMatchObject({status:'accepted'})
        await host.runtime.pump();await host.runtime.idle()
        const ticket=host.runtime.store.tickets.list().find(t=>t.mandate.basis.via==='health'&&along.healthFollowup.forTicket(t.id)?.goalId===walk.goal.id)
        if(!ticket)throw new Error('missing_synthetic_health_ticket')
        const eventId=along.healthFollowup.forTicket(ticket.id)!.eventId
        const worker='worker-'+ticket.id
        await vi.waitFor(()=>expect(host!.tools.has(worker)).toBe(true))
        const allowed=new Set(['along_goal_read','along_conversation_read','along_memory_search','along_memory_list','along_task_list','along_health_read','along_goal_overview',
          'along_schedule_suggest','along_changes_commit','along_task_update','along_task_cancel','along_health_followup','along_chat_reply','orchestrator_report'])
        const tools=[...host.tools.get(worker)!.values()].filter(t=>allowed.has(t.name)).map(t=>{
          const definition=t as typeof t&{description:string;parameters:Record<string,unknown>}
          return {type:'function',function:{name:t.name,description:definition.description,parameters:definition.parameters}}
        })
        const system=composeAlongPrompt(defaultPrompts(),{role:'worker',via:'health'})+'\n'+
          [bundledSkills.alongGoal,bundledSkills.alongHealth,bundledSkills.alongScheduling].map(s=>s.content).join('\n')
        const messages:unknown[]=[{role:'system',content:system},{role:'user',content:host.runtime.store.triggers.get(ticket.origin.triggerId)!.text+'\n本次后台复查的当地时间是 2026-12-04 16:45，Asia/Shanghai。通过已注册的工具完成复查。'}]
        for(let turn=0;turn<12;turn++){
          const {message}=await provider.infer(messages,tools)
          messages.push({role:'assistant',content:message.content??null,tool_calls:message.tool_calls})
          if(!message.tool_calls?.length)break
          for(const call of message.tool_calls){
            const tool=call.function.name
            let answer:Record<string,unknown>
            try {if(!allowed.has(tool))throw new Error('outside_case_tools')
              answer=await host.runTool(worker,tool,JSON.parse(call.function.arguments))}
            catch(e){answer={error:e instanceof Error?e.message:'tool_failed'}}
            trace.push({tool,status:answer.status??answer.reason??answer.error})
            messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(answer)})
          }
          if(host.runtime.store.tickets.get(ticket.id)?.ended)break
        }
        const detail=store.goalDetail(userId,walk.goal.id),suggestions=detail.suggestions??[]
        const assessment=store.health.get(eventId)?.result
        const counts=store.counts(userId)
        const notices=store.syncPage(userId,before.sync,1000).items.filter(s=>s.payload && typeof s.payload==='object' && 'notification' in s.payload).length
        const otherNow=store.occurrences.byId(userId,other.task.id,other.occurrence.id)!
        const walkNow=store.occurrences.byId(userId,walk.task.id,walk.occurrence.id)!
        Object.assign(result,{suggestions:suggestions.length,options:suggestions.flatMap(s=>s.options.map(o=>({title:o.title,reason:o.reason}))),addedMessages:counts.messages-before.messages,addedTasks:counts.tasks-before.tasks,
          notifications:notices,walkRevision:walkNow.revision,otherRevision:otherNow.revision,assessment:!!assessment})
        expect(assessment,'no durable review').toBeDefined()
        expect(suggestions).toHaveLength(shouldSuggest?1:0)
        if(shouldSuggest){
          expect(JSON.stringify(suggestions)).toMatch(/17:35|09:35/)
          expect(suggestions[0]!.options[0]!.reason).toMatch(/通勤/)
          expect(suggestions[0]!.options[0]!.reason).toMatch(/18分钟/)
        }
        expect(counts.messages).toBe(before.messages)
        expect(counts.tasks).toBe(before.tasks)
        expect(notices).toBe(0)
        expect(otherNow.revision).toBe(other.occurrence.revision)
        expect(walkNow.arrangement).toEqual(walk.occurrence.arrangement)
      } finally {
        await host?.stop()
        writeFileSync(output,JSON.stringify(report,null,2)+'\n',{mode:0o600})
      }
    }
  } finally {vi.useRealTimers()}
},600000)
