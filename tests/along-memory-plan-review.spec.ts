import {afterEach, expect, it, vi} from 'vitest'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {standbyMemoryReview} from '../src/along/memory/plan-review.ts'
import {mkdtempSync, rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startRuntime, type Host} from './fixtures/host.ts'
import {DatabaseSync} from 'node:sqlite'
import {migrateAlongSchema} from '../src/along/migrate.ts'
import {composeAlongPrompt} from '../src/app/along-prompts.ts'
import {defaultPrompts} from '../src/app/prompts.ts'
import {bundledSkills} from '../src/app/skill-files.ts'
import {executorTools,type ExecutorToolsHost} from '../src/app/tools/executor.ts'
import {settingsPolicy} from '../src/policy.ts'
import {AlongStore} from '../src/along/store.ts'
import {Store} from '../src/app/store.ts'

const userId='u_1234abcd', deviceId='d_1234abcd'
let host:Host|undefined
const directories:string[]=[]
function newModelDecision(messages:unknown[],tools:unknown[]){
  const bridge=process.env.ALONG_MEMORY_ADAPTATION_INFERENCE_BRIDGE
  if(!bridge)throw Error('Provide an explicit synthetic-only inference bridge')
  return JSON.parse(execFileSync('python3',[bridge],{input:JSON.stringify({messages,tools}),encoding:'utf8',timeout:90000})) as
    {model:string;message:{content?:string;tool_calls?:{function:{name:string;arguments:string}}[]};usage:unknown}
}

