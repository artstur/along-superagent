/** Material memory changes are pointers into governed SQLite state. Nothing in this outbox grants permission to act. */
import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {z} from 'zod'
import type {AlongStore, TaskRow} from '../store.ts'
import type {MemoryService} from './service.ts'
import type {HealthDispatch} from '../health-store.ts'
import type {AlongChangeSetInput, AlongCommitScope} from '../service.ts'
import {memoryTerms} from './recall.ts'
import type {GovernedMemory, UsedMemoryEvidence} from './model.ts'

export const PLAN_REVIEW_DDL = `
CREATE TABLE IF NOT EXISTS memory_plan_signal (
  memory_id TEXT PRIMARY KEY REFERENCES memory(id), generation INTEGER NOT NULL, reason TEXT NOT NULL,
  dirty INTEGER NOT NULL, wake_at TEXT
);
CREATE INDEX IF NOT EXISTS memory_plan_dirty ON memory_plan_signal(memory_id) WHERE dirty=1;
CREATE INDEX IF NOT EXISTS memory_plan_wake ON memory_plan_signal(wake_at) WHERE wake_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS memory_goal_review (
  event_id TEXT PRIMARY KEY REFERENCES health_dispatch(event_id), signals TEXT NOT NULL,
  tasks TEXT NOT NULL, effective_state TEXT NOT NULL, superseded INTEGER NOT NULL DEFAULT 0
);`

export function seedPlanExpiry(db:DatabaseSync):void {
  db.exec(`INSERT OR IGNORE INTO memory_plan_signal(memory_id,generation,reason,dirty,wake_at)
    SELECT id,0,'active',0,strftime('%Y-%m-%dT%H:%M:%fZ',expires_at) FROM memory WHERE status='active' AND julianday(expires_at)>julianday('now')`)
}
export function signalMemoryChange(db:DatabaseSync,id:string,reason:string,expiresAt?:string):void {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_plan_signal'").get())return
  db.prepare(`INSERT INTO memory_plan_signal(memory_id,generation,reason,dirty,wake_at)
    SELECT m.id,1,?,EXISTS(SELECT 1 FROM user_task t JOIN goal g ON g.id=t.goal_id WHERE t.user_id=m.user_id AND t.status='open'
      AND g.status='active' AND (m.scope IS NULL OR t.goal_id=m.scope)),? FROM memory m WHERE m.id=?
    ON CONFLICT(memory_id) DO UPDATE SET generation=generation+1,reason=excluded.reason,dirty=excluded.dirty,wake_at=excluded.wake_at`)
    .run(reason,expiresAt?new Date(expiresAt).toISOString():null,id)
}
type Signal={id:string;generation:number;reason:string}
type TaskRef={id:string;revision:number;occurrences:string}
export type MemoryGoalReview={signals:Signal[];tasks:TaskRef[];effectiveState:string;superseded:boolean}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stateOf=(rows:GovernedMemory[])=>digest(rows.map(row=>[row.id,row.revision,row.sourceMessageIds]).sort())
export const MEMORY_REVIEW_FINISH=z.object({outcome:z.enum(['keep','revise','suggest','need_data']),reason:z.string().trim().min(2).max(400)}).strict()

