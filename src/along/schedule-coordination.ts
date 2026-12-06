import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { AlongStore } from './store.ts'
import type { ManualOccurrence } from './task-occurrence.ts'
import type { UsedMemoryEvidence } from './memory/model.ts'
import { isCurrentMemoryEvidence } from './memory/service.ts'
import { GOAL_DELETED_PREFIX } from './schema.ts'
import { scheduleNumber } from './reminder-plan.ts'

const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/)
const quote=z.string().trim().min(2).max(200)
const combine=z.object({preference_quote:quote.optional(),activity_quote:quote.optional()}).strict()

export const SCHEDULE_ADVICE=z.object({
  task_id:id,occurrence_id:id,revision:z.number().int().positive(),input_version:z.number().int().nonnegative(),
  combine:combine.optional().describe('Optional combination. Quote the person’s explicit rule that one activity can also count towards another and the actual activity from the bound goal’s latest direct user message. Both exact quotes are required to publish.'),
  scheduled_at:z.iso.datetime({offset:true}).describe('Proposed new start of this goal’s activity. No task changes until the user accepts.')
}).strict()
type Advice=z.infer<typeof SCHEDULE_ADVICE>
export type ScheduleProposal=Advice & {kind:'reschedule';memory?:UsedMemoryEvidence[];memoryReview?:string}
type Window={start:string;end?:string}
const week=7*24*60*60_000
const iso=(ms:number)=>new Date(ms).toISOString()
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,40)

// Keep the complete evidence sentence so shortening a quote cannot remove its qualification or negation.
const sentences=(text:string)=>text.split(/[。！？!?；;\n]+/u).map(s=>s.trim()).filter(Boolean)
function quotedSentence(text:string,quote:string) {
  const raw=quote.trim().replace(/[。！？!?；;]+$/u,'')
  return raw&&sentences(text).find(sentence=>sentence.length<=200&&sentence.includes(raw))
}
const equivalence=/计入|计作|算作|算入|算进|也算|抵作|替代|代替|合并|共用|顺便|顺手|一并|一起完成|两件事|一举两得|counts? (?:as|towards?)|doubles? as|in place of|instead of|at the same time|combine/i
const denied=/不(?:要|再|能|可|算|计|应)|别把|取消|不想|假设|例如|举例|what if|for example|cannot|can.t|do not|don.t|does not|doesn.t/i
// 「一个半小时 / 1个半小时」是 1.5 小时：原正则只在「一」后找单位，匹配失败后回退到
// 「半」+「小时」，把 90 分钟读成 30 分钟，合并建议的活动窗口随之被缩短。
export function durations(text:string) {
  return [...text.matchAll(/([\d零一二两三四五六七八九十]+)\s*个\s*半\s*(小时|分钟|minutes?\b|hours?\b)|([\d零一二两三四五六七八九十]+|半)\s*(分钟|小时|minutes?\b|hours?\b)/giu)].map(match=>{
    const withHalf=match[1]!==undefined
    const amount=withHalf?scheduleNumber(match[1]!)+0.5:(match[3]==='半'?0.5:scheduleNumber(match[3]!))
    return {minutes:amount*(/小时|hour/i.test(withHalf?match[2]!:match[4]!)?60:1),
      before:text.slice(0,match.index),after:text.slice(match.index+match[0].length)};
  })
}
function compatibleDuration(rule:string,minutes:number|undefined) {
  const required=durations(rule)
  if (!required.length) return true
  if (required.length!==1 || minutes===undefined) return false
  const {minutes:threshold,before,after}=required[0]!
  if (threshold<=0) return false
  if (/(?:至少|不少于|不低于|at least)\s*$/iu.test(before)) return minutes>=threshold
  if (/(?:最多|不超过|至多|at most)\s*$/iu.test(before)||/^以(?:内|下)/u.test(after)) return minutes<=threshold
  if (/(?:超过|多于|more than)\s*$/iu.test(before)) return minutes>threshold
  if (/(?:少于|不足|less than)\s*$/iu.test(before)) return minutes<threshold
  return minutes>=threshold
}
function overlap(a:Window,b:Window) {
  if (!a.end) return b.end ? b.start<=a.start && a.start<b.end : a.start===b.start
  if (!b.end) return a.start<=b.start && b.start<a.end
  return a.start<b.end && b.start<a.end
}
function activityWindow(item:ManualOccurrence,delta=0):Window {
  const a=item.arrangement
  return a.action_until ? {start:iso(Date.parse(a.action_at)+delta),end:iso(Date.parse(a.action_until)+delta)}
    : {start:iso(Date.parse(a.scheduled_at)+delta)}
}
export function shiftedActivity(item:ManualOccurrence,proposed:string) {
  const arrangement={...item.arrangement},delta=Date.parse(proposed)-Date.parse(arrangement.scheduled_at)
  for (const clock of ['scheduled_at','action_at','action_until','prepare_at','confirm_until','remind_at'] as const) {
    if (arrangement[clock]) arrangement[clock]=iso(Date.parse(arrangement[clock])+delta)
  }
  // Original walking evidence authorized the original time window.
  if (arrangement.walking_evidence) {
    delete arrangement.walking_evidence
    arrangement.detail='在调整后的活动时段内散步，完成后可手动确认。'
  }
  return arrangement
}

