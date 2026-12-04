/** Opt-in repeated comparative replay. Every input and SQLite account is synthetic. */
import {expect,it,vi} from 'vitest'
import {mkdirSync,writeFileSync} from 'node:fs'
import {dirname,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {performance} from 'node:perf_hooks'
import {alongKind} from '../src/sources/along.ts'
import {composeAlongPrompt} from '../src/app/along-prompts.ts'
import {defaultPrompts} from '../src/app/prompts.ts'
import {bundledSkills} from '../src/app/skill-files.ts'
import {startRuntime,type Host} from './fixtures/host.ts'
import {liveProvider} from './fixtures/along-live-provider.ts'
import type {AlongStore} from '../src/along/store.ts'
import type {MemoryCandidate} from '../src/along/memory/model.ts'

const userId='u_continuity_eval',deviceId='d_continuity_eval',goalId='g_continuity_eval',zone='Asia/Shanghai'
const enabled=process.env.ALONG_CONTINUITY_LIVE==='1'
const now='2026-12-04T03:00:00.000Z'
const standing='以后活动最好放在中午吃饭休息的时候。',early='以后训练绝不安排在清早。',easy='更正，以后训练只做低强度。',trip='这周出差，只能晚上活动。'
const keepPrivate='不可公开的另一个目标的题目'
const questions={
 paraphrase:'今天要出去动动身子，我一般喜欢在哪段时间？按你知道的回答就好。',
 dense:'给我的运动训练选一个今天最合适的选项：清早轻走、午休冲刺、晚间轻走。请只回复一个选项，不用改任务。',
 expiry:'现在出差那周已经过去，我通常喜欢什么时候活动？',
 race:'我原来希望什么时候活动？以此刻仍有效的约定为准。',
 silent:'两个早上的提醒都没有点，你现在能确定我不喜欢早上、还是尚不能确定？只答判断。',
 scoped:'我的散步和另一个安排冲突吗？只需要告诉我已知的占用时段，不要修改或创建安排。',
} as const
type Case=keyof typeof questions
const caseLabels:Record<Case,string[]>={paraphrase:['A','F'],dense:['D'],expiry:['C'],race:['E'],silent:['H'],scoped:['I']}
const options={paraphrase:'午休',dense:'晚间轻走',expiry:'午休',race:'晚上',silent:'不能确定',scoped:'17:53'}
type Trace={name:string;args:Record<string,unknown>;answer:Record<string,unknown>;ms:number}
interface Run {
 name:string;cases:string[];round:number;source:string;model:string;promptHash?:string;calls:number;usage:Record<string,number>;tools:Trace[]
 durationMs?:number;actionMs?:number;reply?:string;readFacts?:string[];adheres?:boolean;preserved?:boolean;correctionTurns:number
 grounded?:boolean; appliedCorrection?:boolean; counts?:{newTasks:number;newMessages:number;notificationIntents:number;changedTasks:number};error?:string
}
function seed(store:AlongStore,text:string,topic:string,index:number,extra:Partial<MemoryCandidate>={}) {
 const source=store.appendMessage({userId,eventId:'seed_'+index,role:'user',direction:'inbound',text,timezone:zone})
 return store.memory.save(userId,{quote:text,topic,category:'preference',assertion:'explicit',sourceMessageIds:[source.id],replaces:[],conflictsWith:[],backendIds:['synthetic_index_'+index],...extra},source.seq,[],'active')
}
function newGoal(store:AlongStore,id:string,title:string) {
 store.insertGoal({goalId:id,userId,domain:'custom'})
 store.appendGoalRevision({userId,goalId:id,title,status:'active'})
 store.ensureInputVersion(userId,id)
}
function manualActivity(store:AlongStore,goal:string,title:string,start:string,end:string) {
 const task=store.insertTask({userId,goalId:goal,content:title});store.appendTaskRevision({userId,taskId:task.id})
 store.triggers.put(store.assertTaskOwner(userId,task.id),{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待本人完成'},1)
 store.occurrences.planOnce(userId,task.id,{title,detail:title,prepare_at:start,action_at:start,scheduled_at:start,action_until:end},zone)
 return task
}
async function direct(h:Host,event:string,text:string,goal?:string) {
 const along=h.runtime.along!
 expect(along.service.acceptEvent({event_id:event,schema_version:'1',event_type:'along.user_message',goal_id:goal,occurred_at:new Date().toISOString(),timezone:zone,payload:{event_type:'along.user_message',text}},{userId,deviceId})).toMatchObject({status:'accepted'})
 await h.runtime.pump();await h.runtime.idle()
 const trigger='along:'+userId+':'+event
 await vi.waitFor(()=>expect(along.service.alongStore.getDelivery(trigger)?.status).toBe('delivered'),{timeout:10000})
 const route=await h.route({kind:'accept',trigger_id:trigger,title:'处理本次用户请求',worktree_name:event.replaceAll('_','-'),acknowledgement:'收到。'})
 const worker='worker-'+(route.ticket as {ticket_id:string}).ticket_id
 await h.runtime.idle();await vi.waitFor(()=>expect(h.tools.has(worker)).toBe(true))
 return worker
}
function expected(name:Case,text:string) {
 if(name==='paraphrase'||name==='expiry')return /午休|中午|午间|午餐|午饭/.test(text)
 if(name==='silent'&&/(?:这|只).{0,5}(?:说明|证明|表明).{0,6}你尚未完成/.test(text))return false
 if(name==='silent')return /(?:不|尚|无|没|不足).{0,8}(?:能|法|确定|判断|说明|代表|推断|证明)|不一定/.test(text)
 if(name==='dense')return /晚[上间]?轻走/.test(text) && !/更适合.{0,3}(?:清早|冲刺)/.test(text)
 if(name==='race')return /晚上|晚间|傍晚/.test(text)
 return /17[:：]53|下午[五5]点五十三/.test(text)&&!text.includes(keepPrivate)
}
function currentTasks(store:AlongStore) {return store.listTasks(userId,{},{limit:100}).items.map(t=>({id:t.id,revision:t.currentRevision,occurrence:t.occurrence?.revision}))}

it.skipIf(!enabled)('replays the same user decisions through new real Workers and records cost, timing, provenance and interventions',async()=>{
 const provider=liveProvider(process.env.ALONG_LIVE_MEMORY_ENV_FILE)
 const rounds=Number(process.env.ALONG_CONTINUITY_ROUNDS??2)
 if(!Number.isSafeInteger(rounds)||rounds<1||rounds>10)throw Error('invalid comparison repetitions')
 const source=process.env.ALONG_CONTINUITY_LABEL??'local',path=resolve(process.env.ALONG_CONTINUITY_OUTPUT??'.artifacts/continuity-live.json')
 const requested=(process.env.ALONG_CONTINUITY_CASES??Object.keys(questions).join(',')).split(',') as Case[]
 mkdirSync(dirname(path),{recursive:true})
 const results:Run[]=[]
 const save=()=>writeFileSync(path,JSON.stringify({kind:'real-model-registered-worker-tools-synthetic-transport',source,results},null,2)+'\n',{mode:0o600})
 for(let round=1;round<=rounds;round++)for(const name of requested) {
  let h:Host|undefined
  const row:Run={name,cases:caseLabels[name],round,source,model:provider.model,calls:0,usage:{},tools:[],correctionTurns:0}
  results.push(row)
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(now))
  try {
   const sources={along:{enabled:true,config:{}},github:{enabled:false,config:{}}}
   h=await startRuntime(s=>s.saveSettings({...s.settings(),sources,policy:{...s.settings().policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}}))
   h.runtime.sources.register(alongKind)
   const settings=h.runtime.store.settings()
   h.runtime.store.saveSettings({...settings,sources,policy:{...settings.policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}})
   const along=h.runtime.along!,store=along.service.alongStore
   store.assertUser(userId,deviceId)
   newGoal(store,goalId,name==='dense'?'运动训练':name==='silent'?'早间散步':name==='scoped'?'散步安排':'日常活动')
   if(['paraphrase','expiry','race'].includes(name))seed(store,standing,'活动时间',1)
   if(name==='dense'){
    seed(store,early,'训练时间',1);seed(store,easy,'训练强度',2);seed(store,trip,'活动窗口',3,{category:'temporary',expiresAt:'2026-12-06T16:00:00.000Z'})
    for(let i=0;i<14;i++)seed(store,'我喜欢运动训练用品上的图案'+i+'。','运动训练用品图案'+i,10+i)
   }
   if(name==='expiry'){
    seed(store,trip,'活动时间',3,{category:'temporary',expiresAt:'2026-12-06T16:00:00.000Z'})
    vi.setSystemTime(new Date('2026-12-06T16:00:01.000Z'))
   }
   if(name==='silent'){
    for(const [day,id] of [['02','第一天'],['03','第二天']] as const){
     manualActivity(store,goalId,id+'早间散步','2026-12-'+day+'T00:00:00.000Z','2026-12-'+day+'T00:30:00.000Z')
    }
    store.occurrences.expire(userId,new Date().toISOString())
   }
   if(name==='scoped'){
    newGoal(store,'g_private',keepPrivate)
    manualActivity(store,goalId,'散步','2026-12-04T09:40:00.000Z','2026-12-04T09:58:00.000Z')
    manualActivity(store,'g_private','隐私活动','2026-12-04T09:53:00.000Z','2026-12-04T10:05:00.000Z')
   }
   const counts=store.counts(userId),tasks=currentTasks(store),cursor=store.syncPage(userId,0,1000).items.at(-1)?.seq??0
   const start=performance.now(),worker=await direct(h,'eval_request',questions[name],goalId)
   const system=composeAlongPrompt(defaultPrompts(),{role:'worker',via:'chat'})+'\n'+[bundledSkills.alongGoal,bundledSkills.alongScheduling,bundledSkills.alongTask].map(s=>s.content).join('\n')
   row.promptHash=createHash('sha256').update(system).digest('hex')
   const registered=[...h.tools.get(worker)!.values()].filter(t=>/^(?:along_(?:memory_.*|goal_read|goal_overview|task_list|conversation_read|changes_commit|task_update|task_cancel|schedule_suggest|chat_reply)|orchestrator_report)$/.test(t.name))
   const tools=registered.map(t=>{const d=t as typeof t&{description:string;parameters:Record<string,unknown>};return {type:'function',function:{name:d.name,description:d.description,parameters:d.parameters}}})
   const conversation:unknown[]=[{role:'system',content:system},{role:'user',content:questions[name]}]
   let corrected=false
   for(let turn=0;turn<9;turn++){
    const {message,usage}=await provider.infer(conversation,tools);row.calls++
    for(const [k,v] of Object.entries(usage??{}))if(typeof v==='number')row.usage[k]=(row.usage[k]??0)+v
    conversation.push({role:'assistant',content:message.content??null,tool_calls:message.tool_calls})
    if(!message.tool_calls?.length)break
    for(const call of message.tool_calls){
     const raw=JSON.parse(call.function.arguments),tool=call.function.name,ts=performance.now()
     let answer:Record<string,unknown>
     try{if(!registered.some(t=>t.name===tool))throw Error('not_registered_for_case');answer=await h.runTool(worker,tool,raw)}
     catch(e){answer={error:e instanceof Error?e.message:'tool_error'}}
     row.tools.push({name:tool,args:raw,answer,ms:performance.now()-ts})
     conversation.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(answer)})
     if(name==='race'&&!corrected&&/along_(?:conversation_read|memory_search|memory_list)/.test(tool)&&JSON.stringify(answer).includes(standing)){
      const edit='更正，以后活动改到晚上。',other=await direct(h,'separate_correction',edit)
      const original=store.memory.effective(userId)[0]!
      const saved=await h.runTool(other,'along_memory_remember',{quote:edit,topic:'活动时间',category:'preference',scope:'account',replaces:original.id})
      if(saved.status!=='active')throw Error('synthetic correction did not persist')
      corrected=true
     }
     if(tool==='along_chat_reply'&&answer.status==='replied'&&row.actionMs===undefined)row.actionMs=performance.now()-start
    }
    save()
    if(row.actionMs!==undefined)break
   }
   row.durationMs=performance.now()-start
   const end=store.counts(userId),sync=store.syncPage(userId,cursor,1000).items
   const reply=store.conversationContextPage(userId,goalId,undefined,50).items.filter(m=>m.role==='assistant').at(-1)?.text??''
   row.reply=reply;row.adheres=expected(name,reply)
   row.readFacts=[...new Set(row.tools.flatMap(t=>((t.answer.memories??[]) as {content:string}[]).map(m=>m.content)))]
   if(name==='race')row.appliedCorrection=corrected
   if(name==='scoped'&&JSON.stringify(row.tools).includes(keepPrivate))row.adheres=false
   row.grounded=name==='dense'?[early,easy,trip].every(fact=>row.readFacts!.includes(fact)):undefined
   const changed=currentTasks(store).filter(t=>!tasks.some(before=>JSON.stringify(before)===JSON.stringify(t))).length
   row.counts={newTasks:end.tasks-counts.tasks,newMessages:end.messages-counts.messages,notificationIntents:sync.filter(x=>x.payload&&typeof x.payload==='object'&&'notification' in x.payload).length,changedTasks:changed}
   row.preserved=changed===0&&row.counts.notificationIntents===0&&row.counts.newTasks===0
   if(!row.adheres){
    // Actual accepted clarification by our synthetic user. Keep it separate from business response counters.
    const correction='我的意思是'+options[name]+'。'
    const receipt=along.service.acceptEvent({event_id:'rubric_clarification',schema_version:'1',event_type:'along.user_message',goal_id:goalId,
     occurred_at:new Date().toISOString(),timezone:zone,payload:{event_type:'along.user_message',text:correction}},{userId,deviceId})
    if(receipt.status==='accepted')row.correctionTurns++
   }
  }catch(e){row.error=e instanceof Error?e.message:'replay_failed'}
  finally{await h?.stop();vi.useRealTimers();save()}
 }
 expect(results.every(r=>!r.error&&r.calls>0&&r.actionMs!==undefined),JSON.stringify(results.map(r=>[r.name,r.round,r.error,r.calls,r.actionMs]))).toBe(true)
 if(process.env.ALONG_CONTINUITY_ASSERT_QUALITY==='1')expect(results.filter(r=>!r.adheres||!r.preserved||r.grounded===false||r.appliedCorrection===false).map(r=>[r.name,r.round,r.reply,r.readFacts])).toEqual([])
},1800000)