/** Reuses the existing health dispatch outbox and Worker lifetime for narrowly scoped planning work. */
export class MemoryPlanReviews {
  private seedExpiry=true
  constructor(private readonly store:AlongStore,private readonly db:DatabaseSync,readonly standby=false){}
  get(eventId:string):MemoryGoalReview|undefined {
    if(!eventId.startsWith('memory_review_')||!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_goal_review'").get())return
    const row=this.db.prepare('SELECT * FROM memory_goal_review WHERE event_id=?').get(eventId)
    return row?{signals:JSON.parse(String(row.signals)),tasks:JSON.parse(String(row.tasks)),effectiveState:String(row.effective_state),superseded:row.superseded===1}:undefined
  }
  /** A corrected feedback action no longer grounds the same effective assertion, even though the user text is retained. */
  sourceChanged(userId:string,eventId:string):void {
    const rows=this.db.prepare(`SELECT m.id,m.expires_at FROM message msg JOIN memory m ON m.user_id=msg.user_id AND m.status='active'
      JOIN memory_detail d ON d.memory_id=m.id WHERE msg.user_id=? AND msg.event_id=? AND EXISTS(
        SELECT 1 FROM json_each(d.source_ids) s WHERE s.value=msg.id)`).all(userId,eventId)
    for(const row of rows)signalMemoryChange(this.db,String(row.id),'source_changed',row.expires_at?String(row.expires_at):undefined)
  }
  private topics(userId:string,signals:Signal[]):Set<string> {
    const rows=this.db.prepare('SELECT d.topic FROM memory_detail d JOIN memory m ON m.id=d.memory_id WHERE m.user_id=? AND m.id IN (SELECT value FROM json_each(?))')
      .all(userId,JSON.stringify(signals.map(s=>s.id)))
    return new Set(rows.map(row=>String(row.topic)))
  }
  private facts(userId:string,goalId:string,signals:Signal[],now:number):GovernedMemory[] {
    const topics=this.topics(userId,signals)
    return this.store.memory.effective(userId,goalId,now).filter(m=>topics.has(m.topic))
  }
  private taskRef(task:TaskRow):TaskRef|undefined {
    if(task.status!=='open'||task.reminderPlan?.state==='off'&&task.reminderPlan.reason==='opt_out'||
      task.reminderPlan?.state==='scheduled'&&task.reminderPlan.source==='user')return
    const slots=this.db.prepare("SELECT id,revision,result FROM task_occurrence WHERE task_id=? AND slot NOT LIKE 'retired:%' ORDER BY id").all(task.id)
    const pending=slots.filter(row=>row.result==='pending')
    if(slots.length&&!pending.length)return
    return {id:task.id,revision:task.currentRevision,occurrences:digest(pending.map(row=>[row.id,row.revision]))}
  }
  private canAdjustClock(task:TaskRow):boolean {
    if(task.reminderPlan?.state!=='scheduled'||task.reminderPlan.source!=='agent')return false
    // The original clock source is provenance, not an instruction to keep moving it. Only a real,
    // same-goal direct instruction explicitly delegating ongoing changes can permit that write.
    const rows=this.db.prepare(`SELECT m.text,m.id FROM message m JOIN message_goal_link l ON l.message_id=m.id AND l.user_id=m.user_id
      JOIN event_inbox e ON e.event_id=m.event_id AND e.user_id=m.user_id AND e.event_type='along.user_message' AND e.status='accepted'
      WHERE m.user_id=? AND l.goal_id=? AND m.role='user' AND m.audience='conversation' AND m.direction='inbound'
      ORDER BY m.seq DESC LIMIT 40`).all(task.userId,task.goalId)
    for(const row of rows){
      const text=String(row.text)
      if(/假如|比如|例如|如果|据说|他说|她说|没说|没有说|不是说|是不是|是否|能否|[？?“”「」]|\b(?:if|example|whether|hypothetically)\b/iu.test(text))continue
      if(!this.store.memory.contextAllowed(task.userId,String(row.id),text,task.goalId))continue
      for(const clause of text.split(/[，,。；;!?！？\n]/u).reverse()){
        if(/不要.{0,6}(?:自动|改动|调整)|只(?:能|要|可)?建议|先(?:问我|确认)|等我确认|ask me first|suggest(?:ions)? only|do not (?:move|reschedule)/iu.test(clause))return false
        if(!clause.includes(task.content)||/假如|比如|例如|如果|据说|他说|她说|[“”「」?"’]/u.test(clause))continue
        if(/(?:你可以|允许你|请你?|由你|交给你|你来).{0,22}(?:自动|自行|随时|按.{0,8}(?:变化|安排)).{0,8}(?:调整|改动|重排|改期)|(?:you may|you can|please).{0,22}(?:automatically reschedule|reschedule as needed)/iu.test(clause))return true
      }
    }
    return false
  }
  private availabilityBound(userId:string,goalId:string,id:string,now:number):number|undefined {
    const fact=this.store.memory.effective(userId,goalId,now).find(m=>m.id===id)
    if(!fact||fact.category!=='temporary'||!fact.expiresAt)return
    // A window of personal availability can apply across completely different activity names.
    // Restrict this fallback to time-bounded, human activities inside its actual horizon.
    return /(?:只|才|没|不).{0,18}(?:有空|有时间|抽得出时间)(?:[。.!！]?$)|(?:only (?:free|available)|unavailable)\b/iu.test(fact.content.trim())
      ?Math.min(Date.parse(fact.expiresAt),now+7*86400000):undefined
  }
  private candidates(userId:string,goalId:string,topic:string,id:string,now:number):TaskRef[] {
    const store=this.store
    const tasks=this.db.prepare("SELECT id FROM user_task WHERE user_id=? AND goal_id=? AND status='open' ORDER BY id").all(userId,goalId)
    const title=store.currentGoalRevision(goalId)?.title??''
    const prior=new Set(this.db.prepare(`SELECT DISTINCT json_extract(t.value,'$.task_id') AS id FROM changeset c,
      json_each(c.result,'$.tasks') t WHERE c.user_id=? AND c.goal_id=? AND c.status='applied' AND EXISTS (
        SELECT 1 FROM json_each(c.result,'$.memory_evidence') e JOIN memory_detail md ON md.memory_id=json_extract(e.value,'$.id') WHERE md.topic=?)`)
      .all(userId,goalId,topic).map(row=>String(row.id)))
    // For a revoked/expired statement match its topic and historical associations only. Its words never reach a Worker.
    const reviewed=this.db.prepare(`SELECT DISTINCT json_extract(t.value,'$.id') AS task FROM memory_goal_review r JOIN health_dispatch d ON d.event_id=r.event_id,
      json_each(r.tasks) t WHERE d.user_id=? AND d.goal_id=? AND EXISTS(SELECT 1 FROM json_each(r.signals) s WHERE json_extract(s.value,'$.id')=?)`).all(userId,goalId,id)
    for(const row of reviewed)prior.add(String(row.task))
    const terms=new Set(memoryTerms(topic))
    const until=this.availabilityBound(userId,goalId,id,now),timed:{at:number;ref:TaskRef}[]=[]
    const result:TaskRef[]=[]
    for(const row of tasks){
      const task=store.getTask(userId,String(row.id))!,ref=this.taskRef(task)
      if(!ref)continue
      const text=task.content+(tasks.length===1?' '+title:'')
      if(prior.has(task.id)||memoryTerms(text).some(term=>terms.has(term))){result.push(ref);continue}
      if(until===undefined||task.trigger?.actor!=='user')continue
      const slots=[task.occurrence,...task.additionalOccurrences??[]].filter(o=>o?.result==='pending'&&!o.steps&&!o.sleep&&!o.health)
      const at=Math.min(...slots.map(o=>Date.parse(o!.arrangement.action_at??o!.arrangement.scheduled_at)))
      if(at>=now&&at<until)timed.push({at,ref})
    }
    return [...result,...timed.sort((a,b)=>a.at-b.at).slice(0,8).map(item=>item.ref)]
  }
  /** Run within the existing runtime tick transaction. The dirty flags are acknowledged only after dispatch persistence. */
  prepare(now:string):void {
    if(this.standby)return
    if(this.seedExpiry){seedPlanExpiry(this.db);this.seedExpiry=false}
    this.db.prepare("UPDATE memory_plan_signal SET reason='expired',generation=generation+1,dirty=1,wake_at=NULL WHERE wake_at IS NOT NULL AND wake_at<=?").run(now)
    const dirty=this.db.prepare(`SELECT s.memory_id AS id,s.generation,s.reason,m.user_id,d.goal_id,d.topic FROM memory_plan_signal s JOIN memory m ON m.id=s.memory_id JOIN memory_detail d ON d.memory_id=m.id
      WHERE s.dirty=1 ORDER BY s.memory_id LIMIT 64`).all()
    const batches=new Map<string,{userId:string;signals:Signal[];tasks:Map<string,TaskRef>}>()
    for(const row of dirty){
      const userId=String(row.user_id),id=String(row.id)
      const goals=this.db.prepare("SELECT id FROM goal WHERE user_id=? AND status='active' AND (? IS NULL OR id=?) ORDER BY id")
        .all(userId,row.goal_id??null,row.goal_id??null)
      for(const goal of goals){
        const goalId=String(goal.id)
        if(this.store.isGoalDeleted(goalId))continue
        const tasks=this.candidates(userId,goalId,String(row.topic),id,Date.parse(now))
        if(!tasks.length)continue
        const batch=batches.get(goalId)??{userId,signals:[],tasks:new Map<string,TaskRef>()}
        batch.signals.push({id,generation:Number(row.generation),reason:String(row.reason)})
        for(const task of tasks)batch.tasks.set(task.id,task)
        batches.set(goalId,batch)
      }
      this.db.prepare('UPDATE memory_plan_signal SET dirty=0 WHERE memory_id=?').run(id)
    }
    for(const [goalId,batch] of batches){
      const {userId,tasks}=batch
      const signals=new Map(batch.signals.map(signal=>[signal.id,signal]))
      const pending=this.db.prepare(`SELECT r.event_id FROM memory_goal_review r JOIN health_dispatch d ON d.event_id=r.event_id
        WHERE d.goal_id=? AND d.result IS NULL AND r.superseded=0`).all(goalId)
      for(const row of pending){
        const old=this.get(String(row.event_id))!
        for(const s of old.signals)if(!signals.has(s.id))signals.set(s.id,s)
        for(const ref of old.tasks){
          const task=this.store.getTask(userId,ref.id),current=task&&this.taskRef(task)
          if(current)tasks.set(current.id,current)
        }
      }
      const changes=[...signals.values()].sort((a,b)=>a.id.localeCompare(b.id)),refs=[...tasks.values()].sort((a,b)=>a.id.localeCompare(b.id))
      const version=this.store.inputVersion(goalId),effective=stateOf(this.facts(userId,goalId,changes,Date.parse(now)))
      const eventId='memory_review_'+digest([userId,goalId,version,changes,refs,effective]).slice(0,40)
      for(const row of pending)if(row.event_id!==eventId)this.db.prepare('UPDATE memory_goal_review SET superseded=1 WHERE event_id=?').run(row.event_id!)
      this.db.prepare(`INSERT OR IGNORE INTO health_dispatch(event_id,user_id,goal_id,input_version,snapshot,created_at) VALUES(?,?,?,?,'[]',?)`).run(eventId,userId,goalId,version,now)
      this.db.prepare('INSERT OR IGNORE INTO memory_goal_review(event_id,signals,tasks,effective_state) VALUES(?,?,?,?)')
        .run(eventId,JSON.stringify(changes),JSON.stringify(refs),effective)
    }
  }
  current(d:HealthDispatch,now=Date.now()):boolean {
    const review=d.memoryReview
    if(this.standby||!review||review.superseded||this.store.inputVersion(d.goalId)!==d.inputVersion||this.store.getGoal(d.userId,d.goalId)?.status!=='active'||this.store.isGoalDeleted(d.goalId))return false
    if(review.effectiveState!==stateOf(this.facts(d.userId,d.goalId,review.signals,now)))return false
    // A second relevant topic can arrive between a Worker read and the next pump.
    const changes=this.db.prepare(`SELECT s.memory_id,s.generation,d.topic FROM memory_plan_signal s JOIN memory m ON m.id=s.memory_id
      JOIN memory_detail d ON d.memory_id=m.id WHERE s.dirty=1 AND m.user_id=? AND (d.goal_id IS NULL OR d.goal_id=?)`).all(d.userId,d.goalId)
    for(const change of changes){
      if(review.signals.some(s=>s.id===change.memory_id&&s.generation===change.generation))continue
      if(this.candidates(d.userId,d.goalId,String(change.topic),String(change.memory_id),now).some(task=>review.tasks.some(ref=>ref.id===task.id)))return false
    }
    return review.tasks.every(ref=>{
      const task=this.store.getTask(d.userId,ref.id),current=task&&this.taskRef(task)
      return current&&current.occurrences===ref.occurrences&&(current.revision===ref.revision||this.store.taskRevisionOrigin(ref.id,current.revision)===d.eventId)
    })
  }
  retire(d:HealthDispatch):void{
    if(!d.memoryReview)return
    if(!d.memoryReview.superseded){
      for(const signal of d.memoryReview.signals)this.db.prepare('UPDATE memory_plan_signal SET dirty=1 WHERE memory_id=? AND generation=?').run(signal.id,signal.generation)
    }
    this.db.prepare('UPDATE health_dispatch SET result=? WHERE event_id=? AND result IS NULL').run(JSON.stringify({outcome:'superseded',types:[],reason:'Review inputs changed.'}),d.eventId)
  }
  proposalAllowed(d:HealthDispatch,taskId:string,at:string,evidence:UsedMemoryEvidence[]|undefined,now:number):boolean {
    if(!d.readSnapshot||!d.memoryReview?.tasks.some(ref=>ref.id===taskId)||!this.current(d,now))return false
    const task=this.store.getTask(d.userId,taskId)
    if(!task||this.store.taskRevisionOrigin(task.id,task.currentRevision)===d.eventId)return false
    const current=this.facts(d.userId,d.goalId,d.memoryReview.signals,now)
    return !!evidence?.some(e=>e.kind==='statement'&&current.some(f=>f.id===e.id))&&
      current.every(f=>!f.expiresAt||Date.parse(f.expiresAt)>Date.parse(at))
  }
  context(d:HealthDispatch,ticketId:string,memory?:MemoryService){
    if(!this.current(d)||d.result)throw new Error('memory_review_unavailable')
    const review=d.memoryReview!
    this.store.health.read(d.eventId,[])
    const facts=this.facts(d.userId,d.goalId,review.signals,Date.now())
    const current=memory?.present({userId:d.userId,goalId:d.goalId},facts,ticketId)??facts.map(f=>({...f,evidence_id:undefined}))
    return {goal_id:d.goalId,input_version:d.inputVersion,changes:[...new Set(review.signals.map(s=>s.reason))],
      tasks:review.tasks.map(ref=>{const task=this.store.getTask(d.userId,ref.id)!;return {...task,clock_change_authorized:this.canAdjustClock(task)}}),
      coordination:this.store.coordination.read(d.userId,d.goalId),
      current_statements:current.map(m=>({id:m.id,content:m.content,topic:m.topic,expires_at:m.expiresAt,evidence_id:m.evidence_id})),
      instruction:'Check the original task and recent direct instructions. Use the statement evidence IDs below. Offer one narrowly scoped time choice for an actionable human occurrence if its current time is unsuitable. Keep a fitting plan silently. Only move a future Agent-chosen clock within its original mandate and date. Preserve fixed commitments, other tasks, completion and recurrence. Use need_data for insufficient authority.'}
  }
  refusal(input:AlongChangeSetInput,scope:AlongCommitScope):string|undefined {
    if(!scope.triggerEventId?.startsWith('memory_review_'))return
    const d=this.store.health.get(scope.triggerEventId)
    if(!d?.memoryReview||d.result||!d.readSnapshot||d.userId!==scope.userId||d.goalId!==scope.allowedGoalId||!this.current(d))return 'memory_review_unavailable'
    const facts=this.facts(d.userId,d.goalId,d.memoryReview.signals,Date.now())
    if(!scope.memoryEvidence?.some(e=>e.kind==='statement'&&facts.some(f=>f.id===e.id)))return 'memory_review_current_evidence_required'
    for(const raw of input.ops){
      const op=raw as {op?:string;task_id?:string;fields?:Record<string,unknown>}|null
      if(!op||op.op!=='task.update'||!op.task_id||!op.fields||!d.memoryReview.tasks.some(ref=>ref.id===op.task_id)||
        Object.keys(op.fields).some(k=>k!=='scheduled_at'&&k!=='trigger')||op.fields.trigger!==undefined&&op.fields.trigger!=='keep')return 'outside_memory_review'
      const task=this.store.getTask(scope.userId,op.task_id),at=op.fields.scheduled_at,prior=task?.reminderPlan
      if(!task?.scheduledAt||Date.parse(task.scheduledAt)<=Date.now()||prior?.state!=='scheduled'||!this.canAdjustClock(task)||typeof at!=='string'||!Number.isFinite(Date.parse(at))||
        Date.parse(at)<=Date.now()||Date.parse(at)===Date.parse(task.scheduledAt))return 'memory_review_clock_not_delegated'
      if(this.store.taskRevisionOrigin(task.id,task.currentRevision)===d.eventId)return 'memory_review_already_adjusted'
      if(this.db.prepare("SELECT 1 FROM task_suggestion WHERE task_id=? AND json_extract(proposal,'$.memoryReview')=? AND state='pending'").get(task.id,d.eventId))return 'memory_review_choice_pending'
      const sourceClock=this.db.prepare(`SELECT m.timezone FROM task_revision r JOIN changeset c ON c.id=r.basis_changeset AND c.user_id=r.user_id
        JOIN message m ON m.event_id=c.trigger_event_id AND m.user_id=c.user_id AND m.audience='conversation' AND m.role='user'
        WHERE r.task_id=? AND r.scheduled_at IS NOT NULL AND m.timezone IS NOT NULL ORDER BY r.revision DESC LIMIT 1`).get(task.id)
      const zone=this.store.health.daily(task.id)?.zone??prior.timezone??(sourceClock?String(sourceClock.timezone):undefined)
      if(!zone)return 'memory_review_local_date_unknown'
      const day=new Intl.DateTimeFormat('en-CA',{timeZone:zone,dateStyle:'short'})
      if(day.format(new Date(at))!==day.format(new Date(task.scheduledAt)))return 'memory_review_preserve_occurrence_date'
      if(this.store.coordination.clockOccupied(scope.userId,d.goalId,at))return 'memory_review_time_occupied'
      if(facts.some(m=>m.expiresAt&&Date.parse(m.expiresAt)<=Date.parse(at)))return 'memory_review_exception_ends_before_task'
    }
  }
  finish(d:HealthDispatch,input:z.infer<typeof MEMORY_REVIEW_FINISH>){
    if(!this.current(d)||!d.readSnapshot)throw new Error('read_current_memory_review_first')
    if(d.result){
      if(d.result.outcome!==input.outcome||d.result.reason!==input.reason)throw new Error('memory_review_already_finished')
      return {outcome:d.result.outcome}
    }
    const changed=d.memoryReview!.tasks.some(ref=>{const task=this.store.getTask(d.userId,ref.id)!;return this.store.taskRevisionOrigin(ref.id,task.currentRevision)===d.eventId})
    const suggested=!!this.db.prepare("SELECT 1 FROM task_suggestion WHERE user_id=? AND goal_id=? AND json_extract(proposal,'$.memoryReview')=? AND state='pending'").get(d.userId,d.goalId,d.eventId)
    if((input.outcome==='suggest')!==suggested&&!changed)throw new Error('memory_review_outcome_must_match_persisted_proposal')
    if((input.outcome==='revise')!==changed)throw new Error('memory_review_outcome_must_match_applied_change')
    this.store.health.finish(d,{...input,types:[]})
    return {outcome:input.outcome}
  }
}