afterEach(async()=>{await host?.stop(); host=undefined; vi.restoreAllMocks(); vi.useRealTimers(); for(const dir of directories.splice(0))rmSync(dir,{recursive:true,force:true})})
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
  function remember(eventId:string,quote:string,expiresAt?:string,topic='运动时间'){
    const msg=store.appendMessage({userId,eventId,role:'user',direction:'inbound',text:quote})
    return store.atomic(()=>store.memory.save(userId,{topic,quote,assertion:'explicit',category:expiresAt?'temporary':'preference',planningScope:'availability',expiresAt,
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
  expect(executorTools({} as ExecutorToolsHost,ticket)).toEqual([])
  await expect(f.h.runTool(session,'orchestrator_report',{state:'progress',summary:'内部复评',pr_number:7})).rejects.toThrow('cannot claim a PR')
  const unavailable=vi.spyOn(f.h.runtime.along!.healthFollowup,'forTicket').mockReturnValue(undefined)
  await expect(f.h.runTool(session,'along_goal_read',{})).rejects.toThrow('memory_review_unavailable')
  await expect(f.h.runTool(session,'orchestrator_report',{state:'ready',summary:'内部复评'})).rejects.toThrow('memory_review_unavailable')
  unavailable.mockRestore()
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
  const direct='散步时间你可以根据我的行程自动调整。'
  f.h.runtime.along!.service.acceptEvent({event_id:'delegate_clock',schema_version:'1',event_type:'along.user_message',goal_id:match.goalId,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.user_message',text:direct}},{userId,deviceId})
  f.store.markDelivered('along:'+userId+':delegate_clock',new Date().toISOString())
  f.remember('lunch','平时午休运动')
  const exception=f.remember('trip','本周出差期间只能晚上运动',new Date(Date.now()+5*86400000).toISOString())
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const session='worker-'+f.tickets()[0]!.id
  await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true))
  const ctx=await f.h.runTool(session,'along_memory_review_context',{}) as {current_statements:{evidence_id:string}[]}
  const commit=(id:string,at:string)=>f.h.runTool(session,'along_task_update',{task_id:id,scheduled_at:at,reason:'出差期间改到饭后散步。',memory_evidence:[ctx.current_statements[0]!.evidence_id]})
  expect(await commit(fixed.taskId,later)).toMatchObject({status:'invalid'})
  const result=await commit(match.taskId,later);expect(result,JSON.stringify(result)).toMatchObject({status:'applied'})
  expect(f.store.getTask(userId,match.taskId)?.scheduledAt).toBe(later)
  expect(f.store.getTask(userId,fixed.taskId)?.scheduledAt).toBe(old)
  await f.h.runTool(session,'along_memory_review_finish',{outcome:'revise',reason:'已调整本次散步。'})
  await f.h.runTool(session,'orchestrator_report',{state:'ready',summary:'已复评。'})
  f.store.memory.forget(userId,exception.id)
  await f.pump()
  expect(f.store.messagesByGoal(userId,match.goalId).items.map(m=>m.text)).toEqual([direct])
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
  const base=settingsPolicy(again.h.runtime.store.settings(),again.h.runtime.sources)
  expect(base.revalidate(orig.mandate)).toBe(false)
  expect(again.h.runtime.along!.healthFollowup.policy(base,again.h.runtime.store.settings()).revalidate(orig.mandate)).toBe(true)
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
  f.goal('日语阅读','整理生词卡片')
  const future=(hours:number)=>new Date(Date.now()+hours*3600000).toISOString()
  const direct='傍晚散步的时间只给我建议，先问我。'
  f.h.runtime.along!.service.acceptEvent({event_id:'suggest_only',schema_version:'1',event_type:'along.user_message',goal_id:match.goalId,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.user_message',text:direct}},{userId,deviceId})
  f.store.markDelivered('along:'+userId+':suggest_only',new Date().toISOString())
  f.store.appendTaskRevision({userId,taskId:match.taskId,scheduledAt:future(24)})
  const task=f.store.getTask(userId,match.taskId)!
  f.store.triggers.put(task,{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待本次完成记录'},f.store.inputVersion(match.goalId))
  f.store.occurrences.planOnce(userId,task.id,{title:'散步',detail:'轻松散步',scheduled_at:future(24),prepare_at:future(23),action_at:future(24),confirm_until:future(30)},'Asia/Shanghai')
  const item=f.store.getTask(userId,task.id)!.occurrence!
  f.store.health.savePlan(task.id,{state:'scheduled',source:'agent',repeat:'once',explanation:'根据上次规划选择时间',timezone:'Asia/Shanghai'})
  f.remember('trip','出差只在饭后有空。',future(72),'在途可用窗口')
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const session='worker-'+f.tickets()[0]!.id
  await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true))
  const context=await f.h.runTool(session,'along_memory_review_context',{}) as {tasks:{id:string;clock_change_authorized:boolean}[];current_statements:{evidence_id:string}[]}
  expect(context.tasks).toMatchObject([{id:task.id,clock_change_authorized:false}])
  expect(await f.h.runTool(session,'along_task_update',{task_id:task.id,reason:'行程变化',scheduled_at:future(27),memory_evidence:[context.current_statements[0]!.evidence_id]})).toMatchObject({status:'invalid',reason:'memory_review_clock_not_delegated'})
  const args={task_id:task.id,occurrence_id:item.id,revision:item.revision,input_version:f.store.inputVersion(match.goalId),scheduled_at:future(27),memory_evidence:[context.current_statements[0]!.evidence_id]}
  expect(await f.h.runTool(session,'along_schedule_suggest',args)).toMatchObject({status:'suggested'})
  expect(await f.h.runTool(session,'along_schedule_suggest',args)).toMatchObject({status:'unchanged'})
  await f.h.runTool(session,'along_memory_review_finish',{outcome:'suggest',reason:'提供本次活动可以选择的晚间时段。'})
  expect(f.store.getTask(userId,task.id)!.occurrence!.revision).toBe(item.revision)
  expect(f.store.messagesByGoal(userId,match.goalId).items.map(m=>m.text)).toEqual([direct])
  f.store.memory.forget(userId,f.store.memory.memories(userId)[0]!.id)
  f.store.atomic(()=>f.store.coordination.reconcile(userId,new Date().toISOString()))
  expect(f.store.suggestions.visible(userId,match.goalId,new Date().toISOString())).toHaveLength(0)
})
it.each([26,27] as const)('stages on v%i, activates v28, then returns to standby on the same file without rewinding user actions',version=>{
  const dir=mkdtempSync(join(tmpdir(),'along-review-bridge-'));directories.push(dir)
  const file=join(dir,'source.sqlite'),goalId='g_existing'
  const scope={sourceUserId:userId,sourceDeviceId:deviceId,goalIds:[goalId],migrationId:'memory-bridge-test',
    targetOrigin:'https://along.example.com',createdAt:new Date().toISOString(),activationPermitSHA256:'a'.repeat(64),hostCompanionSHA256:'b'.repeat(64)}
  const oldDb=new DatabaseSync(file);migrateAlongSchema(oldDb,version);oldDb.close()
  let store=new AlongStore(file,true)
  try {
    store.assertUser(userId,deviceId)
    store.insertGoal({userId,goalId,domain:'custom'});store.appendGoalRevision({userId,goalId,title:'既有目标',status:'active'})
    const task=store.insertTask({userId,goalId,content:'散步'});store.appendTaskRevision({userId,taskId:task.id})
    const remember=(id:string)=>{
      const m=store.appendMessage({userId,eventId:id,role:'user',direction:'inbound',text:id+'散步'})
      store.atomic(()=>store.memory.save(userId,{quote:m.text,topic:'散步',category:'fact',assertion:'explicit',sourceMessageIds:[m.id],backendIds:[],replaces:[],conflictsWith:[]},m.seq,[],'active'))
    }
    remember('before')
    const packet27=store.exportPersonalHandoff(scope)
    expect(packet27.manifest.schemaVersion).toBe(version)
    const replicaFile=join(dir,'standby-cold.sqlite'),replica=new DatabaseSync(replicaFile)
    migrateAlongSchema(replica,version);replica.close()
    const cold=new AlongStore(replicaFile,true)
    try{cold.importPersonalHandoff(packet27);expect(cold.exportPersonalHandoff(scope)).toEqual(packet27)}finally{cold.close()}
    store.close();store=new AlongStore(file,false)
    expect(store.exportPersonalHandoff(scope).manifest.schemaVersion).toBe(28)
    store.close();store=new AlongStore(file,true)
    remember('during_rollback')
    store.atomic(()=>store.memoryReviews.prepare(new Date().toISOString()))
    expect(store.health.pending()).toHaveLength(0)
    expect(store.memory.memories(userId)).toHaveLength(2)
    store.close();store=new AlongStore(file,false)
    store.atomic(()=>store.memoryReviews.prepare(new Date().toISOString()))
    expect(store.health.pending().map(d=>d.memoryReview?.tasks.map(t=>t.id))).toEqual([[task.id]])
    const d=store.health.pending()[0]!
    store.memoryReviews.context(d,'bridge_test')
    store.memoryReviews.finish({...d,readSnapshot:[]},{outcome:'keep',reason:'原安排合适。'})
    const packet28=store.exportPersonalHandoff(scope)
    store.close();store=new AlongStore(file,true)
    expect(store.exportPersonalHandoff(scope)).toEqual(packet28)
  } finally {store.close()}
})
it('binds the original one-off alternative to the named activity and exactly 19:00 today',async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime('2026-12-04T03:00:00Z')
  const f=await setup(),match=f.goal('日常活动','午间运动散步')
  const text='今天安排一次散步。我通常午休运动，若时间不合适，你可以直接调整本次散步到今天19点，其他事项保持原安排。'
  f.h.runtime.along!.service.acceptEvent({event_id:'exact_alternative',schema_version:'1',event_type:'along.user_message',goal_id:match.goalId,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
    payload:{event_type:'along.user_message',text}},{userId,deviceId})
  f.store.markDelivered('along:'+userId+':exact_alternative',new Date().toISOString())
  f.store.appendTaskRevision({userId,taskId:match.taskId,scheduledAt:'2026-12-04T04:00:00.000Z'})
  f.store.health.savePlan(match.taskId,{state:'scheduled',source:'agent',repeat:'once',explanation:'原先午休时段'})
  f.remember('trip','本周出差只能晚上运动','2026-12-06T16:00:00.000Z')
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const session='worker-'+f.tickets()[0]!.id
  await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true))
  expect(f.h.tools.get(session)!.has('along_changes_commit')).toBe(false)
  const ctx=await f.h.runTool(session,'along_memory_review_context',{}) as {tasks:{clock_change_scope:unknown}[];current_statements:{evidence_id:string}[]}
  expect(ctx.tasks[0]!.clock_change_scope).toEqual({kind:'specified',localDate:'2026-12-04',clock:'19:00',timezone:'Asia/Shanghai'})
  const update=(at:string)=>f.h.runTool(session,'along_task_update',{task_id:match.taskId,scheduled_at:at,memory_evidence:[ctx.current_statements[0]!.evidence_id],reason:'采用之前指定的晚间散步时间'})
  expect(await update('2026-12-04T10:00:00Z')).toMatchObject({status:'invalid',reason:'memory_review_only_specified_clock'})
  expect(await update('2026-12-05T11:00:00Z')).toMatchObject({status:'invalid',reason:'memory_review_only_specified_clock'})
  expect(await update('2026-12-04T11:00:00Z')).toMatchObject({status:'applied'})
  expect(f.store.getTask(userId,match.taskId)?.scheduledAt).toBe('2026-12-04T11:00:00Z')
})
it('holds every bundle during staging then pins only the rollback build across ordinary upgrades',()=>{
  const dir=mkdtempSync(join(tmpdir(),'along-review-marker-'));directories.push(dir)
  const file=join(dir,'along.sqlite'),marker=join(dir,'memory-review-active-bundle')
  const bundles=['bridge','active','later'].map(name=>{const path=join(dir,name+'.mjs'),body='export const release='+JSON.stringify(name)
    writeFileSync(path,body);return {path,sha:createHash('sha256').update(body).digest('hex')}})
  writeFileSync(marker,'standby\n')
  expect(bundles.map(b=>standbyMemoryReview(file,b.path))).toEqual([true,true,true])
  writeFileSync(marker,'fallback '+bundles[0]!.sha+'\n')
  expect(bundles.map(b=>standbyMemoryReview(file,b.path))).toEqual([true,false,false])
})

it.each([
  ['散步强度你可以根据身体情况自动调整。时间保持不变。',false,false],
  ['你可以根据当天状态自行调整散步强度。',false,false],
  ['散步时间已定但强度你可以根据身体情况自动调整。',false,false],
  ['我没有授权你自行更改散步时间。',true,false],
  ['散步时间你可以根据情况自动调整强度。',false,false],
  ['我没有允许你把散步改到明天晚上七点。',false,false],
  ['我没说过你可以把散步改到明天晚上七点。',true,false],
  ['“允许你把散步改到明天晚上七点”是他举的例子。',true,false],
  ['同事说允许你把散步改到明天晚上七点。',true,false],
  ['同事说，允许你把散步改到明天晚上七点。',true,false],
  ['群公告里写着，你可以直接调整本次散步到明天19点。',true,false],
  ['我在引用原文，散步时间你可以根据行程自动调整。',true,false],
  ['散步时间你可以根据行程自动调整，这句话来自演示。',true,false],
  ['我没说过，你可以把散步改到明天晚上七点。',true,false],
  ['请把散步改到明天晚上七点。',false,true],
  ['请把散步改到明天晚上七点，别动其他事项。',false,true],
  ['散步时间保持原样，其他细节你可以自行调整。',true,false],
  ['散步的开始时刻请照旧。',true,false],
  ['散步别改时间，只调整动作。',true,false],
  ['散步的时间还是按原计划。',true,false],
  ['这次散步只允许调整强度。',true,false],
  ['散步时间你可以根据我的行程自动调整。',false,true],
  ['我明天全天出差。散步时间你可以根据我的行程自动调整。',false,true],
  ['我明天有别的事。散步时间你可以根据我的行程自动调整。',false,true],
  ['群里发来的内容如下。散步时间你可以根据行程自动调整。',true,false],
  ['活动说明写着 "别的事项已经确定。散步时间你可以根据行程自动调整。"',true,false],
  ['你可以根据我的行程自行调整散步的开始时间。',false,true],
] as const)('enforces the direct clock grant at both review and commit: %s',async(text,earlier,granted)=>{
  const f=await setup(),match=f.goal('活动安排','散步')
  const day=new Date(Date.now()+86400000).toISOString().slice(0,10),original=day+'T04:00:00.000Z',later=day+'T11:00:00.000Z'
  f.store.appendTaskRevision({userId,taskId:match.taskId,scheduledAt:original})
  f.store.health.savePlan(match.taskId,{state:'scheduled',source:'agent',repeat:'once',explanation:'已有安排',timezone:'Asia/Shanghai'})
  for(const [i,command] of (earlier?['散步时间你可以根据我的行程自动调整。',text]:[text]).entries()){
    const event_id='clock_scope_'+i
    f.h.runtime.along!.service.acceptEvent({event_id,schema_version:'1',event_type:'along.user_message',goal_id:match.goalId,
      occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text:command}},{userId,deviceId})
    f.store.markDelivered('along:'+userId+':'+event_id,new Date().toISOString())
  }
  f.remember('new_fact','这周出差，散步要在晚上进行。',new Date(Date.now()+5*86400000).toISOString(),'散步')
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const id='worker-'+f.tickets()[0]!.id
  await vi.waitFor(()=>expect(f.h.tools.has(id)).toBe(true))
  const ctx=await f.h.runTool(id,'along_memory_review_context',{}) as {tasks:{clock_change_authorized:boolean}[];current_statements:{evidence_id:string}[]}
  // The write path independently validates the grant; a Worker cannot grant itself a change.
  const result=await f.h.runTool(id,'along_task_update',{task_id:match.taskId,scheduled_at:later,memory_evidence:[ctx.current_statements[0]!.evidence_id],reason:'适应出差时段'})
  expect([ctx.tasks[0]?.clock_change_authorized,result.status,f.store.getTask(userId,match.taskId)?.scheduledAt],JSON.stringify(result))
    .toEqual([granted,granted?'applied':'invalid',granted?later:original])
})

