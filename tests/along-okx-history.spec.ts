/** Synthetic data through actual Runtime/API/registered tools. No account, network, phone or model fixture success claim. */
import {afterEach,expect,it,vi} from 'vitest'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {Store} from '../src/app/store.ts'
import {startRuntime,type Host} from './fixtures/host.ts'
import {alongKind} from '../src/sources/along.ts'
import {OKXHistoryReportSchema,okxHistoryResultText} from '../src/along/okx-history.ts'
import {SOURCE_CAPABILITY,SourceEventSchema} from '../src/along/source-state.ts'
import {migrateAlongSchema} from '../src/along/migrate.ts'
import {ALONG_SCHEMA_VERSION} from '../src/along/schema.ts'
let host:Host|undefined
const dirs:string[]=[]
afterEach(async()=>{vi.restoreAllMocks();await host?.stop();host=undefined;for(const p of dirs.splice(0))rmSync(p,{recursive:true,force:true})})
const userId='u_1234abcd',deviceId='d_1234abcd'
const fixture=JSON.parse(readFileSync(new URL('./fixtures/okx-history-report.json',import.meta.url),'utf8'))
function report(now=Date.now()) {
 const value=structuredClone(fixture),shift=now-Date.parse(value.windowEnd)
 for(const field of ['windowStart','windowEnd'])value[field]=new Date(Date.parse(value[field])+shift).toISOString()
 for(const rows of [value.sampleFills,value.sampleBills])for(const row of rows)row.ts=String(Number(row.ts)+shift)
 return value
}
async function setup(dir?:string,planning=false){
 if(dir){const db=new Store(join(dir,'orchestrator.sqlite'));db.saveSettings({...db.settings(),eval:{...db.settings().eval,mode:'auto'},sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},policy:{...db.settings().policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}});db.close()}
 const h=host=dir?await startRuntime(undefined,{dir}):await startRuntime(s=>s.saveSettings({...s.settings(),sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}}}));if(!dir)h.runtime.sources.register(alongKind)
 const settings=h.runtime.store.settings();h.runtime.store.saveSettings({...settings,sources:{along:{enabled:true,config:{}},github:{enabled:false,config:{}}},policy:{...settings.policy,sources:{along:{allowed:[{id:userId}],admission:{}}}}})
 const along=h.runtime.along!,store=along.service.alongStore;store.assertUser(userId,deviceId)
 const goal=store.insertGoal({userId,domain:'custom'});store.appendGoalRevision({userId,goalId:goal.id,title:'观察OKX交易与账单以复核策略',context:['真实用户希望分析实际交易与策略效果，规则尚未提供'],status:'active'});store.ensureInputVersion(userId,goal.id)
 along.service.acceptEvent({event_id:'original_goal',schema_version:'1',event_type:'along.user_message',goal_id:goal.id,occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text:'请读取我的只读账户成交和账单分析策略，策略规则我稍后提供。'}},{userId,deviceId})
 if(!planning)store.markDelivered('along:'+userId+':original_goal',new Date().toISOString());store.replaceGoalDataSources(userId,goal.id,[{provider:'okx',reason:'用户希望分析真实成交和账单'}])
 const tasks=(planning?[]:['导出旧成交材料','本人整理策略规则']).map(content=>{const t=store.insertTask({userId,goalId:goal.id,content});store.appendTaskRevision({userId,taskId:t.id});return store.getTask(userId,t.id)!})
 const headers={'x-along-bridge':'1','x-along-bridge-token':along.bridgeToken,'x-along-user':userId,'x-along-device':deviceId}
 const fact={event_id:'summary_ready',goal_id:goal.id,provider:'okx',generation:1,revision:1,state:'ready',capabilities:['trading_account_summary'],occurred_at:new Date().toISOString(),reference:'summary_ref'}
 const source=(patch:Record<string,unknown>={})=>h.alongApi('POST','source-events',{...fact,...patch},headers)
 const worker=async(via:string)=>{await vi.waitFor(async()=>{await h.runtime.pump();await h.runtime.idle();expect(h.runtime.store.tickets.list().some(t=>t.mandate.basis.via===via&&!t.ended),'waiting for '+via+' tickets:'+JSON.stringify(h.runtime.store.tickets.list().map(t=>({via:t.mandate.basis.via,ended:t.ended})))).toBe(true)},{timeout:10_000});const t=h.runtime.store.tickets.list().find(t=>t.mandate.basis.via===via&&!t.ended)!;const session='worker-'+t.id;await vi.waitFor(()=>expect(h.tools.has(session)).toBe(true));return {ticket:t,session}}
 const commit=(session:string,ops:unknown[],key:string)=>h.runTool(session,'along_changes_commit',{idempotency_key:key,base_revision:store.getGoal(userId,goal.id)!.currentRevision,input_version:store.inputVersion(goal.id),reason:'根据真实能力补充独立分析，保全原人工行为',ops})
 return {h,along,store,goal,tasks,headers,fact,source,worker,commit}
}
function publicWebFixture(h:Host){
 const search=vi.fn(async()=>({sources:[],truncated:false})),fetch=vi.fn(async()=>({url:'https://www.deepseek.com/method',statusCode:200,body:{kind:'text',content:'public fixture'},truncated:false}))
 const original=h.ctx.get.bind(h.ctx)
 vi.spyOn(h.ctx,'get').mockImplementation((name:string)=>name==='web'?{search,fetch}:name==='settings'?{describe:()=>[{ns:'web',value:{searchProvider:'deepseek-search-api',fetchProvider:'deepseek-fetch-api'}},{ns:'web-deepseek-api',value:{sendOriginalQuestion:false}}]}:original(name))
 return {search,fetch}
}
async function readyHistory(dir?:string,declareHistory=true){
 const f=await setup(dir);const publicWeb=declareHistory?undefined:publicWebFixture(f.h);expect(await f.source()).toMatchObject({status:200,body:{status:'accepted'}})
 const summary=await f.worker('source_review');await f.h.runTool(summary.session,'along_source_review_context',{})
 expect(await f.commit(summary.session,f.tasks.map(t=>({op:'task.update',task_id:t.id,base_revision:1,fields:{trigger:{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'此人工材料尚需本人提供'}}})),'summary_wait')).toMatchObject({status:'applied'})
 await f.h.runTool(summary.session,'along_source_review_finish',{outcome:'need_data',reason:'摘要不含成交和账单，原人工任务保持待提供',needs:['成交和账单明细及策略规则']});await f.h.runTool(summary.session,'orchestrator_report',{state:'ready',summary:'保留人工任务等待，未假造收益分析'})
 const historyFact={event_id:'history_ready',revision:2,reference:'history_ref',capabilities:['trading_account_summary','trading_history']}
 expect(await f.source(historyFact)).toMatchObject({status:200,body:{status:'accepted'}})
 const history=await f.worker('source_review');expect(history.ticket.id).not.toBe(summary.ticket.id)
 expect(await f.h.runTool(history.session,'along_source_review_context',{})).toMatchObject({review:{legacy_task_ids:[]},source:{private_data_read:false,available_reports:[{capability:'trading_history'}]}})
 expect(await f.commit(history.session,[{op:'task.create',content:'依据成交与账单报告复核实际费用与已观测盈亏分量',trigger:declareHistory?{kind:'event',actor:'agent',capability:'research',repeat:'on_change',conditions:[{kind:'source_ready',provider:'okx',capability:'trading_history'}]}:{kind:'immediate',actor:'agent',capability:'research'}}],'history_task')).toMatchObject({status:'applied'})
 await f.h.runTool(history.session,'along_source_review_finish',{outcome:'revise',reason:'单独创建只读历史分析；原人工材料与规则仍待本人'});await f.h.runTool(history.session,'orchestrator_report',{state:'ready',summary:'历史能力分析任务已持久化'})
 const due=await f.worker('task_due');await f.h.runTool(due.session,'along_task_context',{})
 const read=await f.h.runTool(due.session,'along_source_read',{provider:'okx',capability:'trading_history',max_age_seconds:1800})
 expect(read).toMatchObject({state:'pending',capability:'trading_history'})
 const data=report();const deliver=(patch:Record<string,unknown>={})=>f.h.alongApi('POST','source-read-results',{request_id:read.request_id,state:'ready',generation:1,revision:2,observed_at:data.windowEnd,reference:'history_ref',data,...patch},f.headers)
 return {...f,historyFact,due,read,data,deliver,publicWeb}
}
it('validates the real Host fixture and does not permit incomplete or raw payloads to claim a full history report',()=>{
 expect(SOURCE_CAPABILITY.parse('trading_history')).toBe('trading_history');expect(OKXHistoryReportSchema.parse(fixture)).toEqual(fixture)
 const bad=structuredClone(fixture);bad.coverage.streams[0].status='truncated';bad.coverage.streams[0].reason='page_limit';expect(OKXHistoryReportSchema.safeParse(bad).success).toBe(false)
 bad.coverage.complete=false;expect(OKXHistoryReportSchema.safeParse(bad).success).toBe(true)
 for(const capabilities of [[],['trading_history','trading_history'],['unregistered']])expect(SourceEventSchema.safeParse({event_id:'e',goal_id:'g',provider:'okx',generation:1,revision:1,state:'ready',capabilities,occurred_at:new Date().toISOString(),reference:'r'}).success).toBe(false)
 const text=okxHistoryResultText(fixture,'缺少策略规则时不能做因果归属。');expect(text).toContain('9.9');expect(text).toContain('USDT');expect(text).toContain('不是全账户净收益');expect(text).not.toContain(fixture.sampleBills[0].billId)
})
it('exposes both attested windows on the existing scoped source tool',async()=>{
 const f=await readyHistory()
 expect(await f.deliver()).toMatchObject({body:{status:'accepted',state:'ready'}})
 const args={provider:'okx',capability:'trading_history',max_age_seconds:1800}
 expect(await f.h.runTool(f.due.session,'along_source_read',args)).toMatchObject({
  state:'ready',memory_observation:{data:{trend:{status:'insufficient',reason:'no_equal_length_complete_window'}}}})
 await f.h.runTool(f.due.session,'along_task_finish',{outcome:'keep',types:[],reason:'已读取首个完整窗口',
  text:'已有一个可复核观察窗口。',source_request_id:f.read.request_id})
 await f.h.runTool(f.due.session,'orchestrator_report',{state:'ready',summary:'首个授权窗口分析结束。'})
 const newReport=report(Date.parse(f.data.windowEnd)+1000)
 expect(await f.source({...f.historyFact,event_id:'new_trade_window',revision:3,reference:'new_history_window'}))
  .toMatchObject({body:{status:'accepted'}})
 const next=await f.worker('task_due')
 expect(next.ticket.id).not.toBe(f.due.ticket.id)
 await f.h.runTool(next.session,'along_task_context',{})
 const pending=await f.h.runTool(next.session,'along_source_read',args)
 expect(pending).toMatchObject({state:'pending',capability:'trading_history'})
 expect(await f.deliver({request_id:pending.request_id,revision:3,reference:'new_history_window',observed_at:newReport.windowEnd,data:newReport}))
  .toMatchObject({body:{status:'accepted',state:'ready'}})
 const renewed=await f.h.runTool(next.session,'along_source_read',args)
 expect(renewed).toMatchObject({state:'ready',memory_observation:{data:{trend:{status:'active',windowsOverlap:true,
  previous:{end:f.data.windowEnd,revision:2},current:{end:newReport.windowEnd}}}}})
 expect(JSON.stringify(renewed.memory_observation)).not.toContain(newReport.sampleFills[0].billId)
},30_000)
it('new history after a completed summary review dispatches once, reads actual scoped data and saves private research without a fake web source',async()=>{
 const f=await readyHistory();expect(await f.deliver()).toMatchObject({status:200,body:{status:'accepted',state:'ready'}})
 const ready=await f.h.runTool(f.due.session,'along_source_read',{provider:'okx',capability:'trading_history',max_age_seconds:1800});expect(ready).toMatchObject({state:'ready',data:{totals:f.data.totals}})
 expect(ready.memory_observation).toMatchObject({kind:'observation',attributeKey:'okx.trading_history',
  goalId:f.goal.id,sourceIds:[f.read.request_id],evidence_id:expect.stringMatching(/^me_/),
  data:{fillCount:f.data.totals.fills,complete:f.data.coverage.complete}})
 expect(JSON.stringify(ready.memory_observation)).not.toContain(f.data.sampleBills[0].billId)
 const sourceScope=f.along.healthFollowup.sourceScope(f.due.ticket.id)
 expect(f.along.memory.sourceObservation({...sourceScope,goalId:'another_goal'},String(f.read.request_id))).toBeUndefined()
 await expect(f.h.runTool(f.due.session,'along_task_finish',{outcome:'keep',types:[],reason:'不允许省略实际私有证据',text:'即使是文字也不能跳过读取证明'})).rejects.toThrow('actual fresh source_request_id')
 const finish={outcome:'keep',types:[],reason:'已根据真实报告保存费用分量与覆盖限制，策略归属仍需本人',text:'普通交易分量不能代表全账户收益；需要本人提供策略规则和映射再比较策略。',source_request_id:f.read.request_id}
 expect(await f.h.runTool(f.due.session,'along_task_finish',finish)).toMatchObject({status:'recorded',reused:false});expect(await f.h.runTool(f.due.session,'along_task_finish',finish)).toMatchObject({status:'recorded',reused:true})
 await f.h.runTool(f.due.session,'orchestrator_report',{state:'ready',summary:'授权报告分析已回原任务详情，未做完整策略收益推断'})
 const task=f.store.goalDetail(userId,f.goal.id).tasks.find(t=>!f.tasks.some(old=>old.id===t.id))!;expect(task.status).toBe('open');expect(f.store.taskExecution(userId,task.id)).toMatchObject({count:1,records:[{kind:'research',outcome:'researched'}]})
 const result=f.store.syncPage(userId,0,200).items.find(i=>i.kind==='message'&&i.taskId===task.id)!;expect(result.payload).toMatchObject({notification:{kind:'task_result'},text:expect.stringContaining('普通交易账单盈亏分量10')});
 expect(f.store.taskExecution(userId,task.id).records[0]?.recommendationEventId).toBe((result.payload as {notification:{event_id:string}}).notification.event_id);expect(result.payload).not.toHaveProperty('recommendation');expect(JSON.stringify(result)).not.toContain(f.data.sampleBills[0].billId)
 expect(f.store.conversationContextPage(userId,f.goal.id,undefined,100).items.filter(m=>m.audience==='conversation').map(m=>m.eventId)).toEqual(['original_goal'])
 for(const old of f.tasks){expect(f.store.getTask(userId,old.id)).toMatchObject({content:old.content,status:'open'});expect(f.store.taskExecution(userId,old.id).count).toBe(0)}
 for(let i=0;i<3;i++){expect(await f.source(f.historyFact)).toMatchObject({status:200});await f.h.runtime.pump()}
 expect(f.h.runtime.store.tickets.list().filter(t=>t.mandate.basis.via==='source_review')).toHaveLength(2);expect(f.store.taskExecution(userId,task.id).count).toBe(1)
 // Later source loss does not fabricate another execution or erase the already completed historical receipt.
 await f.source({event_id:'revoked',revision:3,state:'revoked',capabilities:[],reference:'revoked_ref'});expect(f.store.taskExecution(userId,task.id).count).toBe(1)
},30_000)
it.each(['missing','summary','foreign','stale','revoked','cancelled'])('rejects %s history result evidence without completing the research or old human actions',async kind=>{
 const f=await readyHistory();expect(await f.deliver()).toMatchObject({body:{status:'accepted',state:'ready'}})
 let request=f.read.request_id
 if(kind==='missing')request='sread_missing'
 if(kind==='summary'){
  request=(await f.h.runTool(f.due.session,'along_source_read',{provider:'okx',capability:'trading_account_summary',max_age_seconds:1800})).request_id
  expect(await f.deliver({request_id:request,data:{tradingEquityUsd:100,assetCount:1,positionCount:1}})).toMatchObject({body:{state:'ready'}})
 }
 if(kind==='foreign'){
  const scope=f.along.healthFollowup.sourceScope(f.due.ticket.id);request=f.store.sources.createRead({...scope,taskId:f.tasks[0]!.id,taskRevision:f.store.getTask(userId,f.tasks[0]!.id)!.currentRevision,executionKey:'foreign_occurrence'},{provider:'okx',capability:'trading_history',max_age_seconds:1800}).request_id
  expect(await f.deliver({request_id:request})).toMatchObject({body:{state:'ready'}})
 }
 if(kind==='stale'){
  // Preserve actual observation time rather than weakening the freshness bound.
  await f.source({event_id:'source_update',revision:3,reference:'new_ref',capabilities:['trading_account_summary','trading_history']})
 }
 if(kind==='revoked')await f.source({event_id:'revoke',revision:3,state:'revoked',capabilities:[],reference:'gone'})
 if(kind==='cancelled'){
  const scope=f.along.healthFollowup.sourceScope(f.due.ticket.id);f.store.appendTaskRevision({userId,taskId:scope.taskId,status:'cancelled',originEventId:'genuine_stop_fixture'})
 }
 let refused=false
 try{const result=await f.h.runTool(f.due.session,'along_task_finish',{outcome:'keep',types:[],reason:'不能凭错误读取证据完成',text:'这不是可授权的新鲜历史分析',source_request_id:request});refused=result.status!=='recorded'}catch{refused=true}
 expect(refused).toBe(true)
 for(const old of f.tasks)expect(f.store.taskExecution(userId,old.id).count).toBe(0)
 const task=f.store.goalDetail(userId,f.goal.id).tasks.find(t=>!f.tasks.some(old=>old.id===t.id))!;expect(f.store.taskExecution(userId,task.id).count).toBe(0)
},30_000)
it('refuses fake recent observation timestamps and malformed history even from an authenticated Host callback',async()=>{
 const f=await readyHistory();expect(await f.deliver({observed_at:new Date(Date.parse(f.data.windowEnd)+1000).toISOString()})).toMatchObject({status:400});expect(await f.deliver({data:{...f.data,apiKey:'forbidden'}})).toMatchObject({status:400});expect(await f.deliver()).toMatchObject({status:200,body:{state:'ready'}})
},30_000)
it('migrates schema14 review metadata without altering old business rows or erasing completed summary reviews',()=>{
 const dir=mkdtempSync(join(tmpdir(),'okx-history-schema-'));dirs.push(dir);const db=new DatabaseSync(join(dir,'db'));migrateAlongSchema(db)
 const at=new Date().toISOString()
 db.prepare('INSERT INTO user(id,name,device_id,created_at) VALUES(?,?,?,?)').run(userId,'synthetic',deviceId,at)
 db.prepare('INSERT INTO goal(id,user_id,domain,status,current_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run('g_old',userId,'custom','active',1,at,at)
 db.prepare('INSERT INTO health_dispatch(event_id,user_id,goal_id,input_version,snapshot,result,created_at) VALUES(?,?,?,?,?,?,?)').run('old_review',userId,'g_old',1,'[]','{"outcome":"keep"}',at)
 db.prepare('INSERT INTO source_goal_review(event_id,provider,source_event_id,generation,revision,reference,device_id,legacy_tasks,original_task_ids) VALUES(?,?,?,?,?,?,?,?,?)').run('old_review','okx','old_source',1,1,'old_ref',deviceId,'[]','[]')
 const before=db.prepare('select * from goal').all();db.exec('ALTER TABLE source_goal_review DROP COLUMN capabilities');db.prepare("UPDATE meta SET value='14' WHERE key='schema_version'").run()
 migrateAlongSchema(db);expect(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value).toBe(String(ALONG_SCHEMA_VERSION));expect(db.prepare('pragma table_info(source_goal_review)').all().find(x=>x.name==='capabilities')?.dflt_value).toBe(`'["trading_account_summary"]'`);expect(db.prepare('select * from goal').all()).toEqual(before);expect(db.prepare('select capabilities from source_goal_review where event_id=?').get('old_review')?.capabilities).toBe('["trading_account_summary"]');expect(db.prepare('select result from health_dispatch where event_id=?').get('old_review')?.result).toBe('{"outcome":"keep"}');db.close()
})

it('keeps completed private history execution and capability-review deduplication across an actual Runtime restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'okx-history-runtime-'));dirs.push(dir)
 const f=await readyHistory(dir);await f.deliver()
 await f.h.runTool(f.due.session,'along_task_finish',{outcome:'keep',types:[],reason:'已读取并保存受限历史报告',text:'策略规则仍需本人提供，不能把交易分量当账户收益。',source_request_id:f.read.request_id})
 await f.h.runTool(f.due.session,'orchestrator_report',{state:'ready',summary:'有证据的历史结果已保存'})
 const task=f.store.goalDetail(userId,f.goal.id).tasks.find(t=>!f.tasks.some(old=>old.id===t.id))!;expect(f.store.taskExecution(userId,task.id).count).toBe(1)
 await f.h.stop();host=undefined;const h=host=await startRuntime(undefined,{dir});await h.runtime.pump();await h.runtime.idle()
 const store=h.runtime.along!.service.alongStore;expect(store.taskExecution(userId,task.id).count).toBe(1)
 expect(await h.alongApi('POST','source-events',{...f.fact,...f.historyFact},f.headers)).toMatchObject({body:{status:'accepted',reused:true}})
 for(let i=0;i<3;i++){await h.runtime.pump();await h.runtime.idle()}
 expect(h.runtime.store.tickets.list().filter(t=>t.mandate.basis.via==='source_review')).toHaveLength(2)
 expect(store.taskExecution(userId,task.id).count).toBe(1);for(const old of f.tasks)expect(store.taskExecution(userId,old.id).count).toBe(0)
},30_000)
it('does not turn an unavailable public web research executor into a runnable task',async()=>{
 const f=await setup(),task=f.store.insertTask({userId,goalId:f.goal.id,content:'公开联网核实资料'});f.store.appendTaskRevision({userId,taskId:task.id})
 f.store.triggers.put(f.store.getTask(userId,task.id)!,{kind:'immediate',actor:'agent',capability:'research'},f.store.inputVersion(f.goal.id))
 await f.h.runtime.pump();await f.h.runtime.idle()
 expect(f.store.triggers.get(userId,task.id)).toMatchObject({state:'waiting',reason:'等待执行能力恢复',capabilityMissing:true})
 expect(f.h.runtime.store.tickets.list().some(t=>t.mandate.basis.via==='task_due')).toBe(false)
 expect(f.store.taskExecution(userId,task.id).count).toBe(0)
},30_000)

