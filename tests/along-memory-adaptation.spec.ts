import {afterEach,expect,it,vi} from 'vitest'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AlongStore} from '../src/along/store.ts'
import {MemoryService} from '../src/along/memory/service.ts'
import type {MemoryBackend} from '../src/along/memory/model.ts'
import {currentAvailability} from '../src/along/memory/recall.ts'

const user='u_1234abcd',device='d_1234abcd',zone='Asia/Shanghai'
const roots:string[]=[]
let stores:AlongStore[]=[]
afterEach(()=>{for(const s of stores)s.close();stores=[];for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});vi.restoreAllMocks()})
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'memory-adaptation-'));roots.push(root)
 const store=new AlongStore(join(root,'along.sqlite'));stores.push(store);store.assertUser(user,device)
 const goal=store.insertGoal({userId:user,domain:'custom'});store.appendGoalRevision({userId:user,goalId:goal.id,title:'生活安排',status:'active'});store.ensureInputVersion(user,goal.id)
 const now=Date.now(),at=(h:number)=>new Date(now+h*3600000).toISOString()
 const task=(content:string,h:number)=>{const t=store.insertTask({userId:user,goalId:goal.id,content});store.appendTaskRevision({userId:user,taskId:t.id,scheduledAt:at(h)});return store.getTask(user,t.id)!}
 function remember(event:string,quote:string,topic:string,h?:number,account=false){
  const msg=store.appendMessage({userId:user,eventId:event,role:'user',direction:'inbound',text:quote})
  return store.atomic(()=>store.memory.save(user,{quote,topic,planningScope:account?'availability':'topic',category:h?'temporary':'preference',assertion:'explicit',expiresAt:h?at(h):undefined,...(account?{}:{goalId:goal.id}),sourceMessageIds:[msg.id],backendIds:[],replaces:[],conflictsWith:[]},msg.seq,[],'active'))
 }
 return {store,goal,now,at,task,remember}
}
it('does not let an unrelated short-lived meal statement block a walk proposal, but rejects expired used evidence',()=>{
 const f=fixture(),walk=f.task('晚间散步',4),meal=f.task('准备晚餐饮食',0.5)
 f.store.health.savePlan(walk.id,{state:'scheduled',source:'agent',explanation:'原安排',repeat:'once',timezone:zone})
 const food=f.remember('food','今天晚餐前不要吃甜食','饮食',1)
 const exercise=f.remember('walk','以后散步尽量放在晚饭后','运动')
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 let d=f.store.health.pending().find(d=>d.memoryReview)!
 f.store.atomic(()=>f.store.memoryReviews.context(d,'probe'));d=f.store.health.get(d.eventId)!
 const proof=(id:string)=>({id,kind:'statement' as const,sourceIds:[],fingerprint:''})
 expect(f.store.memoryReviews.proposalAllowed(d,walk.id,f.at(5),[proof(exercise.id)],f.now)).toBe(true)
 expect(f.store.memoryReviews.proposalAllowed(d,walk.id,f.at(5),[proof(exercise.id),proof(food.id)],f.now)).toBe(true)
 expect(f.store.memoryReviews.proposalAllowed(d,meal.id,f.at(5),[proof(food.id)],f.now)).toBe(false)
})
it.each(['这周我只有晚上有空','这周出差，白天都要开会，晚上才方便安排事情'])('recalls a bounded account exception and dispatches a timed unrelated activity: %s',quote=>{
 const f=fixture(),piano=f.task('练习钢琴',4)
 f.store.triggers.put(piano,{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待完成'},f.store.inputVersion(f.goal.id))
 f.store.occurrences.planOnce(user,piano.id,{title:'练习钢琴',detail:'原任务',scheduled_at:f.at(4),prepare_at:f.at(3),action_at:f.at(4),confirm_until:f.at(6)},zone)
 const account=f.remember('availability',quote,'出差日程',24,true)
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 expect(f.store.health.pending().some(d=>d.memoryReview?.tasks.some(t=>t.id===piano.id))).toBe(true)
 expect(currentAvailability([account],'安排练琴时间',f.at(4)).map(m=>m.id)).toContain(account.id)
 expect(currentAvailability([account],'安排下个月的练琴',f.at(30*24))).toHaveLength(0)
})

it('does not dispatch unrelated short-lived account food facts to piano and exercise goals',()=>{
 const f=fixture(),piano=f.task('练习钢琴',4)
 f.store.triggers.put(piano,{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待完成'},1)
 f.store.occurrences.planOnce(user,piano.id,{title:'练琴',detail:'原任务',scheduled_at:f.at(4),prepare_at:f.at(3),action_at:f.at(4),confirm_until:f.at(6)},zone)
 const msg=f.store.appendMessage({userId:user,eventId:'meal',role:'user',direction:'inbound',text:'今天晚餐前不要吃甜食'})
 const food=f.store.atomic(()=>f.store.memory.save(user,{quote:msg.text,topic:'饮食',category:'temporary',assertion:'explicit',planningScope:'topic',expiresAt:f.at(24),sourceMessageIds:[msg.id],backendIds:[],replaces:[],conflictsWith:[]},msg.seq,[],'active'))
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 expect(f.store.health.pending().filter(d=>d.memoryReview)).toHaveLength(0)
 expect(currentAvailability([food],'安排练琴时间',f.at(4))).toHaveLength(0)
})
it('does not allow omitting the applicable temporary constraint when proposing a later clock',()=>{
 const f=fixture(),walk=f.task('散步',0.5)
 const permanent=f.remember('standing','以后散步安排在晚饭后','运动')
 f.remember('limit','今天散步最多20分钟','运动限制',1)
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 let d=f.store.health.pending().find(d=>d.memoryReview)!
 f.store.atomic(()=>f.store.memoryReviews.context(d,'omission'));d=f.store.health.get(d.eventId)!
 expect(f.store.memoryReviews.proposalAllowed(d,walk.id,f.at(5),[{id:permanent.id,kind:'statement',sourceIds:[],fingerprint:''}],f.now)).toBe(false)
})
it('classifies legacy paraphrases once through normal governed extraction before cross-topic admission',async()=>{
 const f=fixture(),piano=f.task('练习钢琴',4),quote='这周出差，白天都要开会，晚上才方便安排事情'
 f.store.triggers.put(piano,{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待完成'},1)
 f.store.occurrences.planOnce(user,piano.id,{title:'练琴',detail:'原任务',scheduled_at:f.at(4),prepare_at:f.at(3),action_at:f.at(4),confirm_until:f.at(6)},zone)
 const msg=f.store.appendMessage({userId:user,eventId:'legacy',role:'user',direction:'inbound',text:quote})
 const candidate={quote,topic:'出差日程',category:'temporary' as const,assertion:'explicit' as const,expiresAt:f.at(24),sourceMessageIds:[msg.id],backendIds:[],replaces:[],conflictsWith:[]}
 const old=f.store.atomic(()=>f.store.memory.save(user,candidate,msg.seq,[],'active'))
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 expect(f.store.health.pending().filter(d=>d.memoryReview)).toHaveLength(0)
 const extract=vi.fn(async()=>({candidates:[{...candidate,planningScope:'availability'}],backendIds:[]}))
 const memory=new MemoryService(f.store,{extract,search:async()=>[],clearUser:async()=>{},close:async()=>{}} as MemoryBackend)
 expect(await memory.runBatch(user)).toMatchObject({status:'done',saved:1})
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 expect(f.store.health.pending().some(d=>d.memoryReview?.tasks.some(t=>t.id===piano.id))).toBe(true)
 expect(f.store.memory.memories(user).find(m=>m.id===old.id)?.planningScope).toBe('availability')
 expect(await memory.runBatch(user)).toMatchObject({status:'idle'})
 expect(extract).toHaveBeenCalledTimes(1)
 await memory.close()
})

it('keeps a relevant earlier-batch temporary constraint mandatory without citing its ID again',()=>{
 const f=fixture(),walk=f.task('散步',0.5)
 f.remember('older_limit','今天散步最多20分钟','运动限制',1)
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 let d=f.store.health.pending().find(d=>d.memoryReview)!
 f.store.atomic(()=>f.store.memoryReviews.context(d,'older'));d=f.store.health.get(d.eventId)!
 f.store.atomic(()=>f.store.memoryReviews.finish(d,{outcome:'keep',reason:'先保留本次计划。'}))
 const standing=f.remember('later_preference','以后散步尽量放在饭后','运动')
 f.store.atomic(()=>f.store.memoryReviews.prepare(new Date(f.now).toISOString()))
 d=f.store.health.pending().find(row=>row.memoryReview&&!row.result)!
 f.store.atomic(()=>f.store.memoryReviews.context(d,'newer'));d=f.store.health.get(d.eventId)!
 expect(f.store.memoryReviews.proposalAllowed(d,walk.id,f.at(5),[{id:standing.id,kind:'statement',sourceIds:[],fingerprint:''}],f.now)).toBe(false)
})