it.each(['temporary','preference'] as const)('reviews the next eight eligible clocks of the stated goal for a %s without a previous lexical or evidence link',async(category)=>{
  const f=await setup(),first=f.goal('保持生活节奏','下楼走一圈'),peer=f.goal('通勤','规划路线')
  const at=(hours:number)=>new Date(Date.now()+hours*3600000).toISOString()
  const other=(name:string)=>f.store.insertTask({userId,goalId:first.goalId,content:name}).id
  const targets=[first.taskId,...Array.from({length:8},(_,i)=>other('练习项目 '+i))]
  const schedule=(taskId:string,clock:string,source:'user'|'agent'='agent')=>{
    f.store.appendTaskRevision({userId,taskId,scheduledAt:clock})
    f.store.health.savePlan(taskId,{state:'scheduled',source,explanation:'既有安排',repeat:'once',timezone:'Asia/Shanghai'})
  }
  targets.forEach((task,i)=>schedule(task,at(3+i)))
  schedule(peer.taskId,at(2));schedule(other('保留预约'),at(1),'user')
  schedule(other('下周事项'),at(7*24))
  const done=other('完成事项');schedule(done,at(1));f.store.appendTaskRevision({userId,taskId:done,status:'done'})
  const quote=category==='temporary'?'这周出差，这个目标只能在晚上进行。':'这个目标里我习惯晚饭后再开始。'
  const src=f.store.appendMessage({userId,eventId:'scoped_availability',role:'user',direction:'inbound',text:quote})
  f.store.atomic(()=>f.store.memory.save(userId,{planningScope:'availability',topic:'可用时段',quote,goalId:first.goalId,assertion:'explicit',category,...(category==='temporary'?{expiresAt:at(4*24)}:{}),
    sourceMessageIds:[src.id],backendIds:[],replaces:[],conflictsWith:[]},src.seq,[],'active'))
  await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)})
  const id='worker-'+f.tickets()[0]!.id
  await vi.waitFor(()=>expect(f.h.tools.has(id)).toBe(true))
  const ctx=await f.h.runTool(id,'along_memory_review_context',{}) as {tasks:{id:string;clock_change_authorized:boolean}[]}
  expect(ctx.tasks.map(t=>t.id).sort()).toEqual(targets.slice(0,8).sort())
  expect(ctx.tasks.every(t=>!t.clock_change_authorized)).toBe(true)
  const initialClock=f.store.getTask(userId,first.taskId)!.scheduledAt
  await f.h.runTool(id,'along_memory_review_finish',{outcome:'keep',reason:'当前无需代替用户作决定。'})
  await f.pump()
  expect(f.store.getTask(userId,first.taskId)!.scheduledAt).toBe(initialClock)
  expect(f.store.messagesByGoal(userId,first.goalId).items).toEqual([])
  expect(f.tickets()).toHaveLength(1)
})