/** Read only structured activity times. Other goals' content, identifiers, reminders and health-day windows are excluded. */
export class ScheduleCoordination {
  constructor(private readonly store:AlongStore,private readonly db:DatabaseSync) {}
  private windows(user:string,goal:string,from:string,to:string,own=false,omit=''):Window[] {
    const rows=this.db.prepare(`WITH activities AS (
      SELECT CASE WHEN json_extract(o.arrangement,'$.action_until') IS NULL THEN json_extract(o.arrangement,'$.scheduled_at')
        ELSE json_extract(o.arrangement,'$.action_at') END start,json_extract(o.arrangement,'$.action_until') AS end
      FROM task_occurrence o JOIN user_task t ON o.task_id=t.id JOIN goal g ON g.id=t.goal_id
      JOIN task_trigger r ON r.task_id=t.id AND r.user_id=t.user_id
      WHERE t.user_id=? AND g.user_id=t.user_id AND t.goal_id ${own?'=':'!='} ? AND g.status='active' AND t.status='open'
        AND json_extract(r.definition,'$.actor')='user' AND r.state!='cancelled' AND o.result='pending'
        AND o.slot NOT LIKE 'reminder:%' AND o.slot NOT LIKE 'retired:%' AND o.id!=?
        AND NOT EXISTS (SELECT 1 FROM meta WHERE key=?||g.id)
    ) SELECT DISTINCT start,end FROM activities WHERE start<? AND ((end IS NULL AND start>=?) OR end>?) ORDER BY start,end`)
      .all(user,goal,omit,GOAL_DELETED_PREFIX,to,from,from)
    return rows.map(r=>({start:String(r.start),...(r.end?{end:String(r.end)}:{})}))
  }
  clockOccupied(user:string,goal:string,at:string):boolean {
    const start=iso(Date.parse(at)),end=iso(Date.parse(at)+1)
    return this.windows(user,goal,start,end).length>0||this.windows(user,goal,start,end,true).length>0
  }
  read(user:string,goal:string,directEventId?:string) {
    const now=new Date().toISOString(),until=iso(Date.parse(now)+week)
    if (this.store.assertGoalOwner(user,goal).status!=='active'||this.store.isGoalDeleted(goal)) return {from:now,until,busy:[],linked:[],truncated:false}
    const windows:Window[]=[]
    for (const row of this.windows(user,goal,now,until)) {
      const start=row.start<now?now:row.start,end=row.end&&row.end>until?until:row.end
      const previous=windows.at(-1)
      // Occupancy is a union. Individual overlaps and times outside the requested horizon stay private.
      if (previous?.end&&(start<previous.end||start===previous.end&&end)) {
        if (end&&end>previous.end) previous.end=end
      } else if (previous&&!previous.end&&previous.start===start) {
        if (end) previous.end=end
      } else windows.push({start,...(end?{end}:{})})
    }
    const approved=this.db.prepare(`SELECT DISTINCT l.task_id,json_extract(l.definition,'$.source.id') occurrence
      FROM goal_event_link l JOIN user_task t ON t.id=l.task_id JOIN goal g ON g.id=t.goal_id
      WHERE l.user_id=? AND l.goal_id=? AND t.user_id=l.user_id AND g.user_id=l.user_id AND t.status!='cancelled'
        AND g.status='active' AND json_extract(l.definition,'$.source.kind')='occurrence'`).all(user,goal)
    const completed=approved.some(row=>this.store.occurrences.byId(user,String(row.task_id),String(row.occurrence))?.result==='completed')
    const busy=windows.slice(0,100)
    const result={from:now,until,busy,truncated:windows.length>100,linked:completed?[{state:'completed' as const}]:[]}
    if(!directEventId)return result
    const direct=this.directInput(user,goal)
    if(!direct?.timezone||direct.eventId!==directEventId)return result
    try {
      const clock=new Intl.DateTimeFormat('sv-SE',{timeZone:direct.timezone,year:'numeric',month:'2-digit',day:'2-digit',
        hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'})
      return {...result,timezone:direct.timezone,busy:busy.map(window=>({...window,local_start:clock.format(Date.parse(window.start)),
        ...(window.end?{local_end:clock.format(Date.parse(window.end))}:{})}))}
    } catch {return result} // Keep UTC for an unknown legacy timezone.
  }
  private directInput(user:string,goal:string) {
    const message=this.db.prepare(`SELECT m.event_id,m.text,m.timezone,m.received_at FROM message m
      JOIN message_goal_link l ON l.message_id=m.id AND l.goal_id=? AND l.relation='direct'
      JOIN event_inbox e ON e.user_id=m.user_id AND e.event_id=m.event_id AND e.status='accepted' AND e.event_type='along.user_message'
      WHERE m.user_id=? AND m.role='user' AND m.direction='inbound' AND m.audience='conversation' ORDER BY m.seq DESC LIMIT 1`).get(goal,user)
    if (message&&this.store.isCurrentChatInput(user,String(message.event_id),goal))
      return {eventId:String(message.event_id),text:String(message.text),timezone:message.timezone?String(message.timezone):undefined,receivedAt:String(message.received_at)}
  }
  private combination(user:string,goal:string,input:ScheduleProposal,message:ReturnType<ScheduleCoordination['directInput']>) {
    const pref=input.combine?.preference_quote,activity=input.combine?.activity_quote
    if (!message||!pref||!activity||pref===activity) return
    const direct=message.text,fact=quotedSentence(direct,activity)
    if (!fact||denied.test(fact)) return
    if (/今天|今日|today/i.test(fact)) {
      if (!message.timezone) return
      let localDay:Intl.DateTimeFormat
      try { localDay=new Intl.DateTimeFormat('sv-SE',{timeZone:String(message.timezone)}) } catch { return }
      if (localDay.format(Date.parse(message.receivedAt))!==localDay.format(Date.parse(input.scheduled_at))) return
    }
    const first=/(?:最早|earliest(?: at)?)\s*(\d{1,2}):([0-5]\d)/i.exec(fact)
    if (first) {
      if (!message.timezone) return
      let clock:Intl.DateTimeFormat
      try { clock=new Intl.DateTimeFormat('en-GB',{hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:String(message.timezone)}) } catch { return }
      if (clock.format(Date.parse(input.scheduled_at))<first[1]!.padStart(2,'0')+':'+first[2]) return
    }
    const duration=durations(fact)
    const minutes=duration.length===1&&!/大概|可能|也许|不确定|大约|approximately|maybe|uncertain/i.test(fact)?duration[0]!.minutes:undefined
    const ids=new Set(input.memory?.filter(m=>m.kind==='statement').map(m=>m.id))
    const rules=this.store.memory.effective(user,goal).filter(m=>ids.has(m.id)&&m.assertion==='explicit').map(m=>m.content)
    for (const source of [...rules,direct]) {
      const rule=quotedSentence(source,pref)
      if (rule&&rule!==fact&&equivalence.test(rule)&&!denied.test(rule)&&compatibleDuration(rule,minutes)) return {rule,activity:fact,minutes}
    }
  }
  current(user:string,goal:string,input:ScheduleProposal,now:string) {
    if(input.memory?.some(m=>m.taskWindow && m.taskWindow.taskId!==input.task_id))return
    if (this.store.getGoal(user,goal)?.status!=='active' || this.store.isGoalDeleted(goal) ||
        input.input_version!==this.store.inputVersion(goal)) return
    const task=this.store.getTask(user,input.task_id)
    if (!task||task.goalId!==goal||task.status!=='open'||task.trigger?.actor!=='user'||task.trigger.state==='cancelled') return
    const item=this.store.occurrences.byId(user,task.id,input.occurrence_id)
    if (!item||item.revision!==input.revision||item.result!=='pending'||item.reminderRepeat||item.steps||item.sleep||item.health) return
    const review=input.memoryReview&&this.store.health.get(input.memoryReview)
    if(input.memoryReview&&(!review||review.userId!==user||review.goalId!==goal||!this.store.memoryReviews.proposalAllowed(review,task.id,input.scheduled_at,input.memory,Date.parse(now))))return
    const original=activityWindow(item),delta=Date.parse(input.scheduled_at)-Date.parse(item.arrangement.scheduled_at)
    const proposed=activityWindow(item,delta),until=iso(Date.parse(now)+week)
    if(input.memory?.length){
      for(const time of new Set([item.arrangement.scheduled_at,original.start,input.scheduled_at,proposed.start]))
        if(!isCurrentMemoryEvidence(this.store,{userId:user,goalId:goal},input.memory,time))return
    }
    if (!delta||original.start<=now||original.start>=until||proposed.start<=now||(proposed.end??proposed.start)>=until) return
    const direct=this.directInput(user,goal)
    const noSeparate=/(?:不能|不再|不想|不要|没(?:有)?时间|没(?:有)?空|别)(?:再)?(?:另外|单独|专门|额外)|no (?:additional|separate|extra) time|can(?:not|'t) (?:fit in|make time for) (?:a |an )?(?:separate|extra)/iu
    if (!input.combine&&direct&&noSeparate.test(direct.text)) return
    const combined=input.combine&&this.combination(user,goal,input,direct)
    if (input.combine&&!combined) return
    if (combined?.minutes && combined.minutes>0) {
      const activityEnd=iso(Date.parse(proposed.start)+combined.minutes*60_000)
      if (!proposed.end||activityEnd>proposed.end) proposed.end=activityEnd
      if (proposed.end>=until) return
    }
    const peers=this.windows(user,goal,now,until)
    if ((!input.memoryReview&&!peers.some(w=>overlap(original,w)))||peers.some(w=>overlap(proposed,w))||
        this.windows(user,goal,now,until,true,item.id).some(w=>overlap(proposed,w))) return
    return {item,combined}
  }
  suggest(user:string,goal:string,input:Advice,memory?:UsedMemoryEvidence[],memoryReview?:string) {
    return this.store.atomic(()=>{
      const now=new Date().toISOString()
      if (input.input_version!==this.store.inputVersion(goal)) return {status:'stale' as const}
      if(memoryReview&&this.store.health.get(memoryReview)?.result)return {status:'stale' as const}
      const proposal:ScheduleProposal={...input,...(memoryReview?{memoryReview}:{}),scheduled_at:iso(Date.parse(input.scheduled_at)),kind:'reschedule',...(memory?.length?{memory}:{})}
      const current=this.current(user,goal,proposal,now)
      if (!current) return {status:'quiet' as const}
      const {item,combined}=current
      const key='sug_'+hash([user,goal,item.id,'reschedule']),material=hash([item.revision,input.input_version])
      const prior=this.db.prepare('SELECT version,state,material,proposal FROM task_suggestion WHERE id=? ORDER BY version DESC LIMIT 1').get(key)
      if (prior?.state==='ignored'||prior?.state==='accepted'||prior?.material===material&&prior.state==='pending'&&
          this.current(user,goal,JSON.parse(String(prior.proposal)),now)) return {status:'unchanged' as const}
      const local=new Intl.DateTimeFormat('zh-CN',{timeZone:item.timezone,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
      const window=shiftedActivity(item,proposal.scheduled_at)
      const conditions=window.action_until?['活动截止 '+local.format(Date.parse(window.action_until))]:[]
      const reason=combined
        ? `你定过「${combined.rule}」。这次你说「${combined.activity}」，可以按这个约定合并安排。`
        : memoryReview?'按你最新的安排条件，这个时段更合适。接受后只调整本次活动。' : '原时段与另一项目标的活动重叠，建议的时段避开了 Along 中已有的安排。'
      const options=[{id:'move',title:'改到 '+local.format(Date.parse(proposal.scheduled_at)),reason,conditions}]
      const version=Number(prior?.version??0)+1
      this.db.prepare(`INSERT INTO task_suggestion(id,version,user_id,goal_id,task_id,source_event,material,proposal,options,expires_at,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,'pending')`).run(key,version,user,goal,input.task_id,key+'_'+version,material,JSON.stringify(proposal),JSON.stringify(options),activityWindow(item).start)
      this.store.appendSync({userId:user,goalId:goal,taskId:input.task_id,kind:'task_updated',payload:{suggestion_id:key,suggestion_version:version}})
      return {status:'suggested' as const,id:key,version}
    })
  }
  /** A changed peer may have no other sync event in the receiving goal. Remove its obsolete card once. */
  reconcile(user:string,now:string) {
    const rows=this.db.prepare(`SELECT * FROM task_suggestion s WHERE user_id=? AND state='pending' AND json_extract(proposal,'$.kind') IN ('reschedule','feedback_alternative')
      AND NOT EXISTS(SELECT 1 FROM task_suggestion n WHERE n.id=s.id AND n.version>s.version)`).all(user)
    for (const r of rows) {
      const proposal=JSON.parse(String(r.proposal)),goal=String(r.goal_id)
      if (String(r.expires_at)>now && (proposal.kind==='feedback_alternative' ?
          this.store.feedbackAlternatives.current(user,goal,proposal,now) : this.current(user,goal,proposal,now))) continue
      this.db.prepare("UPDATE task_suggestion SET state='expired' WHERE id=? AND version=?").run(r.id!,r.version!)
      this.store.appendSync({userId:user,goalId:String(r.goal_id),taskId:String(r.task_id),kind:'task_updated',
        payload:{suggestion_id:r.id,suggestion_version:r.version}})
    }
  }
}
