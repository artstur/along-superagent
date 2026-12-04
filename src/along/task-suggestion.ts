import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { FeedbackAlternatives, FeedbackProposal } from './feedback-alternative.ts'
import { civilDayBounds } from './task-schedule.ts'
import { ARRANGEMENT } from './task-occurrence.ts'
import { shiftedActivity, type ScheduleCoordination, type ScheduleProposal } from './schedule-coordination.ts'
import type { AlongStore } from './store.ts'
import type { Recommendation } from './recommendation.ts'

const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/)
export const PROPOSAL=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('route'),task_id:id,occurrence_id:id,revision:z.number().int().positive(),preferred_option_id:id.optional()}).strict(),
  z.object({kind:z.literal('create'),arrangement:ARRANGEMENT,timezone:z.string().max(100),action_key:id.describe('Stable business slot for this action and occurrence. Reuse across reruns and date changes; use a distinct slot for the next occurrence.')}).strict(),
])
type Proposal=z.infer<typeof PROPOSAL>
export const SUGGESTION_DDL=`
CREATE TABLE IF NOT EXISTS task_route_mandate (
 task_id TEXT NOT NULL REFERENCES user_task(id),scope TEXT NOT NULL,event_id TEXT NOT NULL,quote TEXT NOT NULL,delegated INTEGER NOT NULL,PRIMARY KEY(task_id,scope)
);
CREATE TABLE IF NOT EXISTS task_suggestion (
 id TEXT NOT NULL,version INTEGER NOT NULL,user_id TEXT NOT NULL,goal_id TEXT NOT NULL REFERENCES goal(id),
 task_id TEXT NOT NULL REFERENCES user_task(id),source_event TEXT NOT NULL,material TEXT NOT NULL,
 proposal TEXT NOT NULL,options TEXT NOT NULL,expires_at TEXT NOT NULL,state TEXT NOT NULL,decision_event TEXT,option_id TEXT,effect TEXT,restored_from INTEGER,corrected_by TEXT,
 PRIMARY KEY(id,version)
);
CREATE INDEX IF NOT EXISTS suggestion_goal ON task_suggestion(user_id,goal_id,state);`
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,40)
type Option={id:string;title:string;reason:string;conditions:string[]}
/** Limit a recurring authority to an actual continuing instruction in the same clause. */
export function recurringChoice(text:string,quote:string) {
  return text.split(/[，,。；;!?！？\n]/).some(clause=>clause.includes(quote) && /每周|每次|以后|今后|一直|each week|every week|from now on/i.test(clause))
}
export function routeInstruction(text:string,quote:string) {
  if (!text.includes(quote) || /如果|比如|假设|例如|what if|for example/i.test(text)) return
  if (/我自己.{0,10}(?:选|决定)|我来选|不要.{0,6}(?:帮我|自动)选|I.{0,6}(?:will choose|pick myself)/i.test(quote)) return 'user'
  if (!/不要|不用|我自己|别|don't|do not/i.test(text) &&
      /(?:帮我|你来|由你|替我|自动).{0,12}(?:选|决定|定).{0,12}(?:路线|线路)|choose.{0,16}route.{0,8}for me/i.test(quote)) return 'agent'
}
/** Version verified options and commit a scoped user decision with its occurrence effect. */
export class SuggestionStore {
  constructor(private readonly db:DatabaseSync,private readonly coordination:ScheduleCoordination,private readonly feedback:FeedbackAlternatives) {}
  grant(task:string,scope:string,event:string,quote:string,delegated:boolean) {
    this.db.prepare(`INSERT INTO task_route_mandate VALUES(?,?,?,?,?) ON CONFLICT(task_id,scope) DO UPDATE SET
      event_id=excluded.event_id,quote=excluded.quote,delegated=excluded.delegated`).run(task,scope,event,quote,Number(delegated))
  }
  publish(store:AlongStore,user:string,goal:string,sourceTask:string,event:string,result:Recommendation,target:Proposal) {
    const source=store.assertTaskOwner(user,sourceTask)
    if (source.goalId!==goal || source.trigger?.actor!=='agent' || source.trigger.capability!=='research') throw Error('invalid_suggestion_source')
    const now=new Date().toISOString()
    let slot:string[],scheduledAt:string|undefined
    if(target.kind==='route') {
      const task=store.assertTaskOwner(user,target.task_id),item=store.occurrences.byId(user,task.id,target.occurrence_id)
      if(task.goalId!==goal || task.status!=='open' || task.trigger?.actor!=='user' || !item || item.steps || item.sleep || item.health ||
          item.revision!==target.revision || item.result!=='pending') throw Error('suggestion_target_changed')
      scheduledAt=item.arrangement.scheduled_at
      slot=[item.id,'route']
    } else {
      new Intl.DateTimeFormat('en',{timeZone:target.timezone})
      if (target.arrangement.remind_at || target.arrangement.route || target.arrangement.walking_evidence) throw Error('invalid_suggestion_arrangement')
      slot=[sourceTask,target.action_key]
    }
    const key='sug_'+digest([user,goal,...slot])
    const verified=result.options.filter(o=>o.status==='recommended' && o.sourceIds.length>0 && o.sourceIds.every(ref=>
      result.sources.some(s=>s.id===ref && Date.parse(s.expiresAt)>Date.parse(now))))
    // Research ids change between model calls. A declined option is scoped to this occurrence or local action day.
    const day=(p:Proposal)=>p.kind==='create'?civilDayBounds(p.arrangement.scheduled_at,p.timezone)[0]:p.occurrence_id
    const label=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu,'')
    const declined=new Set<string>()
    const decisions=this.db.prepare("SELECT proposal,options FROM task_suggestion WHERE id=? AND state='ignored' AND corrected_by IS NULL").all(key)
    for (const row of decisions) {
      if (day(JSON.parse(String(row.proposal)))!==day(target)) continue
      for (const option of JSON.parse(String(row.options)) as Option[]) declined.add(label(option.title))
    }
    const options=verified.filter(option=>!declined.has(label(option.title)))
    const declinedIds=verified.filter(option=>declined.has(label(option.title))).map(option=>option.id)
    if (verified.length && !options.length) {
      const retired=this.db.prepare(`UPDATE task_suggestion SET state='unavailable' WHERE id=? AND state='pending'
        AND version=(SELECT MAX(version) FROM task_suggestion WHERE id=?)`).run(key,key)
      if (retired.changes) store.appendSync({userId:user,goalId:goal,taskId:sourceTask,kind:'task_updated',payload:{suggestion_id:key}})
      return declinedIds
    }
    const choices=options.map(({id,title,reason,conditions})=>({id,title,reason,conditions}))
    const window=target.kind==='create'?target.arrangement:undefined
    const material=digest([slot,scheduledAt,result.timeWindow,result.constraints,
      window && [target.kind==='create' && target.timezone,window.prepare_at,window.scheduled_at,window.action_at,window.action_until,window.confirm_until],options.map(o=>
      [o.id,o.title,o.conditions,o.facts.map(f=>[f.label,f.value]),o.checks.map(c=>[c.kind,c.status])]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))])
    const previous=this.db.prepare('SELECT * FROM task_suggestion WHERE id=? ORDER BY version DESC LIMIT 1').get(key)
    if(previous?.source_event===event) return declinedIds
    const same=previous?.material===material
    if (same && previous.state!=='pending') return declinedIds
    const reuse=same && String(previous.expires_at)>now && (target.kind==='create' || previous.proposal===JSON.stringify(target))
    const version=Number(previous?.version??0)+(reuse?0:1)
    if(reuse) {
      this.db.prepare('UPDATE task_suggestion SET source_event=?,expires_at=?,options=?,proposal=? WHERE id=? AND version=?')
        .run(event,result.validUntil,JSON.stringify(choices),JSON.stringify(target),key,version)
    } else {
      this.db.prepare(`INSERT INTO task_suggestion(id,version,user_id,goal_id,task_id,source_event,material,proposal,options,expires_at,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(key,version,user,goal,sourceTask,event,material,JSON.stringify(target),JSON.stringify(choices),
        result.validUntil,choices.length?'pending':'unavailable')
    }
    const preferred=target.kind==='route'?(target.preferred_option_id?choices.find(o=>o.id===target.preferred_option_id):choices.length===1?choices[0]:undefined):undefined
    if (target.kind==='route' && preferred && this.db.prepare(`SELECT delegated FROM task_route_mandate WHERE task_id=?
      AND scope IN ('weekly',?) ORDER BY (scope=?) DESC LIMIT 1`).get(target.task_id,target.occurrence_id,target.occurrence_id)?.delegated) {
      const item=store.occurrences.byId(user,target.task_id,target.occurrence_id)!
      const previousChoice=this.db.prepare("SELECT effect FROM task_suggestion WHERE id=? AND state='delegated' ORDER BY version DESC LIMIT 1").get(key)
      const owned=previousChoice?.effect && JSON.parse(String(previousChoice.effect))
      if ((!item.arrangement.route || owned?.revision===item.revision) && result.validUntil>now)
        this.decide(store,user,goal,sourceTask,key,version,'accepted',preferred.id,event,now,true)
    }
    return declinedIds
  }
  visible(user:string,goal:string,now:string) {
    return this.db.prepare(`SELECT s.* FROM task_suggestion s JOIN user_task t ON t.id=s.task_id
      WHERE s.user_id=? AND s.goal_id=? AND s.state='pending' AND s.expires_at>? AND t.status!='cancelled'
      AND NOT EXISTS (SELECT 1 FROM task_suggestion n WHERE n.id=s.id AND n.version>s.version)
      AND (json_extract(s.proposal,'$.kind')='create' OR EXISTS (
        SELECT 1 FROM task_occurrence o JOIN user_task a ON a.id=o.task_id WHERE a.user_id=s.user_id AND a.goal_id=s.goal_id AND a.status='open'
        AND o.id=json_extract(s.proposal,'$.occurrence_id') AND o.revision=json_extract(s.proposal,'$.revision') AND o.result='pending'))`)
      .all(user,goal,now).filter(row=>{
        const target=JSON.parse(String(row.proposal)) as Proposal|ScheduleProposal|FeedbackProposal
        if (target.kind==='feedback_alternative') return Boolean(this.feedback.current(user,goal,target,now))
        return target.kind!=='reschedule'||Boolean(this.coordination.current(user,goal,target,now))
      }).map(row=>{
        const target=JSON.parse(String(row.proposal)) as Proposal|ScheduleProposal|FeedbackProposal
        return {id:String(row.id),version:Number(row.version),sourceTaskId:String(row.task_id),expiresAt:String(row.expires_at),
          ...(target.kind==='reschedule'?{kind:'reschedule' as const}:{}),
          ...(target.kind==='feedback_alternative' && target.preview ? target.preview : target.kind!=='create'?{occurrenceId:target.occurrence_id}:{title:target.arrangement.title,detail:target.arrangement.detail,scheduledAt:target.arrangement.scheduled_at,timezone:target.timezone}),options:JSON.parse(String(row.options)) as Option[]}
      })
  }
  decide(store:AlongStore,user:string,goal:string,sourceTask:string,key:string,version:number,decision:'accepted'|'ignored',
    optionId:string|undefined,event:string,now:string,delegated=false):string|undefined {
    const row=this.db.prepare('SELECT * FROM task_suggestion WHERE user_id=? AND goal_id=? AND task_id=? AND id=? ORDER BY version DESC LIMIT 1')
      .get(user,goal,sourceTask,key)
    if(!row || row.version!==version || store.getGoal(user,goal)?.status!=='active' || store.getTask(user,sourceTask)?.status==='cancelled') return 'suggestion_changed'
    if(row.state===decision && (row.option_id??undefined)===optionId) return 'duplicate'
    if(row.state!=='pending' || Date.parse(String(row.expires_at))<=Date.parse(now)) return 'suggestion_expired_or_replaced'
    const target=JSON.parse(String(row.proposal)) as Proposal|ScheduleProposal|FeedbackProposal
    const option=(JSON.parse(String(row.options)) as Option[]).find(o=>o.id===optionId)
    if(decision==='accepted' && !option) return 'invalid_suggestion_option'
    let taskId:string|undefined,occurrenceId:string|undefined,effect:Record<string,unknown>|undefined
    if (target.kind==='feedback_alternative') {
      const item=this.feedback.current(user,goal,target,now)?.item
      if (!item) return 'suggestion_target_changed'
      if (decision==='accepted') {
        const {route,...clock}=item.arrangement
        store.occurrences.reschedule(item,{...clock,title:target.title,detail:target.detail,
          ...(target.duration_minutes?{action_until:new Date(Date.parse(clock.action_at)+target.duration_minutes*60000).toISOString()}:{})},item.timezone)
        taskId=item.taskId;occurrenceId=item.id
        effect={taskId,occurrenceId,revision:item.revision+1,priorArrangement:item.arrangement}
      }
    } else if (target.kind==='reschedule') {
      const item=this.coordination.current(user,goal,target,now)?.item
      if (!item) return 'suggestion_target_changed'
      if (decision==='accepted') {
        store.occurrences.reschedule(item,shiftedActivity(item,target.scheduled_at),item.timezone)
        taskId=item.taskId;occurrenceId=item.id
        effect={taskId,occurrenceId,revision:item.revision+1,priorArrangement:item.arrangement}
      }
    } else if(target.kind==='route') {
      const task=store.getTask(user,target.task_id),item=store.occurrences.byId(user,target.task_id,target.occurrence_id)
      if(task?.goalId!==goal || task.status!=='open' || task.trigger?.actor!=='user' || !item || item.steps || item.sleep || item.health ||
        item.result!=='pending' || item.revision!==target.revision || Date.parse(item.arrangement.confirm_until??'')<=Date.parse(now)) return 'suggestion_target_changed'
      if(decision==='accepted') {
        store.occurrences.chooseRoute(item,option!.title)
        taskId=task.id;occurrenceId=item.id
        effect={taskId,occurrenceId,revision:item.revision+1,priorRoute:item.arrangement.route??null}
      }
    } else if(decision==='accepted') {
      const a=target.arrangement
      if(Date.parse(a.confirm_until??a.action_until??'')<=Date.parse(now)) return 'suggestion_target_changed'
      const previous=this.db.prepare("SELECT effect FROM task_suggestion WHERE id=? AND state='accepted' AND effect IS NOT NULL").all(key)
      if(previous.some(r=>{const effect=JSON.parse(String(r.effect));return effect.created && store.getTask(user,effect.taskId)?.status!=='cancelled'})) return 'suggestion_target_changed'
      taskId='t_'+digest([key,version])
      if(store.getTask(user,taskId)) return 'suggestion_target_changed'
      const task=store.insertTask({userId:user,goalId:goal,taskId,content:a.title})
      store.appendTaskRevision({userId:user,taskId,originEventId:event})
      store.triggers.put(store.assertTaskOwner(user,task.id),{kind:'waiting',actor:'user',capability:'reminder',resume:'user_input',reason:'等待本次完成反馈'},store.inputVersion(goal))
      store.occurrences.planOnce(user,taskId,{...a,detail:[a.detail,option!.title].join(' · ').slice(0,1200)},target.timezone)
      occurrenceId=store.getTask(user,taskId)?.occurrence?.id
      effect={taskId,occurrenceId,revision:1,taskRevision:1,created:true}
    }
    this.db.prepare('UPDATE task_suggestion SET state=?,option_id=?,decision_event=?,effect=? WHERE id=? AND version=?')
      .run(delegated?'delegated':decision,optionId??null,event,effect?JSON.stringify(effect):null,key,version)
    store.appendSync({userId:user,goalId:goal,taskId:taskId??sourceTask,kind:'task_updated',payload:{
      suggestion_id:key,suggestion_version:version,...(occurrenceId?{occurrence_id:occurrenceId}:{})}})
    if(taskId && taskId!==sourceTask) store.links.enqueue(user,sourceTask)
    return
  }
  correct(store:AlongStore,user:string,goal:string,key:string,version:number,original:string,event:string,now:string) {
    const row=this.db.prepare('SELECT s.*, (SELECT MAX(n.version) FROM task_suggestion n WHERE n.id=s.id) AS latest FROM task_suggestion s WHERE user_id=? AND goal_id=? AND id=? AND version=?').get(user,goal,key,version)
    if (!row || row.corrected_by || row.decision_event!==original || row.state==='ignored' && (row.latest!==version || String(row.expires_at)<=now) || !['accepted','ignored'].includes(String(row.state))) return false
    const target=JSON.parse(String(row.proposal)) as Proposal|ScheduleProposal|FeedbackProposal
    const effect=row.effect && JSON.parse(String(row.effect))
    let restorable=true
    if (effect) {
      const task=store.getTask(user,effect.taskId),item=store.occurrences.byId(user,effect.taskId,effect.occurrenceId)
      if (!task || task.goalId!==goal) return false
      restorable=task.status==='open' && !!item && item.revision===effect.revision && item.result==='pending' &&
        (!effect.created || task.currentRevision===effect.taskRevision)
      if (restorable && item) {
        if (effect.created) store.appendTaskRevision({userId:user,taskId:task.id,status:'cancelled',originEventId:event})
        else if (target.kind==='reschedule'||target.kind==='feedback_alternative') {
          store.occurrences.reschedule(item,ARRANGEMENT.parse(effect.priorArrangement),item.timezone)
          if (effect.priorArrangement.walking_evidence) store.reconcileWalking(user,{taskId:task.id})
          target.revision=item.revision+1
        } else {
          store.occurrences.chooseRoute(item,effect.priorRoute??undefined)
          if (!effect.priorRoute && item.arrangement.walking_evidence) store.reconcileWalking(user,{taskId:task.id})
          if(target.kind==='route') target.revision=item.revision+1
        }
        store.appendSync({userId:user,goalId:goal,taskId:task.id,kind:'task_updated',payload:{occurrence_id:item.id}})
      }
    }
    // Retain the original decision for audit. A late click still names the old version.
    this.db.prepare('UPDATE task_suggestion SET corrected_by=? WHERE id=? AND version=?').run(event,key,version)
    if (row.latest===version) this.db.prepare(`INSERT INTO task_suggestion(id,version,user_id,goal_id,task_id,source_event,material,proposal,options,expires_at,state,restored_from)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(key,version+1,user,goal,String(row.task_id),String(row.source_event),String(row.material),
      JSON.stringify(target),String(row.options),String(row.expires_at),restorable && String(row.expires_at)>now?'pending':'expired',Number(row.restored_from??version))
    store.appendSync({userId:user,goalId:goal,taskId:String(row.task_id),kind:'task_updated',payload:{suggestion_id:key,suggestion_version:version+1}})
    return true
  }
}