it('private history never exposes public web tools or sends a private tag to the provider',async()=>{
 const f=await readyHistory();f.data.sampleFills[0].tag='PRIVATE_TAG_84201';await f.deliver()
 const search=vi.fn(async()=>({sources:[],truncated:false})),fetch=vi.fn(async()=>({url:'https://www.deepseek.com/method',statusCode:200,body:{kind:'text',content:'public fixture'},truncated:false}))
 const original=f.h.ctx.get.bind(f.h.ctx)
 vi.spyOn(f.h.ctx,'get').mockImplementation((name:string)=>name==='web'?{search,fetch}:name==='settings'?{describe:()=>[{ns:'web',value:{searchProvider:'deepseek-search-api',fetchProvider:'deepseek-fetch-api'}},{ns:'web-deepseek-api',value:{sendOriginalQuestion:false}}]}:original(name))
 let error:unknown;try{await f.h.runTool(f.due.session,'along_web_search',{query:'PRIVATE_TAG_84201 fee explanation',purpose:'general'})}catch(e){error=e}
 expect(search).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();expect(f.h.tools.get(f.due.session)?.has('along_web_search')).toBe(false);expect(error).toBeDefined()
},30_000)
it('long valid monetary facts remain complete lines with explicit excerpts and visible interpretation',()=>{
 const value=report(),money='9'.repeat(36)+'.'+'9'.repeat(24),fg=value.groups.fills[0],bg=value.groups.bills.find((g:any)=>g.instType==='SWAP')
 value.groups.fills=Array.from({length:3},(_,i)=>({...fg,instId:'X'.repeat(77)+i,feeCashflow:money}))
 value.groups.bills=Array.from({length:3},(_,i)=>({...bg,instId:'Y'.repeat(77)+i,tradePnl:money,tradeFee:'-'+money,tradeNet:'0',fundingCashflow:'-'+money,otherCashflow:money}))
 const text=okxHistoryResultText(value,'策略规则仍未提供，需要补齐映射再解释有效性。')
 expect(text.length).toBeLessThanOrEqual(1200);expect(/[0-9.]$/.test(text)).toBe(false);expect(text).toMatch(/节选|省略/);expect(text).toContain('策略规则/映射');expect(text).toContain('Agent解读');expect(text).toContain('策略规则仍未提供')
 for(const line of text.split('\n').filter(line=>line.includes('手续费')||line.includes('盈亏分量')))for(const token of line.match(/-?\d+(?:\.\d+)?/g)??[])if(token.length>20)expect(token.replace(/^-/,'')).toBe(money)
})
const historyDefinition={kind:'event',actor:'agent',capability:'research',repeat:'on_change',conditions:[{kind:'source_ready',provider:'okx',capability:'trading_history'}]}
async function directPlanner(f:Awaited<ReturnType<typeof setup>>){
 const trigger='along:'+userId+':original_goal'
 await vi.waitFor(async()=>{await f.h.runtime.pump();await f.h.runtime.idle();expect(f.store.getDelivery(trigger)?.status).toBe('delivered')},{timeout:10000})
 const routed=await f.h.route({kind:'accept',trigger_id:trigger,title:'按本人请求规划成交复盘',worktree_name:'history-planner-regression',acknowledgement:'将根据授权历史安排分析。'})
 const id=(routed.ticket as {ticket_id:string}).ticket_id,session='worker-'+id;await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true));await f.h.runTool(session,'along_conversation_read',{});return {id,session}
}
const historySubscribers=(f:Awaited<ReturnType<typeof setup>>)=>f.store.goalDetail(userId,f.goal.id).tasks.filter(t=>t.status==='open'&&t.trigger?.actor==='agent'&&t.trigger.conditions?.some(c=>(c.kind==='source_ready'||c.kind==='source_updated')&&c.capability==='trading_history'))
it('queued history bootstrap yields to the real direct planner and rechecks its committed subscriber',async()=>{
 const f=await setup(undefined,true),planner=await directPlanner(f)
 await f.source({event_id:'history_ready',reference:'history_ref',capabilities:['trading_account_summary','trading_history']})
 expect(await f.commit(planner.session,[{op:'task.create',content:'根据本人请求统计成交成本与交易账单分量',trigger:historyDefinition}],'direct_history')).toMatchObject({status:'applied'})
 await f.h.runTool(planner.session,'along_chat_reply',{text:'已安排有证据的只读历史复盘。'});await f.h.runTool(planner.session,'orchestrator_report',{state:'ready',summary:'原用户任务已保存'})
 for(let i=0;i<4;i++){await f.h.runtime.pump();await f.h.runtime.idle()}
 const review=f.h.runtime.store.tickets.list().find(t=>t.mandate.basis.via==='source_review'&&!t.ended)
 if(review){const session='worker-'+review.id;await vi.waitFor(()=>expect(f.h.tools.has(session)).toBe(true));await f.h.runTool(session,'along_source_review_context',{});await f.commit(session,[{op:'task.create',content:'另一张相近的成交账单分析卡',trigger:historyDefinition}],'duplicate_review')}
 expect(historySubscribers(f)).toHaveLength(1)
},30_000)

