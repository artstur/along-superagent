/** Material memory changes are pointers into governed SQLite state. Nothing in this outbox grants permission to act. */
import {existsSync,readFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {z} from 'zod'
import type {AlongStore, TaskRow} from '../store.ts'
import type {MemoryService} from './service.ts'
import type {HealthDispatch} from '../health-store.ts'
import type {AlongChangeSetInput, AlongCommitScope} from '../service.ts'
import {healthLocalDate} from '../health-daily.ts'
import {scheduleNumber} from '../reminder-plan.ts'
import {memoryTerms,planningAvailability} from './recall.ts'
import type {GovernedMemory, UsedMemoryEvidence} from './model.ts'

// Only the known rollback bundle stays in standby after activation. New ordinary releases
// can keep serving memory reviews without an operator rewriting the shared volume marker.
export function standbyMemoryReview(dbPath:string,bundlePath?:string):boolean {
  if(process.env.ALONG_MEMORY_REVIEW_STANDBY==='1')return true
  const marker=join(dirname(dbPath),'memory-review-active-bundle')
  if(!existsSync(marker))return false
  try{
    const fallback=/^fallback ([a-f0-9]{64})$/.exec(readFileSync(marker,'utf8').trim())
    if(!fallback)return true
    const running=createHash('sha256').update(readFileSync(bundlePath??fileURLToPath(import.meta.resolve('dsh-superagent')))).digest('hex')
    return running===fallback[1]
  }catch{return true}
}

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
type ClockGrant={kind:'delegated'}|{kind:'specified';localDate:string;clock:string;timezone:string}
type TaskRef={id:string;revision:number;occurrences:string;memoryIds?:string[]}
export type MemoryGoalReview={signals:Signal[];tasks:TaskRef[];effectiveState:string;superseded:boolean}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stateOf=(rows:GovernedMemory[])=>digest(rows.map(row=>[row.id,row.revision,row.sourceMessageIds]).sort())
export const MEMORY_REVIEW_FINISH=z.object({outcome:z.enum(['keep','revise','suggest','need_data']),reason:z.string().trim().min(2).max(400)}).strict()

const timeField=/^(?:的)?(?:开始|提醒|执行|活动)?(?:时间|时刻|时段)\s*/u
const permission=/^(?:你可以|允许你|请你?|由你|交给你|你来)[^，,。；;否不别勿]{0,24}(?:调整|移动|调动|改动|重排|更改)\s*$/u
const lockedClock=/^(?:请|还是|仍然?|务必|继续|保持|要|先|都|就|照常|一律){0,4}(?:不变|原样|照旧|固定|已定|(?:按|照)(?:照)?原(?:来|定|先)?(?:的)?(?:计划|安排|时间|时刻)|(?:不(?:要|用|许|能|得|准)?|别|勿)(?:再|随意|自动|自行)?(?:调整|调动|改动|更改|移动|改|动|挪))/u
const forbidsMoving=/(?:不(?:要|用|许|能|得|准)?|别|勿|禁止)(?:再|随意|自动|自行)?(?:调整|调动|更改|改动|移动|改|动|挪)[^，,。；;]{0,18}$/u

function restrictsClock(text:string,taskName:string):boolean {
  if(/(?:keep|leave) (?:the |its |my )?(?:start )?time (?:as is|unchanged|fixed)|(?:do not|don't|never) (?:move|reschedule|change the time)/iu.test(text))return true
  return text.split(/[。；;.!！\n，,]/u).some(clause=>{
    for(const clock of clause.matchAll(/时间|时刻|时段|几点/gu)){
      const before=clause.slice(0,clock.index),after=clause.slice(clock.index+clock[0].length).trim()
      if(lockedClock.test(after)||forbidsMoving.test(before)||/(?:没(?:有)?|从未|不曾|不再)(?:允许|授权|同意|要求)你/u.test(clause))return true
    }
    const only=/(?:只|仅)(?:允许|可以|能|可)?(?:你)?(?:自行|自动|直接)?(?:调整|更改|改动|改)(.+)$/u.exec(clause)
    return !!only && text.includes(taskName) && !/(?:时间|时刻|时段|几点)/u.test(only[1]!)
  })
}

const datedMove=/(?:改|调(?:整)?|移(?:动)?|挪)[^，,。；;！？!?]{0,32}?(?:到|至|为)[^。；;！？!?]{0,32}(?:点|时|[:：]|今[天晚早]|明[天晚早]|后天|周[一二三四五六日天]|早上|上午|晚上|中午|下午|\d{4}-\d{2}-\d{2})/u
function mentionsClockPermission(text:string):boolean {
  return /你可以|允许你|请你?|由你|交给你|你来|you may|you can|please/iu.test(text) &&
    (datedMove.test(text)||/(?:时间|时刻|时段|time).*(?:调整|改动|重排|更改)|(?:调整|改动|重排|更改).*(?:时间|时刻|时段)|reschedule/iu.test(text))
}

/** A permission cannot be detached from its speaker by splitting on a comma or quote.
 * A composite direct request may introduce the same activity, its usual time and the
 * timing contingency, then explicitly preserve other work. Unknown framing stays a proposal. */
function directClockInstruction(text:string,clause:string,taskName:string):boolean {
  const offset=text.indexOf(clause)
  if(offset<0||text.indexOf(clause,offset+clause.length)>=0)return false
  // A complete personal statement may precede a new instruction. A comma, colon,
  // semicolon, or an explicit introduction to quoted content does not change its speaker.
  const before=text.slice(0,offset),after=text.slice(offset+clause.length)
  if(/(?:如下|[：:])\s*[。.!！]\s*$/u.test(before))return false
  const sentenceStart=before.split(/[。.!！]/u).at(-1)??''
  const sentenceEnd=after.split(/[。.!！]/u)[0]??''
  const parts=(value:string)=>value.split(/[；;\n，,]/u).map(part=>part.trim()).filter(Boolean)
  for(const context of parts(sentenceStart)){
    if(/^(?:若|如果)(?:原(?:来)?的?)?(?:时间不合适|时段不合适|时间冲突)$/u.test(context))continue
    const request=/^(?:今天|今日|明天|明日)?(?:请|帮我)?(?:安排|计划)(?:一次|本次|这次)?(.+)$/u.exec(context)
    const usual=/^我(?:通常|平时|一般|习惯|喜欢|偏好)(?:在)?(?:午休|早上|上午|中午|下午|晚上|饭后|晚饭后)(?:时|后)?(.+)$/u.exec(context)
    const activity=(request??usual)?.[1]
    if(!activity||activity.length<2||!taskName.includes(activity))return false
  }
  return parts(sentenceEnd).every(tail=>
    /^(?:其他(?:事项|任务|安排)(?:保持|保留|维持)(?:现状|原(?:来|定)?(?:的)?安排|不变)|(?:别动|不要改动|不要调整)其他(?:事项|任务|安排)|谢谢)$/u.test(tail))
}

/** The clock must be the object of the permission; a grant for another field is independent. */
function delegatesClock(clause:string,taskName:string):boolean {
  const index=clause.indexOf(taskName)
  if(index<0)return false
  const before=clause.slice(0,index).trim(),after=clause.slice(index+taskName.length).trim()
  const field=timeField.exec(after)
  if(field){
    const rest=after.slice(field[0].length)
    if(!rest && permission.test(before))return true
    if(permission.test(rest) && /^(?:本次|这次|今天|今日)?$/u.test(before))return true
  }
  // “Reschedule” names the field on its own. The task must be the complete object.
  if(/^(?:as needed)?$/iu.test(after) && /^(?:you may|you can|please)\s+(?:automatically\s+)?reschedule(?: as needed)?(?:\s+the)?$/iu.test(before))return true
  return /^(?:改期|重新排期)$/u.test(after) && /^(?:你可以|允许你|请你?)(?:自行|自动|直接)?(?:给|把|将)?$/u.test(before)
}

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
  private identifiesTask(task:TaskRow,name:string):boolean {
    const peers=this.db.prepare("SELECT id FROM user_task WHERE user_id=? AND goal_id=? AND status='open' AND instr(content,?)>0 LIMIT 2")
      .all(task.userId,task.goalId,name)
    return peers.length===1&&peers[0]!.id===task.id
  }
  private clockGrant(task:TaskRow):ClockGrant|undefined {
    if(task.reminderPlan?.state!=='scheduled'||task.reminderPlan.source!=='agent')return
    // Anchor a grant in actual direct instructions. The clock chosen by an earlier Agent only
    // establishes provenance. Newer restrictive instructions and protected user clocks still win.
    const rows=this.db.prepare(`SELECT m.text,m.id,m.timezone,COALESCE(m.occurred_at,m.received_at) AS at FROM message m
      JOIN message_goal_link l ON l.message_id=m.id AND l.user_id=m.user_id
      JOIN event_inbox e ON e.event_id=m.event_id AND e.user_id=m.user_id AND e.event_type='along.user_message' AND e.status='accepted'
      WHERE m.user_id=? AND l.goal_id=? AND l.relation='direct' AND m.role='user' AND m.audience='conversation' AND m.direction='inbound'
      ORDER BY m.seq DESC LIMIT 40`).all(task.userId,task.goalId)
    for(const row of rows){
      const text=String(row.text)
      if(!this.store.memory.contextAllowed(task.userId,String(row.id),text,task.goalId))continue
      if(restrictsClock(text,task.content)||/不要.{0,6}(?:自动|改动|调整)|只(?:能|要|可)?(?:给我)?建议|先(?:问我|确认)|等我确认|ask me first|suggest(?:ions)? only|do not (?:move|reschedule)/iu.test(text))return
      if(/假如|比如|例如|据说|他说|她说|没说|没有说|不是说|是不是|是否|能否|[？?“”「」『』‘’"\x60]|\b(?:if|example|whether|hypothetically)\b/iu.test(text)){if(mentionsClockPermission(text))return;continue}
      for(const sentence of text.split(/[。；;.!！\n]/u).reverse()){
        // Scope this common contingency to a currently unsuitable time. Other conditions
        // need a separately grounded mandate, so leave the schedule available for a proposal.
        const normalized=sentence.replace(/(?:若|如果)(?:原(?:来)?的?)?(?:时间不合适|时段不合适|时间冲突)[，,]/gu,'')
        if(/若|如果|只有|除非|[“”「」]/u.test(normalized))continue
        for(const clause of normalized.split(/[，,]/u).reverse()){
          const fixed=/^\s*(?:你可以|允许你|请你?)(?:直接|自行)?(?:(?:调整|改动|移动)(?:本次|这次)?([^，,。]{1,32}?)|(?:把|将)(?:本次|这次)?([^，,。]{1,32}?)(?:改|调整|移动))(?:到|至|为)(今天|今日|明天|明日|后天|\d{4}-\d{2}-\d{2})(?:的)?(凌晨|早上|上午|中午|下午|晚上)?([零一二两三四五六七八九十\d]{1,3})(?:(?::|：)(\d{2})|(?:点|时)(半|(?:[零一二两三四五六七八九十\d]{1,3})分?)?)\s*$/u.exec(clause)
          if(fixed){
            const action=(fixed[1]??fixed[2])!.trim()
            if(action.length<2||!task.content.includes(action))continue
            if(!row.timezone||!this.identifiesTask(task,action)||!directClockInstruction(text,clause.trim(),task.content))return
            const timezone=String(row.timezone),relative=fixed[3]!,base=healthLocalDate(String(row.at),timezone)
            const localDate=relative.includes('-')?relative:new Date(Date.parse(base+'T00:00:00Z')+(/后天/.test(relative)?2:/明/.test(relative)?1:0)*86400000).toISOString().slice(0,10)
            let hour=scheduleNumber(fixed[5]!)
            if(/中午|下午|晚上/.test(fixed[4]??'')&&hour<12)hour+=12
            if(fixed[4]==='凌晨'&&hour===12)hour=0
            const minute=fixed[6]?Number(fixed[6]):fixed[7]==='半'?30:fixed[7]?scheduleNumber(fixed[7].replace(/分$/u,'')):0
            if(hour>=0&&hour<24&&minute>=0&&minute<60)return {kind:'specified',localDate,clock:[hour,minute].map(v=>String(v).padStart(2,'0')).join(':'),timezone}
            continue
          }
          if(delegatesClock(clause,task.content)){
            if(!this.identifiesTask(task,task.content)||!directClockInstruction(text,clause.trim(),task.content))return
            return {kind:'delegated'}
          }
        }
      }
      // A new apparent permission with unverified attribution cannot reactivate an older grant.
      if(mentionsClockPermission(text))return
    }
  }
  private planningWindow(userId:string,goalId:string,id:string,goalScoped:boolean,now:number):number|undefined {
    const fact=this.store.memory.effective(userId,goalId,now).find(m=>m.id===id)
    const horizon=now+7*86400000
    // The persisted pointer keeps its goal when a fact expires or is withdrawn. Only
    // current governed facts are ever returned to the Worker, including any standing replacement.
    if(goalScoped && fact && planningAvailability(fact))return Math.min(horizon,fact.expiresAt?Date.parse(fact.expiresAt):horizon)
    if(fact?.category!=='temporary'||!fact.expiresAt||!planningAvailability(fact))return
    // Temporary account facts are bounded review candidates, not a lexical claim of
    // relevance. The Worker must compare the original quotation with each selected slot.
    // Domain titles cannot reliably match personal availability paraphrases.
    return Math.min(Date.parse(fact.expiresAt),horizon)
  }
  private candidates(userId:string,goalId:string,topic:string,id:string,goalScoped:boolean,now:number):TaskRef[] {
    const store=this.store
    const tasks=this.db.prepare("SELECT id FROM user_task WHERE user_id=? AND goal_id=? AND status='open' ORDER BY id").all(userId,goalId)
    const title=store.currentGoalRevision(goalId)?.title??''
    const prior=new Set(this.db.prepare(`SELECT DISTINCT json_extract(t.value,'$.task_id') AS id FROM changeset c,
      json_each(c.result,'$.tasks') t WHERE c.user_id=? AND c.goal_id=? AND c.status='applied' AND EXISTS (
        SELECT 1 FROM json_each(c.result,'$.memory_evidence') e JOIN memory_detail md ON md.memory_id=json_extract(e.value,'$.id') WHERE md.topic=?)`)
      .all(userId,goalId,topic).map(row=>String(row.id)))
    // For a revoked/expired statement match its topic and historical associations only. Its words never reach a Worker.
    const reviewed=this.db.prepare(`SELECT DISTINCT json_extract(t.value,'$.id') AS task FROM memory_goal_review r JOIN health_dispatch d ON d.event_id=r.event_id,
      json_each(r.tasks) t WHERE d.user_id=? AND d.goal_id=? AND EXISTS(SELECT 1 FROM json_each(t.value,'$.memoryIds') s WHERE s.value=?)`).all(userId,goalId,id)
    for(const row of reviewed)prior.add(String(row.task))
    const terms=new Set(memoryTerms(topic))
    const until=this.planningWindow(userId,goalId,id,goalScoped,now),timed:{at:number;ref:TaskRef}[]=[]
    const result:TaskRef[]=[]
    for(const row of tasks){
      const task=store.getTask(userId,String(row.id))!,ref=this.taskRef(task)
      if(!ref)continue
      const text=task.content+(tasks.length===1?' '+title:'')
      if(prior.has(task.id)||memoryTerms(text).some(term=>terms.has(term))){result.push(ref);continue}
      if(until===undefined||task.trigger?.state==='cancelled')continue
      const occurrences=[task.occurrence,...task.additionalOccurrences??[]].filter(o=>o!==undefined)
      const times=task.trigger?.actor==='user' ? occurrences.filter(o=>o.result==='pending'&&!o.steps&&!o.sleep&&!o.health)
        .map(o=>Date.parse(o.arrangement.action_at??o.arrangement.scheduled_at)) : []
      // Legacy Agent plans can have a task clock without a structured human occurrence.
      // Admission enables a private read. A separate field-specific mandate governs any write.
      if(goalScoped&&!occurrences.length&&task.scheduledAt)times.push(Date.parse(task.scheduledAt))
      const at=Math.min(...times.filter(t=>t>=now&&t<until))
      if(Number.isFinite(at))timed.push({at,ref})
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
        const tasks=this.candidates(userId,goalId,String(row.topic),id,row.goal_id===goalId,Date.parse(now))
        if(!tasks.length)continue
        const batch=batches.get(goalId)??{userId,signals:[],tasks:new Map<string,TaskRef>()}
        batch.signals.push({id,generation:Number(row.generation),reason:String(row.reason)})
        for(const task of tasks){const old=batch.tasks.get(task.id);batch.tasks.set(task.id,{...task,memoryIds:[...new Set([...old?.memoryIds??[],id])].sort()})}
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
          if(current){const next=tasks.get(current.id);tasks.set(current.id,{...current,memoryIds:[...new Set([...ref.memoryIds??[],...next?.memoryIds??[]])].sort()})}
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
    const changes=this.db.prepare(`SELECT s.memory_id,s.generation,d.topic,d.goal_id FROM memory_plan_signal s JOIN memory m ON m.id=s.memory_id
      JOIN memory_detail d ON d.memory_id=m.id WHERE s.dirty=1 AND m.user_id=? AND (d.goal_id IS NULL OR d.goal_id=?)`).all(d.userId,d.goalId)
    for(const change of changes){
      if(review.signals.some(s=>s.id===change.memory_id&&s.generation===change.generation))continue
      if(this.candidates(d.userId,d.goalId,String(change.topic),String(change.memory_id),change.goal_id===d.goalId,now).some(task=>review.tasks.some(ref=>ref.id===task.id)))return false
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
  /** Host-owned applicability: never let the Worker omit an applicable exception. */
  private taskFacts(d:HealthDispatch,taskId:string,now:number) {
    const ref=d.memoryReview!.tasks.find(t=>t.id===taskId)
    const topics=this.topics(d.userId,(ref?.memoryIds??[]).map(id=>({id,generation:0,reason:'association'})))
    // An already-active constraint from an earlier, finished review is still binding.
    // Relevance belongs to the Host, not the current batch or the Worker's evidence list.
    return this.store.memory.effective(d.userId,d.goalId,now).filter(f=>topics.has(f.topic) ||
      this.candidates(d.userId,d.goalId,f.topic,f.id,f.goalId===d.goalId,now).some(candidate=>candidate.id===taskId))
  }
  proposalAllowed(d:HealthDispatch,taskId:string,at:string,evidence:UsedMemoryEvidence[]|undefined,now:number):boolean {
    if(!d.readSnapshot||!d.memoryReview?.tasks.some(ref=>ref.id===taskId)||!this.current(d,now))return false
    const task=this.store.getTask(d.userId,taskId)
    if(!task||this.store.taskRevisionOrigin(task.id,task.currentRevision)===d.eventId)return false
    const current=this.taskFacts(d,taskId,now)
    return !!evidence?.some(e=>e.kind==='statement'&&current.some(f=>f.id===e.id))&&
      current.every(f=>!f.expiresAt||Date.parse(f.expiresAt)>Date.parse(at))
  }
  context(d:HealthDispatch,ticketId:string,memory?:MemoryService){
    if(!this.current(d)||d.result)throw new Error('memory_review_unavailable')
    const review=d.memoryReview!
    this.store.health.read(d.eventId,[])
    const facts=[...new Map([...this.facts(d.userId,d.goalId,review.signals,Date.now()),...review.tasks.flatMap(t=>this.taskFacts(d,t.id,Date.now()))].map(f=>[f.id,f])).values()]
    const current=memory?.present({userId:d.userId,goalId:d.goalId},facts,ticketId)??facts.map(f=>({...f,evidence_id:undefined}))
    return {goal_id:d.goalId,input_version:d.inputVersion,changes:[...new Set(review.signals.map(s=>s.reason))],
      tasks:review.tasks.map(ref=>{const task=this.store.getTask(d.userId,ref.id)!;const grant=this.clockGrant(task);return {...task,clock_change_authorized:!!grant,clock_change_scope:grant}}),
      coordination:this.store.coordination.read(d.userId,d.goalId),
      current_statements:current.map(m=>({id:m.id,content:m.content,topic:m.topic,expires_at:m.expiresAt,evidence_id:m.evidence_id})),
      instruction:'Check the original task and recent direct instructions. Use the statement evidence IDs below. Account temporary statements are candidates, not proof of relevance: judge their semantic applicability to each task and keep unrelated tasks silently. Offer one narrowly scoped time choice or along_feedback_alternative for the same actionable human occurrence if the actual activity no longer fits. Use duration_minutes only to shorten this occasion within its existing action window. A preference never authorizes an automatic activity change. Keep a fitting plan silently. Only move a future Agent-chosen clock within its original mandate and date. Preserve fixed commitments, other tasks, completion and recurrence. Use need_data for insufficient authority.'}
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
      const grant=task&&this.clockGrant(task)
      if(!task?.scheduledAt||Date.parse(task.scheduledAt)<=Date.now()||prior?.state!=='scheduled'||!grant||typeof at!=='string'||!Number.isFinite(Date.parse(at))||
        Date.parse(at)<=Date.now()||Date.parse(at)===Date.parse(task.scheduledAt))return 'memory_review_clock_not_delegated'
      if(grant.kind==='specified'){
        const clock=new Intl.DateTimeFormat('en-GB',{timeZone:grant.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at))
        if(healthLocalDate(at,grant.timezone)!==grant.localDate||clock!==grant.clock||Date.parse(at)%60000!==0)return 'memory_review_only_specified_clock'
      }
      if(this.store.taskRevisionOrigin(task.id,task.currentRevision)===d.eventId)return 'memory_review_already_adjusted'
      if(this.db.prepare("SELECT 1 FROM task_suggestion WHERE task_id=? AND json_extract(proposal,'$.memoryReview')=? AND state='pending'").get(task.id,d.eventId))return 'memory_review_choice_pending'
      const sourceClock=this.db.prepare(`SELECT m.timezone FROM task_revision r JOIN changeset c ON c.id=r.basis_changeset AND c.user_id=r.user_id
        JOIN message m ON m.event_id=c.trigger_event_id AND m.user_id=c.user_id AND m.audience='conversation' AND m.role='user'
        WHERE r.task_id=? AND r.scheduled_at IS NOT NULL AND m.timezone IS NOT NULL ORDER BY r.revision DESC LIMIT 1`).get(task.id)
      const zone=this.store.health.daily(task.id)?.zone??prior.timezone??(grant.kind==='specified'?grant.timezone:undefined)??(sourceClock?String(sourceClock.timezone):undefined)
      if(!zone)return 'memory_review_local_date_unknown'
      const day=new Intl.DateTimeFormat('en-CA',{timeZone:zone,dateStyle:'short'})
      if(day.format(new Date(at))!==day.format(new Date(task.scheduledAt)))return 'memory_review_preserve_occurrence_date'
      if(this.store.coordination.clockOccupied(scope.userId,d.goalId,at))return 'memory_review_time_occupied'
      if(this.taskFacts(d,task.id,Date.now()).some(m=>m.expiresAt&&Date.parse(m.expiresAt)<=Date.parse(at)))return 'memory_review_exception_ends_before_task'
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
