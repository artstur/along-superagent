import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Trigger } from '../core/index.ts'
import { triggerForDelivery } from './delivery.ts'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { feedbackMemoryId } from './memory/observations.ts'
import type { UsedMemoryEvidence } from './memory/model.ts'
import { isCurrentMemoryEvidence } from './memory/service.ts'
import { civilDayBounds } from './task-schedule.ts'
import type { AlongStore } from './store.ts'

const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/)
export const FEEDBACK_ALTERNATIVE=z.object({
  task_id:id,occurrence_id:id,revision:z.number().int().positive(),input_version:z.number().int().nonnegative().describe('Use input_version from the current along_task_list or along_goal_read.goal; this is separate from the occurrence revision.'),
  title:z.string().trim().min(2).max(60),detail:z.string().trim().min(2).max(600).describe('Concise user-facing action and reason only. Do not expose evidence IDs, revisions, input versions or UTC clocks; do not claim unverified facilities or preserve an end time that duration_minutes changes.'),
  duration_minutes:z.number().int().min(1).max(1440).optional().describe('Memory-review suggestions only: shorten this occurrence within its existing explicit action_until; preserve its original start and recurrence.'),
}).strict()
type Advice=z.infer<typeof FEEDBACK_ALTERNATIVE>
export type FeedbackProposal=Advice & {kind:'feedback_alternative';source:string;memoryReview?:string;memory?:UsedMemoryEvidence[];preview?:{title:string;detail:string;scheduledAt:string;timezone:string}}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,40)
const normalize=(text:string)=>text.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase()
const leaveAlone=/不用(?:再)?(?:改|换|推荐|替代)|不(?:用|要)(?:给我)?(?:其他|其它|备选|建议)|(?:别|不要)(?:再)?(?:改|建议|推荐)|(?:^|[，。！,;；])(?:仍然|还是|就|请)?(?:照|按)原计划(?:进行|照常|吧|就好)?(?:[，。！,;；]|$)|原计划照常|no alternatives?|don.t (?:suggest|change)|keep (?:the )?original/iu