it('already registered public search and fetch tools reject an immediate occurrence after an actual private history read',async()=>{
 const f=await readyHistory(undefined,false);expect(f.h.tools.get(f.due.session)?.has('along_web_search')).toBe(true)
 await f.deliver();expect(await f.h.runTool(f.due.session,'along_source_read',{provider:'okx',capability:'trading_history',max_age_seconds:1800})).toMatchObject({state:'ready'})
 await expect(f.h.runTool(f.due.session,'along_web_search',{query:'PRIVATE_TAG_84201 fees',purpose:'general'})).rejects.toThrow('private history')
 await expect(f.h.runTool(f.due.session,'along_web_fetch',{source_id:'synthetic_existing_public_source',purpose:'general'})).rejects.toThrow('private history')
 expect(f.publicWeb!.search).not.toHaveBeenCalled();expect(f.publicWeb!.fetch).not.toHaveBeenCalled()
},30_000)
it('a bootstrap that already read context still yields if direct planning becomes active before its first write',async()=>{
 const f=await setup(undefined,true)
 await f.source({event_id:'history_ready',reference:'history_ref',capabilities:['trading_account_summary','trading_history']})
 const review=await f.worker('source_review');await f.h.runTool(review.session,'along_source_review_context',{})
 const planner=await directPlanner(f)
 expect(await f.commit(review.session,[{op:'task.create',content:'元数据复评试图先创建历史分析',trigger:historyDefinition}],'review_first')).toMatchObject({status:'invalid',reason:'source_review_wait_for_direct_planning'})
 expect(historySubscribers(f)).toHaveLength(0)
 expect(await f.commit(planner.session,[{op:'task.create',content:'本人请求的历史分析',trigger:historyDefinition}],'direct_after_review')).toMatchObject({status:'applied'})
 await f.h.runTool(planner.session,'along_chat_reply',{text:'已按原请求安排历史复盘。'});await f.h.runTool(planner.session,'orchestrator_report',{state:'ready',summary:'原用户规划已完成'})
 expect(await f.commit(review.session,[{op:'task.create',content:'元数据复评的晚到重复任务',trigger:historyDefinition}],'review_late')).toMatchObject({status:'invalid',reason:'source_review_history_already_planned'})
 expect(historySubscribers(f)).toHaveLength(1)
},30_000)
it('bootstrap suppression preserves separate legitimate history tasks created by the actual user planner',async()=>{
 const f=await setup(undefined,true),planner=await directPlanner(f)
 await f.source({event_id:'history_ready',reference:'history_ref',capabilities:['trading_account_summary','trading_history']})
 expect(await f.commit(planner.session,[{op:'task.create',content:'独立核对成交手续费',trigger:historyDefinition},{op:'task.create',content:'独立核对资金费账单',trigger:historyDefinition}],'two_distinct_direct_tasks')).toMatchObject({status:'applied'})
 await f.h.runTool(planner.session,'along_chat_reply',{text:'分别安排成本与资金费两项工作。'});await f.h.runTool(planner.session,'orchestrator_report',{state:'ready',summary:'两项独立工作已保存'})
 for(let i=0;i<4;i++){await f.h.runtime.pump();await f.h.runtime.idle()}
 expect(historySubscribers(f).map(t=>t.content).sort()).toEqual(['独立核对成交手续费','独立核对资金费账单'].sort())
 expect(f.h.runtime.store.tickets.list().filter(t=>t.mandate.basis.via==='source_review'&&!t.ended)).toHaveLength(0)
},30_000)