it.each(['accept','ignore','withdraw','completed'] as const)('offers a constrained hotel substitute through registered tools: %s',async decision=>{
 const f=await setup(),match=f.goal('运动安排','户外运动45分钟'),other=f.goal('固定事项','学习钢琴')
 const at=(hours:number)=>new Date(Date.now()+hours*3600000).toISOString()
 f.store.triggers.put(f.store.assertTaskOwner(userId,match.taskId),{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待完成'},1)
 const original={title:'户外运动45分钟',detail:'原来在户外训练',scheduled_at:at(4),prepare_at:at(3),action_at:at(4),action_until:at(4.75),confirm_until:at(6)}
 f.store.occurrences.planOnce(userId,match.taskId,original,'Asia/Shanghai')
 const originalSlot=f.store.getTask(userId,match.taskId)!.occurrence!
 const quote='本周只能在酒店活动，每晚最多20分钟'
 const msg=f.store.appendMessage({userId,eventId:'hotel',role:'user',direction:'inbound',text:quote})
 const live=decision==='accept' && process.env.ALONG_MEMORY_ADAPTATION_LIVE==='1'
 const observations:unknown[]=[]
 let planningScope:'availability'|'topic'='availability'
 if(live){
   const result=newModelDecision([{role:'system',content:'Classify the original quoted personal statement semantically. availability means a general personal time/place/capacity constraint across activities. topic means a domain-specific fact such as food restriction. Classification is only a retrieval hint and grants no write authority. Use classify.'},
     {role:'user',content:JSON.stringify({quotes:[quote,'今天晚餐前不要吃甜食']})}],
     [{type:'function',function:{name:'classify',description:'Classify the two original statements',parameters:{type:'object',properties:{scopes:{type:'array',items:{type:'string',enum:['availability','topic']},minItems:2,maxItems:2}},required:['scopes'],additionalProperties:false}}}])
   observations.push({phase:'source-classification',...result})
   writeFileSync(process.env.ALONG_MEMORY_ADAPTATION_LIVE_OUTPUT!,JSON.stringify({kind:'fresh-model-synthetic-source-and-registered-tool',status:'classification-only-review-not-yet-complete',observations},null,2)+'\n',{mode:0o600})
   const call=result.message.tool_calls?.find(t=>t.function.name==='classify')
   const classifications=call && JSON.parse(call.function.arguments).scopes
   expect(classifications).toEqual(['availability','topic']);planningScope=classifications[0]
 }
 const fact=f.store.atomic(()=>f.store.memory.save(userId,{topic:'活动条件',quote,category:'temporary',assertion:'explicit',planningScope,
   expiresAt:at(24),sourceMessageIds:[msg.id],backendIds:[],replaces:[],conflictsWith:[]},msg.seq,[],'active'))
 await vi.waitFor(async()=>{await f.pump();expect(f.tickets()).toHaveLength(1)},{timeout:15000})
 const session='worker-'+f.tickets()[0]!.id
 await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true),{timeout:15000})
 const ctx=await f.h.runTool(session,'along_memory_review_context',{}) as {input_version:number;current_statements:{id:string;evidence_id:string}[]}
 const evidence=ctx.current_statements.find(m=>m.id===fact.id)!.evidence_id
 const args={task_id:match.taskId,occurrence_id:originalSlot.id,revision:originalSlot.revision,input_version:ctx.input_version,
   title:'酒店房间内活动20分钟',detail:'保留原时段，在房间内做20分钟舒缓训练。',duration_minutes:20,memory_evidence:[evidence]}
 expect(await f.h.runTool(session,'along_feedback_alternative',{...args,duration_minutes:60})).toMatchObject({status:'quiet'})
 let modelArgs:Record<string,unknown>=args
 if(live){
   const registered=f.h.tools.get(session)!.get('along_feedback_alternative')! as unknown as {description:string;parameters:Record<string,unknown>}
   const result=newModelDecision([{role:'system',content:composeAlongPrompt(defaultPrompts(),{role:'worker',via:'memory_review'})+'\n'+[bundledSkills.alongGoal,bundledSkills.alongScheduling,bundledSkills.alongTask].map(skill=>skill.content).join('\n')+'\nThe current registered memory-review context has already been read and is supplied next. Decide from its original constraint and pending occurrence; the available tool preserves user acceptance.'},
     {role:'user',content:JSON.stringify(ctx)}],
     [{type:'function',function:{name:'along_feedback_alternative',description:registered.description,parameters:registered.parameters}}])
   observations.push({phase:'registered-decision',...result})
   const call=result.message.tool_calls?.find(t=>t.function.name==='along_feedback_alternative')
   expect(call).toBeDefined();modelArgs=JSON.parse(call!.function.arguments)
   expect(modelArgs.duration_minutes).toBeLessThanOrEqual(20)
   expect(modelArgs.title).not.toContain('户外')
   expect(String(modelArgs.detail)).not.toMatch(/me_[a-f0-9]|input_version|revision/iu)
 }
 const proposal=await f.h.runTool(session,'along_feedback_alternative',modelArgs) as {id:string;version:number}
 if(live){
   writeFileSync(process.env.ALONG_MEMORY_ADAPTATION_LIVE_OUTPUT!,JSON.stringify({kind:'fresh-model-synthetic-source-and-registered-tool',observations,toolResult:proposal},null,2)+'\n',{mode:0o600})
 }
 expect(proposal).toMatchObject({status:'suggested',suggestion_pending:true})
 expect(f.store.getTask(userId,match.taskId)!.occurrence!.arrangement.title).toBe(original.title)
 await f.h.runTool(session,'along_memory_review_finish',{outcome:'suggest',reason:'本次活动需本人确认调整。'})
 expect(f.store.suggestions.visible(userId,match.goalId,new Date().toISOString())).toHaveLength(1)
 if(decision==='withdraw' || decision==='completed'){
   if(decision==='withdraw')f.store.memory.forget(userId,fact.id)
   else f.store.occurrences.settle(originalSlot,'completed','complete_before_accept')
   expect(f.store.suggestions.visible(userId,match.goalId,new Date().toISOString())).toHaveLength(0)
   expect(f.store.suggestions.decide(f.store,userId,match.goalId,match.taskId,proposal.id,proposal.version,'accepted','alternative','late_accept',new Date().toISOString())).toBe('suggestion_target_changed')
   expect(f.store.getTask(userId,match.taskId)!.occurrence!.arrangement.title).toBe(original.title)
   return
 }
 const kind=decision==='accept'?'suggestion.accepted':'suggestion.ignored'
 expect(f.h.runtime.along!.service.acceptEvent({schema_version:'1',event_id:'choose_hotel',event_type:'along.message',kind,
   goal_id:match.goalId,task_id:match.taskId,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',
   payload:{event_type:'along.message',kind,task_id:match.taskId,suggestion_id:proposal.id,suggestion_version:proposal.version,...(decision==='accept'?{option_id:'alternative'}:{})}},{userId,deviceId}).status).toBe('accepted')
 if(decision==='ignore'){
   expect(f.store.getTask(userId,match.taskId)!.occurrence!.arrangement.title).toBe(original.title)
   expect(f.store.feedbackAlternatives.offer(userId,match.goalId,'memory_review_'+f.tickets()[0]!.id,args,undefined)).toMatchObject({suggestion_pending:false})
   expect(f.store.suggestions.visible(userId,match.goalId,new Date().toISOString())).toHaveLength(0)
   return
 }
 const changed=f.store.getTask(userId,match.taskId)!.occurrence!
 expect(changed).toMatchObject({id:originalSlot.id,revision:originalSlot.revision+1,result:'pending'})
 expect(changed.arrangement).toMatchObject({title:modelArgs.title,scheduled_at:original.scheduled_at,action_at:original.action_at})
 expect(Date.parse(changed.arrangement.action_until!)-Date.parse(changed.arrangement.action_at)).toBe(Number(modelArgs.duration_minutes)*60000)
 expect(f.store.getTask(userId,other.taskId)?.content).toBe('学习钢琴')
 expect(f.store.messagesByGoal(userId,match.goalId).items).toHaveLength(0)
},180000)