/** A single current user report can justify offering a different activity for its original slot. */
export class FeedbackAlternatives {
  constructor(private readonly store:AlongStore,private readonly db:DatabaseSync) {}
  private bindingKey(user:string,goal:string,task?:string) { return 'activity_feedback:'+hash([user,goal,task??null]) }
  /** Capture only a uniquely identifiable pending slot at intake. A delayed Worker cannot bind an old note to a newly created occurrence. */
  capture(user:string,goal:string,event:string,text:string,occurredAt:string,task?:string) {
    const at=new Date(occurredAt).toISOString()
    const rows=this.db.prepare(`WITH candidates AS (SELECT o.id,o.revision,o.slot,o.timezone,o.arrangement,
        ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY json_extract(o.arrangement,'$.scheduled_at'),o.id) AS period,
        (instr(?,t.content)>0 OR instr(?,json_extract(o.arrangement,'$.title'))>0) AS named
      FROM user_task t JOIN task_occurrence o ON o.task_id=t.id JOIN task_trigger r ON r.task_id=t.id
      WHERE t.user_id=? AND t.goal_id=? AND (? IS NULL OR t.id=?) AND t.status='open'
        AND json_extract(r.definition,'$.actor')='user' AND r.state!='cancelled' AND o.result='pending'
        AND o.slot NOT LIKE 'retired:%' AND o.slot NOT LIKE 'reminder:%'
        AND COALESCE(julianday(json_extract(o.arrangement,'$.action_until')),julianday(json_extract(o.arrangement,'$.confirm_until')),
          julianday(json_extract(o.arrangement,'$.action_at'))+1)>=julianday(?))
      SELECT * FROM candidates WHERE period=1 ORDER BY named DESC,id LIMIT 2`).all(text,text,user,goal,task??null,task??null,at)
    const row=rows[0]
    if (!row || rows[1]?.named===row.named) return
    const a=JSON.parse(String(row.arrangement))
    const first=Math.min(Date.parse(a.prepare_at),Date.parse(civilDayBounds(a.action_at,String(row.timezone))[0]))
    if (Date.parse(at)<first && !(row.slot==='once' && (task || row.named))) return
    const key=this.bindingKey(user,goal,task)
    const material=hash([row.id,row.revision,this.store.inputVersion(goal),normalize(text)])
    const previous=this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)
    if (task && previous && JSON.parse(String(previous.value)).material===material) return 'duplicate'
    const binding=JSON.stringify({event,id:row.id,revision:row.revision,material})
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key,binding)
    return 'captured'
  }
  /** Match the original delivery, authenticated note, live account/goal and its captured pending slot. */
  boundNote(trigger:Trigger) {
    if (trigger.source!=='along' || trigger.actor.source!=='along' || trigger.meta.event_type!=='along.message' || trigger.meta.kind!=='task.feedback') return
    const user=trigger.actor.id,goal=trigger.meta.goal_id,task=trigger.meta.task_id
    if (typeof goal!=='string' || typeof task!=='string') return
    const row=this.store.getDelivery(trigger.id)
    if (!row || row.userId!==user || !isDeepStrictEqual(triggerForDelivery(this.store,row),trigger)) return
    const binding=this.db.prepare('SELECT value FROM meta WHERE key=?').get(this.bindingKey(user,goal,task))
    const slot=binding && JSON.parse(String(binding.value))
    if (!slot || slot.event!==row.eventId) return
    const current=this.current(user,goal,{source:row.eventId,task_id:task,occurrence_id:slot.id,revision:slot.revision,
      input_version:this.store.inputVersion(goal)},new Date().toISOString())
    if (current) return {user,goal,task,event:row.eventId}
  }
  current(user:string,goal:string,target:Pick<FeedbackProposal,'source'|'task_id'|'occurrence_id'|'revision'|'input_version'|'memory'|'memoryReview'|'duration_minutes'>,now:string) {
    const task=this.store.getTask(user,target.task_id)
    if (!task || task.goalId!==goal || task.status!=='open' || task.trigger?.actor!=='user' || task.trigger.state==='cancelled' ||
        this.store.getGoal(user,goal)?.status!=='active' || this.store.isGoalDeleted(goal) ||
        this.store.inputVersion(goal)!==target.input_version ||
        target.memory?.length && !isCurrentMemoryEvidence(this.store,{userId:user,goalId:goal},target.memory)) return
    const item=task.occurrence
    if (!item || item.id!==target.occurrence_id || item.revision!==target.revision || item.result!=='pending' ||
        item.reminderRepeat || item.steps || item.sleep || item.health || item.arrangement.walking_evidence) return
    const end=item.arrangement.action_until ?? item.arrangement.confirm_until ?? civilDayBounds(item.arrangement.action_at,item.timezone)[1]
    if (target.duration_minutes!==undefined) {
      const until=Date.parse(item.arrangement.action_at)+target.duration_minutes*60000
      if (!target.memoryReview || !item.arrangement.action_until || until>=Date.parse(item.arrangement.action_until) ||
          until<=Date.parse(now)) return
    }
    if (target.memoryReview) {
      const review=this.store.health.get(target.memoryReview)
      if (!review || review.eventId!==target.source || review.userId!==user || review.goalId!==goal ||
          !this.store.memoryReviews.proposalAllowed(review,task.id,item.arrangement.action_at,target.memory,Date.parse(now)) ||
          !target.memory?.length || !isCurrentMemoryEvidence(this.store,{userId:user,goalId:goal},target.memory,item.arrangement.action_at) ||
          !isCurrentMemoryEvidence(this.store,{userId:user,goalId:goal},target.memory,item.arrangement.scheduled_at) ||
          (target.duration_minutes!==undefined && !this.store.memoryReviews.proposalAllowed(review,task.id,
            new Date(Date.parse(item.arrangement.action_at)+target.duration_minutes*60000-1).toISOString(),target.memory,Date.parse(now))) ||
          Date.parse(now)>=Date.parse(end)) return
      // This is a review candidate, never direct mutation authority. Acceptance still
      // revalidates the same source, goal version, task revision and occurrence.
      const text=JSON.stringify(target.memory.map(m=>[m.id,m.fingerprint]))
      return {item,message:{text},end:new Date(Date.parse(end)).toISOString()}
    }
    const source=this.store.findInboxEvent(user,target.source),message=this.store.getMessage(user,`msg:${user}:${target.source}`)
    if (Date.parse(now)>=Date.parse(end) || !source || source.status!=='accepted' || !message || message.role!=='user' || message.direction!=='inbound' ||
        message.seq<=this.store.workspace(user).messageSeq || this.store.memory.blocked(user,message.id) || leaveAlone.test(message.text)) return
    const occurred=Date.parse(source.occurredAt??message.receivedAt)
    if (!Number.isFinite(occurred) || occurred>Date.parse(now) || Date.parse(message.receivedAt)>=Date.parse(end)) return
    const binding=this.db.prepare('SELECT value FROM meta WHERE key=?').get(this.bindingKey(user,goal,source.kind==='task.feedback'?task.id:undefined))
    const captured=binding && JSON.parse(String(binding.value))
    if (!captured || captured.id!==item.id || captured.revision!==item.revision) return
    const latest=this.db.prepare(`SELECT m.seq,m.text FROM message m JOIN event_inbox e ON e.user_id=m.user_id AND e.event_id=m.event_id
      WHERE m.user_id=? AND e.status='accepted' AND e.kind='task.feedback' AND json_extract(e.payload,'$.task_id')=?
      AND (e.goal_id IS NULL OR e.goal_id=?) AND (e.task_id IS NULL OR e.task_id=?) AND json_extract(e.payload,'$.note')=m.text
      ORDER BY m.seq DESC LIMIT 1`).get(user,task.id,goal,task.id)
    if (latest && Number(latest.seq)>message.seq && normalize(String(latest.text))!==normalize(message.text)) return
    if (captured.event!==target.source && !(source.kind==='task.feedback' && latest && normalize(String(latest.text))===normalize(message.text))) return
    if (source.kind==='task.feedback') {
      const newerDirect=this.db.prepare(`SELECT 1 FROM message m JOIN message_goal_link l ON l.message_id=m.id AND l.goal_id=? AND l.relation='direct'
        WHERE m.user_id=? AND m.role='user' AND m.direction='inbound' AND m.audience='conversation' AND m.seq>? LIMIT 1`).get(goal,user,message.seq)
      if (newerDirect) return
      if ((source.taskId && source.taskId!==task.id) || (source.goalId && source.goalId!==goal) ||
          this.store.memory.derivedWithdrawn(user,feedbackMemoryId(goal,task.id),goal)) return
      const payload=source.payload as {note?:string;task_id?:string}
      if (message.audience!=='background' || payload.task_id!==task.id || payload.note!==message.text || !payload.note.trim()) return
    } else {
      if (source.eventType!=='along.user_message' || message.audience!=='conversation' ||
          !this.store.isCurrentChatInput(user,target.source,goal) || !this.store.memory.contextAllowed(user,message.id,message.text,goal)) return
      if (!source.goalId || source.goalId!==goal || source.taskId && source.taskId!==task.id) return
    }
    return {item,message,end:new Date(Date.parse(end)).toISOString()}
  }
  offer(user:string,goal:string,event:string,input:Advice,memory?:UsedMemoryEvidence[]) {
    const now=new Date().toISOString()
    if (this.store.getTask(user,input.task_id)?.goalId!==goal || this.store.getGoal(user,goal)?.status!=='active')
      return {status:'quiet' as const,suggestion_pending:false}
    const versionNow=this.store.inputVersion(goal)
    if (input.input_version!==versionNow) return {status:'stale' as const,reason:'input_version_changed',suggestion_pending:false,
      current_input_version:versionNow,guidance:'No suggestion was saved. Read along_task_list or along_goal_read again, reconsider the note, and retry with the observed input version if a substitute still fits.'}
    const target:FeedbackProposal={...input,kind:'feedback_alternative',source:event,...(memory?.length?{memory}:{}),
      ...(event.startsWith('memory_review_')?{memoryReview:event}:{})}
    const valid=this.current(user,goal,target,now)
    if (!valid || normalize(input.title)===normalize(valid.item.arrangement.title)) return {status:'quiet' as const,suggestion_pending:false}
    if (now<valid.item.arrangement.prepare_at) target.preview={title:'调整本次活动',detail:'原安排：'+valid.item.arrangement.title,
      scheduledAt:valid.item.arrangement.scheduled_at,timezone:valid.item.timezone}
    const key='sug_'+hash([user,goal,input.occurrence_id,'feedback_alternative'])
    const material=hash([input.revision,normalize(valid.message.text)])
    const previous=this.db.prepare('SELECT * FROM task_suggestion WHERE id=? ORDER BY version DESC LIMIT 1').get(key)
    // A differently phrased explanation alone does not reopen a fallback the person already declined.
    if (previous?.state==='ignored' && !/(?:再|重新|另外|现在).{0,12}(?:推荐|建议|换个|给我.{0,3}(?:备选|方案))|another (?:option|suggestion)|suggest again/iu.test(valid.message.text))
      return {status:'unchanged' as const,suggestion_pending:false}
    if (previous?.material===material && ['ignored','accepted','pending'].includes(String(previous.state)))
      return {status:'unchanged' as const,suggestion_pending:previous.state==='pending'}
    const version=Number(previous?.version??0)+1
    const options=[{id:'alternative',title:input.title,reason:input.detail,conditions:[input.duration_minutes?'仅调整本次活动，保留开始时间，缩短为'+input.duration_minutes+'分钟':'仅调整本次活动，保留原定时间']}]
    this.db.prepare(`INSERT INTO task_suggestion(id,version,user_id,goal_id,task_id,source_event,material,proposal,options,expires_at,state)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending')`).run(key,version,user,goal,input.task_id,event,material,JSON.stringify(target),JSON.stringify(options),valid.end)
    this.store.appendSync({userId:user,goalId:goal,taskId:input.task_id,kind:'task_updated',payload:{suggestion_id:key,suggestion_version:version}})
    return {status:'suggested' as const,id:key,version,suggestion_pending:true}
  }
}