it('a goal-less direct planner retains priority after its registered goal.create binds the new history goal',async()=>{
 const f=await setup(),event='new_history_goal',trigger='along:'+userId+':'+event
 f.along.service.acceptEvent({event_id:event,schema_version:'1',event_type:'along.user_message',occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',payload:{event_type:'along.user_message',text:'新建一个长期OKX只读成交和账单复盘目标，策略规则稍后提供。'}},{userId,deviceId})
 await vi.waitFor(async()=>{await f.h.runtime.pump();await f.h.runtime.idle();expect(f.store.getDelivery(trigger)?.status).toBe('delivered')},{timeout:10_000})
 const routed=await f.h.route({kind:'accept',trigger_id:trigger,title:'建立长期成交复盘',worktree_name:'new-history-goal-planner',acknowledgement:'先建立目标并接入数据。'})
 const id=(routed.ticket as {ticket_id:string}).ticket_id,planner='worker-'+id;await vi.waitFor(()=>expect(f.h.tools.has(planner)).toBe(true));await f.h.runTool(planner,'along_conversation_read',{})
 expect(await f.h.runTool(planner,'along_changes_commit',{idempotency_key:'create_history_goal',base_revision:0,input_version:1,reason:'建立本人要求的长期只读复盘目标',ops:[{op:'goal.create',domain:'custom',title:'长期OKX历史复盘',context:[]}]})).toMatchObject({status:'applied'})
 expect(f.store.getWorkLink(id)?.goalId).toBeUndefined()
 const created=f.store.listGoals(userId,{limit:100}).items.find(g=>g.id!==f.goal.id)!;expect(created).toBeDefined()
 expect(await f.h.runTool(planner,'along_data_sources_recommend',{base_revision:created.currentRevision,input_version:f.store.inputVersion(created.id),sources:[{provider:'okx',reason:'本人要求只读成交账单'}]})).toMatchObject({status:'recommended'})
 expect(await f.h.alongApi('POST','source-events',{...f.fact,event_id:'new_goal_history_ready',goal_id:created.id,reference:'new_goal_history_ref',capabilities:['trading_account_summary','trading_history']},f.headers)).toMatchObject({status:200})
 for(let i=0;i<3;i++){await f.h.runtime.pump();await f.h.runtime.idle()}
 expect(f.h.runtime.store.tickets.list().filter(t=>t.mandate.basis.via==='source_review')).toHaveLength(0)
 expect(await f.h.runTool(planner,'along_changes_commit',{idempotency_key:'new_goal_history_task',base_revision:f.store.getGoal(userId,created.id)!.currentRevision,input_version:f.store.inputVersion(created.id),reason:'原规划建立真实历史分析订阅',ops:[{op:'task.create',content:'按原请求持续复盘历史报告',trigger:historyDefinition}]})).toMatchObject({status:'applied'})
 await f.h.runTool(planner,'along_chat_reply',{text:'历史分析订阅已建立。'});await f.h.runTool(planner,'orchestrator_report',{state:'ready',summary:'原请求规划结束'})
 for(let i=0;i<3;i++){await f.h.runtime.pump();await f.h.runtime.idle()}
 const tasks=f.store.goalDetail(userId,created.id).tasks;expect(tasks).toHaveLength(1);expect(tasks[0]!.trigger?.conditions).toMatchObject([{capability:'trading_history'}]);expect(f.h.runtime.store.tickets.list().filter(t=>t.mandate.basis.via==='source_review')).toHaveLength(0)
},30_000)

it('replays an already acknowledged private result with its real event link from durable API snapshots without another execution',async()=>{
 const f=await readyHistory();await f.deliver()
 await f.h.runTool(f.due.session,'along_task_finish',{outcome:'keep',types:[],reason:'真实历史报告已保存',text:'策略归属还需本人提供规则。',source_request_id:f.read.request_id})
 await f.h.runTool(f.due.session,'orchestrator_report',{state:'ready',summary:'只保存这一次有证据的结果'})
 const task=f.store.goalDetail(userId,f.goal.id).tasks.find(t=>!f.tasks.some(old=>old.id===t.id))!,page=f.store.syncPage(userId,0,200),endSeq=page.items.at(-1)!.seq
 const original=page.items.find(item=>item.kind==='message'&&item.taskId===task.id)!,eventId=(original.payload as {notification:{event_id:string}}).notification.event_id
 expect(await f.h.alongApi('POST','sync/ack',{seqs:page.items.map(item=>item.seq)},f.headers)).toMatchObject({status:200})
 const saved=structuredClone(f.store.syncPage(userId,0,200)),counts=f.store.counts(userId),execution=f.store.taskExecution(userId,task.id),dispatch=structuredClone(f.store.health.get(eventId.slice('followup_'.length)))
 expect(dispatch?.result).toMatchObject({source_request_id:f.read.request_id});expect(execution).toMatchObject({count:1,records:[{recommendationEventId:eventId}]})
 const detail=await f.h.alongApi('GET','goals/'+f.goal.id,undefined,f.headers);expect(detail.status).toBe(200)
 expect((detail.body as any).tasks.find((t:any)=>t.id===task.id).execution).toEqual(execution)
 expect(await f.h.alongApi('GET','sync?user_id='+userId+'&after_seq='+endSeq+'&limit=200&conversation_version=1',undefined,f.headers)).toMatchObject({status:200,body:{items:[]}})
 const replay=await f.h.alongApi('GET','sync?user_id='+userId+'&after_seq=0&limit=200&conversation_version=1',undefined,f.headers)
 expect(replay.status).toBe(200)
 const restored=(replay.body as any).items.find((item:any)=>item.seq===original.seq)
 expect(restored).toMatchObject({seq:original.seq,messageId:original.messageId,payload:{text:(original.payload as {text:string}).text,message:{eventId},snapshot:{tasks:expect.arrayContaining([expect.objectContaining({id:task.id,execution})])}}})
 expect(restored.payload).not.toHaveProperty('recommendation');expect(JSON.stringify(execution)).not.toContain(f.read.request_id)
 expect(f.store.syncPage(userId,0,200)).toEqual(saved);expect(f.store.counts(userId)).toEqual(counts);expect(f.store.health.get(eventId.slice('followup_'.length))).toEqual(dispatch);expect(f.store.taskExecution(userId,task.id)).toEqual(execution)
 for(const old of f.tasks)expect(f.store.taskExecution(userId,old.id).count).toBe(0)
},30_000)

it.each(['before', 'after'])('continues the same idle history assignment when the ready receipt arrives %s it goes idle', async order => {
 const f=await readyHistory(), {runtime}=f.h, ticketId=f.due.ticket.id
 const assignment=f.due.ticket.assignments[0]!
 const task=f.store.goalDetail(userId,f.goal.id).tasks.find(t=>!f.tasks.some(old=>old.id===t.id))!
 const accepted=()=>f.deliver()
 if(order==='before') expect(await accepted()).toMatchObject({body:{status:'accepted',state:'ready'}})
 await f.h.runTool(f.due.session,'orchestrator_report',{state:'progress',summary:'等待设备回填'})
 runtime.engine.turnEnded(ticketId,assignment.id)
 runtime.engine.report(ticketId,{state:'waiting',summary:'等待设备回填'})
 const before=runtime.store.tickets.get(ticketId)!.inputs.length
 if(order==='after') expect(await accepted()).toMatchObject({body:{status:'accepted',state:'ready'}})
 await runtime.pump();await runtime.idle()
 expect(runtime.store.tickets.get(ticketId)!.inputs.slice(before)).toEqual([expect.objectContaining({kind:'note'})])
 expect(await accepted()).toMatchObject({body:{status:'reused',state:'ready'}})
 await runtime.pump();await runtime.idle()
 expect(runtime.store.tickets.get(ticketId)!.inputs).toHaveLength(before+1)
 const ready=await f.h.runTool(f.due.session,'along_source_read',{provider:'okx',capability:'trading_history',max_age_seconds:1800})
 expect(ready).toMatchObject({state:'ready'})
 await f.h.runTool(f.due.session,'along_task_finish',{outcome:'keep',types:[],reason:'已收到授权回执',text:'核对已观测成交与账单。',source_request_id:ready.request_id})
 await f.h.runTool(f.due.session,'orchestrator_report',{state:'ready',summary:'本期已完成'})
 expect(runtime.store.tickets.get(ticketId)!.assignments.map(item=>item.report?.state)).toEqual(['ready'])
 expect(f.store.taskExecution(userId,task.id)).toMatchObject({count:1,records:[{kind:'research'}]})
 expect(f.store.taskExecution(userId,task.id)).not.toHaveProperty('inProgress')
},30_000)

it('rolls up legacy and new retries into the result for their own occurrence only',async()=>{
 const f=await readyHistory(), {runtime}=f.h, ticketId=f.due.ticket.id
 const task=f.store.goalDetail(userId,f.goal.id).tasks.find(t=>!f.tasks.some(old=>old.id===t.id))!
 const basis=f.due.ticket.mandate.basis
 if(basis.via!=='task_due')throw new Error('Expected a due task in the fixture')
 const dispatch=basis.eventId
 expect(f.store.taskExecution(userId,task.id)).toMatchObject({count:0,inProgress:[{state:'waiting_data'}]})
 const legacyTime=new Date(Date.now()+100).toISOString(), issueTime=new Date(Date.now()+200).toISOString()
 f.store.recordRunRecord({ticketId,assignmentId:'fixture_old_attempt',userId,goalId:f.goal.id,taskId:task.id,
  triggerEventId:dispatch,reportState:'failed',endedAt:new Date(Date.now()+10_000).toISOString()})
 f.store.appendSync({userId,goalId:f.goal.id,taskId:task.id,kind:'task_updated',payload:{task_id:task.id,execution_failure:{reason:'旧尝试失败',at:legacyTime}}})
 f.store.issues.observe(f.store,userId,task.id,dispatch,ticketId,issueTime,'failed')
 f.store.appendSync({userId,goalId:f.goal.id,taskId:task.id,kind:'task_updated',payload:{task_id:task.id,execution_failure:{reason:'未能关联的历史失败',at:'2025-01-01T00:00:00Z'}}})
 f.store.appendSync({userId,goalId:f.goal.id,taskId:task.id,kind:'task_updated',payload:{task_id:task.id,execution_failure:{reason:'另一派发失败',at:'2025-01-02T00:00:00Z',dispatch_id:'another_dispatch'}}})
 expect(f.store.taskExecution(userId,task.id)).toMatchObject({count:0,inProgress:[{state:'retrying',at:issueTime}],
  failures:[{reason:'另一派发失败'},{reason:'未能关联的历史失败'}]})
 expect(await f.deliver()).toMatchObject({body:{status:'accepted'}})
 const ready=await f.h.runTool(f.due.session,'along_source_read',{provider:'okx',capability:'trading_history',max_age_seconds:1800})
 await f.h.runTool(f.due.session,'along_task_finish',{outcome:'keep',types:[],reason:'已补齐读取',text:'核对已观测成交与账单。',source_request_id:ready.request_id})
 await f.h.runTool(f.due.session,'orchestrator_report',{state:'ready',summary:'同一轮已完成'})
 const done=f.store.taskExecution(userId,task.id)
 expect(done).toMatchObject({count:1,records:[{kind:'research'}],failures:[{reason:'另一派发失败'},{reason:'未能关联的历史失败',at:'2025-01-01T00:00:00Z'}]})
 expect(done).not.toHaveProperty('inProgress')
 expect(runtime.store.tickets.get(ticketId)!.assignments.at(-1)?.report?.state).toBe('ready')
},30_000)

it('recovers a committed read on restart and refreshes the old client cursor only once',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'okx-execution-recovery-'));dirs.push(dir)
 const f=await readyHistory(dir),ticketId=f.due.ticket.id,assignment=f.due.ticket.assignments[0]!
 const task=f.store.goalDetail(userId,f.goal.id).tasks.find(t=>!f.tasks.some(old=>old.id===t.id))!
 const basis=f.due.ticket.mandate.basis
 if(basis.via!=='task_due')throw new Error('Expected a due task in the fixture')
 const at=new Date().toISOString()
 f.store.issues.observe(f.store,userId,task.id,basis.eventId,ticketId,at,'failed')
 const seenSeq=f.store.syncPage(userId,0,200).items.at(-1)!.seq
 expect(await f.deliver()).toMatchObject({body:{status:'accepted',state:'ready'}})
 f.h.runtime.engine.turnEnded(ticketId,assignment.id)
 f.h.runtime.engine.report(ticketId,{state:'waiting',summary:'等待设备回填'})
 const inputCount=f.h.runtime.store.tickets.get(ticketId)!.inputs.length
 await f.h.stop();host=undefined
 const h=host=await startRuntime(undefined,{dir})
 await h.runtime.pump();await h.runtime.idle()
 const continued=h.runtime.store.tickets.get(ticketId)!
 expect(continued.assignments).toHaveLength(1)
 expect(continued.inputs.slice(inputCount)).toEqual([expect.objectContaining({kind:'note'})])
 const store=h.runtime.along!.service.alongStore
 const refresh=store.workspaceSync(userId,seenSeq,200).items.filter(item=>item.kind==='task_updated'&&item.taskId===task.id)
 expect(refresh).toHaveLength(1)
 expect(store.workspaceSync(userId,seenSeq-1,200).items.find(item=>item.seq===seenSeq)?.payload)
  .toMatchObject({execution_failure:{reason:'本次执行失败，未产出结果',at}})
 expect((store.workspaceSync(userId,seenSeq-1,200).items.find(item=>item.seq===seenSeq)?.payload as {execution_failure:unknown}).execution_failure)
  .not.toHaveProperty('dispatch_id')
 const worker='worker-'+ticketId
 const ready=await h.runTool(worker,'along_source_read',{provider:'okx',capability:'trading_history',max_age_seconds:1800})
 await h.runTool(worker,'along_task_finish',{outcome:'keep',types:[],reason:'重启后读取原始回执',text:'使用同一期次的已核实报告。',source_request_id:ready.request_id})
 await h.runTool(worker,'orchestrator_report',{state:'ready',summary:'重启后本期完成'})
 const fromOldCursor=store.workspaceSync(userId,seenSeq,200).items
 expect(fromOldCursor.find(item=>item.seq===refresh[0]!.seq)?.payload)
  .toMatchObject({snapshot:{tasks:expect.arrayContaining([expect.objectContaining({id:task.id,execution:{version:1,count:1,records:[expect.any(Object)]}})])}})
 const lastSeq=fromOldCursor.at(-1)!.seq
 await h.stop();host=undefined
 const restarted=host=await startRuntime(undefined,{dir})
 expect(restarted.runtime.along!.service.alongStore.workspaceSync(userId,lastSeq,200).items
  .filter(item=>item.kind==='task_updated'&&item.taskId===task.id)).toEqual([])
},30_000)
