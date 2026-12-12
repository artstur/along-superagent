import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { scheduledWalk, walkingCard } from './walking-evidence.ts'
import { HealthDayStore } from './task-health-day.ts'
import { civilDayBounds, civilMinutesAfter, nextDailyTime, shiftCivilWeeks } from './task-schedule.ts'
import { z } from 'zod'

// The activity clock is independent of the scheduler's reminder/dispatch clock.
const instant = z.iso.datetime({ offset: true })
export const ARRANGEMENT = z.object({
  title: z.string().trim().min(1).max(60).describe('A concise action phrase for this occurrence in the user’s language. Put logistics and fallback instructions in detail.'),
  detail: z.string().trim().min(1).max(1200),
  scheduled_at: instant,
  prepare_at: instant,
  action_at: instant,
  remind_at: instant.optional(),
  walking_evidence:z.object({
    evidence:z.string().trim().min(2).max(300),
    minimum_minutes:z.number().int().positive().max(1440).optional(),
  }).strict().optional().describe('Optional for a plain one-off walk today. Quote the direct request and include only its explicit duration. Use the actual activity window.'),
  route:z.string().trim().min(1).max(120).optional(),
  action_until: instant.optional(),
  confirm_until: instant.optional(),
}).strict().refine(a => Date.parse(a.prepare_at) <= Date.parse(a.scheduled_at) && Date.parse(a.prepare_at) <= Date.parse(a.action_at) &&
  (!a.action_until || Date.parse(a.action_at) < Date.parse(a.action_until)) &&
  (!a.confirm_until || Date.parse(a.action_at) < Date.parse(a.confirm_until) && (!a.action_until || Date.parse(a.action_until) <= Date.parse(a.confirm_until))),
  'Invalid activity, preparation or confirmation window')
export type Arrangement = z.output<typeof ARRANGEMENT>

export const OCCURRENCE_DDL = `
CREATE TABLE IF NOT EXISTS task_occurrence (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES user_task(id),
  slot TEXT NOT NULL,
  timezone TEXT NOT NULL,
  arrangement TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  result TEXT NOT NULL CHECK(result IN ('pending','completed','ignored','unconfirmed')),
  evidence_event_id TEXT,
  UNIQUE(task_id, slot)
);`

export const WEEKLY_DDL = `
CREATE TABLE IF NOT EXISTS task_weekly_arrangement (
  task_id TEXT PRIMARY KEY REFERENCES user_task(id),
  evidence_event_id TEXT NOT NULL, timezone TEXT NOT NULL, template TEXT NOT NULL,
  last_week INTEGER NOT NULL, next_boundary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS weekly_boundary ON task_weekly_arrangement(next_boundary);
CREATE INDEX IF NOT EXISTS occurrence_pending ON task_occurrence(task_id,result,slot);`

export interface ManualOccurrence {
  id: string
  taskId: string
  revision: number
  timezone: string
  arrangement: Arrangement
  rolloverAt?: string
  steps?: {target:number;value?:number;endAt:string}
  sleep?: {before:string;observedAt?:string;endAt:string}
  health?: {endAt:string;observation?:string}
  actionEventId?:string
  completionSource?:'health'
  walking?:{target:number;outdoor:boolean;minutes?:number}
  weekly?: true
  reminderRepeat?: 'daily'|'weekly'
  result: 'pending'|'completed'|'ignored'|'skipped'|'unconfirmed'|'missed'
}
export const recurringOccurrence = (item:ManualOccurrence) => Boolean(item.weekly||item.reminderRepeat)
export const weeklyActivity = (item:ManualOccurrence|undefined) => item?.weekly === true && !item.reminderRepeat
function shiftedWindow(template:Arrangement,zone:string,weeks:number):Arrangement {
  const window={...template}
  for (const key of ['prepare_at','scheduled_at','action_at','action_until','confirm_until','remind_at'] as const) {
    if (template[key]) window[key]=shiftCivilWeeks(template[key],zone,weeks)
  }
  // A forward DST gap can map e.g. 02:50–03:10 to 03:50–03:10.
  // Keep the original interval when independent wall clocks would invert a window.
  const after=(end:keyof Omit<Arrangement,'title'|'detail'|'route'|'walking_evidence'>,start:keyof Omit<Arrangement,'title'|'detail'|'route'|'walking_evidence'>)=>{
    if (window[end] && window[start] && template[end] && template[start] &&
        Date.parse(window[end])<=Date.parse(window[start]) && Date.parse(template[end])>Date.parse(template[start])) {
      window[end]=new Date(Date.parse(window[start])+Date.parse(template[end])-Date.parse(template[start])).toISOString()
    }
  }
  after('scheduled_at','prepare_at');after('action_at','prepare_at')
  after('action_until','action_at');after('confirm_until','action_at')
  if (window.confirm_until && window.action_until && window.confirm_until<window.action_until)
    window.confirm_until=window.action_until
  return window
}
// A moved occurrence stays open alongside any successor already preparing on its new activity date.
const rollover = `SELECT MIN(json_extract(later.arrangement,'$.prepare_at')) FROM task_occurrence later
  WHERE later.task_id=o.task_id AND later.slot>o.slot AND later.slot NOT LIKE 'retired:%'
  AND (o.revision=1 OR json_extract(later.arrangement,'$.prepare_at')>json_extract(o.arrangement,'$.scheduled_at'))`

const explicitDeadline = `COALESCE(json_extract(o.arrangement,'$.confirm_until'),json_extract(o.arrangement,'$.action_until'))`
const occurrenceDeadline = `COALESCE(${explicitDeadline},CASE WHEN o.slot!='once' THEN (${rollover}) END)`

function read(row: Record<string,SQLOutputValue>): ManualOccurrence {
  const slot=String(row.slot)
  const reminderRepeat=slot.startsWith('reminder:daily:')?'daily':slot.startsWith('reminder:weekly:')?'weekly':undefined
  const arrangement=JSON.parse(String(row.arrangement)) as Arrangement & {walking_evidence?:{outdoor?:boolean;minutes?:number}}
  const rule=reminderRepeat && arrangement.walking_evidence
  // Older clients use weekly as their recurring lifecycle marker for multi-occurrence cards.
  const rolloverAt=reminderRepeat?arrangement.confirm_until:row.rollover_at
  return {id:String(row.id),taskId:String(row.task_id),revision:Number(row.revision),timezone:String(row.timezone),
    ...(rule&&rule.minimum_minutes?{walking:{target:rule.minimum_minutes,outdoor:rule.outdoor===true,
      ...(row.health_completed&&rule.minutes!==undefined?{minutes:rule.minutes}:{})}}:{}),
    arrangement,...(row.health_completed ? {completionSource:'health' as const} : {}),...(row.evidence_event_id?{actionEventId:String(row.evidence_event_id)}:{}),
    ...(slot==='once'?{}:{weekly:true as const}),...(reminderRepeat?{reminderRepeat}:{}),
    ...(rolloverAt?{rolloverAt:String(rolloverAt)}:{}),
    result:slot!=='once' && row.result==='ignored'?'skipped':row.result as ManualOccurrence['result']}
}

// The evidence ID shares the inbox identity namespace with manual feedback. Only a workout
// summary under the task owner proves that a completed walk came from the device.
const healthCompletion = `o.result='completed' AND json_type(o.arrangement,'$.walking_evidence')='object'
  AND EXISTS (SELECT 1 FROM health_summary h JOIN user_task owner ON owner.id=o.task_id
    WHERE h.user_id=owner.user_id AND h.type='workout' AND h.event_id=o.evidence_event_id)`

const reminderPlans = `SELECT t.id AS task_id,t.user_id,t.content,d.timezone,d.wall_time,d.weekday,d.task_action,
    json_extract(r.definition,'$.actor') AS actor, d.evidence_quote, json_array_length(r.definition,'$.conditions') AS prerequisites,
    (SELECT m.text FROM event_inbox e JOIN message m ON m.user_id=e.user_id AND m.event_id=e.event_id
      JOIN message_goal_link l ON l.message_id=m.id AND l.goal_id=t.goal_id AND l.user_id=t.user_id
      WHERE e.event_id=d.evidence_event_id AND e.user_id=t.user_id AND e.status='accepted' AND e.event_type='along.user_message'
      AND m.role='user' AND m.direction='inbound' AND m.audience='conversation' AND length(trim(d.evidence_quote))>0 AND instr(m.text,d.evidence_quote)>0 LIMIT 1) AS mandate
  FROM user_task t JOIN goal g ON g.id=t.goal_id JOIN task_daily d ON d.task_id=t.id
  JOIN task_reminder_plan p ON p.task_id=t.id JOIN task_trigger r ON r.task_id=t.id
  WHERE t.status='open' AND g.status='active' AND julianday(t.scheduled_at) IS NOT NULL AND julianday(d.wall_time) IS NOT NULL
    AND r.state<>'cancelled' AND json_extract(r.definition,'$.kind')='time'
    AND json_extract(r.definition,'$.capability')='reminder'
    AND json_extract(p.plan,'$.state')='scheduled'
    AND (d.weekday IS NULL AND json_extract(p.plan,'$.repeat')='daily'
      OR d.weekday=json_extract(p.plan,'$.weekday') AND json_extract(p.plan,'$.repeat')='weekly')
    AND NOT EXISTS (SELECT 1 FROM task_occurrence o WHERE o.task_id=t.id AND o.slot NOT LIKE 'reminder:%' AND o.slot NOT LIKE 'retired:%')
    AND NOT EXISTS (SELECT 1 FROM task_step_day x WHERE x.task_id=t.id)
    AND NOT EXISTS (SELECT 1 FROM task_sleep_night x WHERE x.task_id=t.id)
    AND NOT EXISTS (SELECT 1 FROM task_health_day x WHERE x.task_id=t.id)`

function reminderWindow(row:Record<string,SQLOutputValue>,due:string,walk?:ReturnType<typeof scheduledWalk>):Arrangement {
  const detail=String(row.content).trim()
  const [start,end]=civilDayBounds(due,String(row.timezone))
  return {title:Array.from(detail.split('\n')[0]!).slice(0,60).join('').trim(),detail,
    scheduled_at:due,prepare_at:start,action_at:start,confirm_until:end,remind_at:due,
    ...(walk?{action_until:end,walking_evidence:walk}:{})}
}

/** Persists each manual activity slot on the AlongStore transaction connection. */
export class TaskOccurrenceStore {
  readonly steps:HealthDayStore
  readonly sleep:HealthDayStore
  readonly health:HealthDayStore
  constructor(private readonly db:DatabaseSync) {
    this.steps=new HealthDayStore(db,'steps')
    this.sleep=new HealthDayStore(db,'sleep')
    this.health=new HealthDayStore(db,'health')
  }
  requiresData(taskId:string) { return this.steps.has(taskId)||this.sleep.has(taskId)||this.health.has(taskId) }
  byId(userId:string,taskId:string,id:string) {
    const row=this.db.prepare(`SELECT o.*, (${healthCompletion}) AS health_completed FROM task_occurrence o JOIN user_task t ON t.id=o.task_id
      WHERE t.user_id=? AND t.id=? AND o.id=? AND o.slot NOT LIKE 'retired:%'`).get(userId,taskId,id)
    return row ? read(row) : (this.steps.byId(userId,taskId,id)??this.sleep.byId(userId,taskId,id)??this.health.byId(userId,taskId,id))
  }
  projected(taskId:string) {
    const daily=this.steps.projected(taskId,new Date().toISOString())
    if (daily.length) return daily
    const nightly=this.sleep.projected(taskId,new Date().toISOString())
    if (nightly.length) return nightly
    const health=this.health.projected(taskId,new Date().toISOString())
    if (health.length) return health
    return this.db.prepare(`SELECT o.*, (${healthCompletion}) AS health_completed, CASE WHEN slot!='once' AND ${explicitDeadline} IS NULL THEN (${rollover}) END AS rollover_at
      FROM task_occurrence o WHERE task_id=? AND slot NOT LIKE 'retired:%' AND (slot='once' OR result='pending' OR
        (slot LIKE 'reminder:%' AND id=(SELECT h.id FROM task_occurrence h WHERE h.task_id=o.task_id
          AND h.slot LIKE 'reminder:%' AND h.result<>'pending' ORDER BY json_extract(h.arrangement,'$.scheduled_at') DESC LIMIT 1)
          AND EXISTS (SELECT 1 FROM task_occurrence p WHERE p.task_id=o.task_id AND p.slot LIKE 'reminder:%' AND p.result='pending')) OR
        (slot NOT LIKE 'reminder:%' AND NOT EXISTS (SELECT 1 FROM task_occurrence p WHERE p.task_id=o.task_id AND p.result='pending' AND p.slot NOT LIKE 'retired:%')
          AND slot=(SELECT MAX(h.slot) FROM task_occurrence h WHERE h.task_id=o.task_id AND h.slot NOT LIKE 'retired:%')))
      ORDER BY (slot LIKE 'reminder:%' AND result<>'pending'),json_extract(arrangement,'$.prepare_at'),slot`).all(taskId).map(read)
  }
  private advanceReminders(userId:string,now:string,convert:(id:string)=>void) {
    const plans=this.db.prepare(`SELECT * FROM (${reminderPlans}) WHERE user_id=?`).all(userId).flatMap(row=>{
      const walk=row.mandate&&!row.prerequisites&&/散步|步行|快走/u.test(String(row.evidence_quote)) ? scheduledWalk(String(row.content),String(row.task_action??''),String(row.mandate)) : undefined
      if(row.actor!=='user'&&!walk)return []
      if(row.actor==='agent') convert(String(row.task_id))
      return [{row,walk}]
    })
    const changed=new Map<string,{task_id:string;id?:string;legacy_event_id?:string}>()
    // Retain the row and invalidate its old revision when a plan is stopped or moved.
    const retire=this.db.prepare(`UPDATE task_occurrence SET slot='retired:'||slot,revision=revision+1
      WHERE task_id=? AND slot LIKE 'reminder:%' AND result='pending'
      AND (? OR json_extract(arrangement,'$.confirm_until')>? AND id NOT IN (SELECT value FROM json_each(?)))
      RETURNING task_id`)
    const eligible=new Set(plans.map(({row})=>String(row.task_id)))
    const previous=this.db.prepare(`SELECT DISTINCT t.id FROM user_task t JOIN task_occurrence o ON o.task_id=t.id
      WHERE t.user_id=? AND o.slot LIKE 'reminder:%' AND o.result='pending'`).all(userId)
    for (const {id} of previous) {
      const taskId=String(id)
      if (!eligible.has(taskId)&&retire.all(taskId,1,now,'[]').length) changed.set(taskId,{task_id:taskId})
    }
    const insert=`INSERT INTO task_occurrence(id,task_id,slot,timezone,arrangement,revision,result,evidence_event_id) VALUES(?,?,?,?,?,1,?,?)`
    // The current occurrence is authoritative once created, including after a user undoes an imported completion.
    const importCompletion=this.db.prepare(`${insert} ON CONFLICT(id) DO NOTHING`)
    // Normalizing only the generated cutoff preserves an offline confirmation's revision.
    // A moved slot, changed time zone or an edited activity still invalidates old actions.
    const save=this.db.prepare(`${insert} ON CONFLICT(id) DO UPDATE SET slot=excluded.slot,timezone=excluded.timezone,
        arrangement=excluded.arrangement,revision=task_occurrence.revision+CASE
          WHEN task_occurrence.slot=excluded.slot AND task_occurrence.timezone=excluded.timezone
            AND json_remove(task_occurrence.arrangement,'$.confirm_until')=json_remove(excluded.arrangement,'$.confirm_until')
          THEN 0 ELSE 1 END
      WHERE task_occurrence.result='pending' AND (task_occurrence.slot<>excluded.slot OR task_occurrence.timezone<>excluded.timezone
        OR task_occurrence.arrangement<>excluded.arrangement)`)
    const completed=this.db.prepare(`SELECT x.due_at,x.completion_event_id FROM task_trigger_occurrence x
      JOIN event_inbox e ON e.user_id=x.user_id AND e.event_id=x.completion_event_id
      WHERE x.task_id=? AND e.task_id=x.task_id AND e.status='accepted' AND e.kind='task.completed'
        AND json_extract(e.payload,'$.occurrence_id') IS NULL
        AND NOT EXISTS (SELECT 1 FROM message_audience_audit a WHERE a.user_id=e.user_id AND a.source_event_id=e.event_id)
        AND NOT EXISTS (SELECT 1 FROM sync_outbox s WHERE s.user_id=x.user_id AND s.task_id=x.task_id AND s.kind='task_updated'
          AND json_extract(s.payload,'$.legacy_completion_event_id')=x.completion_event_id)
      ORDER BY x.completed_at`)
    for (const {row,walk} of plans) {
      const taskId=String(row.task_id),zone=String(row.timezone),wall=String(row.wall_time)
      const weekday=row.weekday==null?undefined:Number(row.weekday)
      // The due Worker advances scheduled_at even before the person checks off this occurrence.
      // wall_time is the saved recurrence anchor and changes only when the arrangement is revised.
      const [today]=civilDayBounds(now,zone),at=new Date(wall).toISOString()
      const following=(due:string,after=Date.parse(due))=>nextDailyTime(due,zone,after,wall,weekday)
      const upsert=(due:string,evidence?:string)=>{
        const date=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,dateStyle:'short'}).format(new Date(due))
        const slot=`reminder:${weekday===undefined?'daily':'weekly'}:${date}`
        const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,slot])).digest('hex').slice(0,40)
        const write=evidence?importCompletion:save
        const result=write.run(id,taskId,slot,zone,JSON.stringify(reminderWindow(row,due,!evidence&&due>=today?walk:undefined)),evidence?'completed':'pending',evidence??null)
        if (evidence) changed.set(evidence,{task_id:taskId,id,legacy_event_id:evidence})
        else if (result.changes) changed.set(id,{task_id:taskId,id})
        return id
      }
      // Reuse the actual date of each legacy completion, even when it was recorded before the reminder.
      for (const fact of completed.all(taskId)) {
        const due=new Date(String(fact.due_at)).toISOString()
        upsert(due,String(fact.completion_event_id))
      }
      const floor=civilMinutesAfter(today,zone,weekday===undefined?-1440:-7*1440)
      let due=at>=floor?at:following(at,Date.parse(floor)-1),next=following(due)
      while (civilDayBounds(next,zone)[0]<=now) { due=next;next=following(due) }
      const ids=[upsert(due),upsert(next)]
      if (retire.all(taskId,0,now,JSON.stringify(ids)).length) changed.set(taskId,{task_id:taskId})
    }
    return [...changed.values()]
  }
  latestReminderCompletion(userId:string,taskId:string,dependentCreatedAt:string) {
    return this.db.prepare(`SELECT o.id,o.evidence_event_id AS event_id,e.received_at AS completed_at FROM task_occurrence o
      JOIN event_inbox e ON e.user_id=? AND e.task_id=o.task_id AND e.event_id=o.evidence_event_id
      WHERE o.task_id=? AND o.slot LIKE 'reminder:%' AND o.result='completed' AND e.status='accepted' AND e.kind='task.completed'
        AND json_extract(o.arrangement,'$.confirm_until')>?
      ORDER BY e.received_at DESC LIMIT 1`).get(userId,taskId,dependentCreatedAt)
  }
  /** A dependency follows the activity that was completed, even if its supporting data is refreshed. */
  completedActivity(userId:string,taskId:string,dependentCreatedAt:string):string|undefined {
    const row=this.db.prepare(`WITH completions(id,activity_at) AS (
      SELECT o.id,json_extract(o.arrangement,'$.scheduled_at') FROM task_occurrence o
        JOIN event_inbox e ON e.user_id=:user AND e.event_id=o.evidence_event_id AND e.status='accepted'
        WHERE o.task_id=:task AND o.result='completed' AND o.slot NOT LIKE 'retired:%'
          AND (o.slot NOT LIKE 'reminder:%' OR (${healthCompletion})) AND (o.slot='once' OR
            ${occurrenceDeadline}>:created)
      UNION ALL SELECT id,start_at FROM task_step_day WHERE task_id=:task AND result='completed'
        AND (cadence='once' OR end_at>:created)
      UNION ALL SELECT id,start_at FROM task_sleep_night WHERE task_id=:task AND result='completed'
        AND (cadence='once' OR end_at>:created)
      UNION ALL SELECT id,start_at FROM task_health_day WHERE task_id=:task AND result='completed'
        AND (cadence='once' OR end_at>:created)
    ) SELECT id FROM completions WHERE EXISTS (SELECT 1 FROM user_task WHERE id=:task AND user_id=:user)
      ORDER BY activity_at DESC,id DESC LIMIT 1`).get({user:userId,task:taskId,created:dependentCreatedAt})
    return row ? String(row.id) : undefined
  }
  planWeekly(taskId:string,zone:string,template:Arrangement,evidence:string,now:string) {
    this.db.prepare(`INSERT INTO task_weekly_arrangement(task_id,evidence_event_id,timezone,template,last_week,next_boundary)
      VALUES(?,?,?,?,-1,?)`).run(taskId,evidence,zone,JSON.stringify(template),now)
    this.extendWeekly(taskId,zone,template,-1,now)
  }
  private extendWeekly(taskId:string,zone:string,template:Arrangement,last:number,now:string) {
    let boundary:string
    do {
      last++
      const window=shiftedWindow(template,zone,last)
      if (last>0) delete window.route
      const slot=new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(new Date(window.scheduled_at))
      const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,slot])).digest('hex').slice(0,40)
      this.db.prepare(`INSERT INTO task_occurrence(id,task_id,slot,timezone,arrangement,revision,result)
        VALUES(?,?,?,?,?,1,'pending')`).run(id,taskId,slot,zone,JSON.stringify(window))
      boundary=window.prepare_at
    } while (boundary<=now || last===0)
    this.db.prepare('UPDATE task_weekly_arrangement SET last_week=?,next_boundary=? WHERE task_id=?').run(last,boundary,taskId)
  }
  completedReminders(userId:string,eventId:string) {
    const rows=this.db.prepare(`SELECT t.goal_id,t.id AS task_id,o.id FROM task_occurrence o
      JOIN user_task t ON t.id=o.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND g.status='active' AND t.status IN ('open','done') AND o.evidence_event_id=?
      AND (o.slot='once' OR o.slot LIKE 'reminder:%') AND (${healthCompletion})
      ORDER BY o.id LIMIT 64`).all(userId,eventId)
    return rows.map(row=>({goalId:String(row.goal_id),taskId:String(row.task_id),occurrenceId:String(row.id)}))
  }
  dueReminders(now:string) {
    return this.db.prepare(`SELECT t.user_id,t.goal_id,t.id AS task_id,o.id,o.revision,json_extract(o.arrangement,'$.remind_at') AS due_at
      FROM task_occurrence o JOIN user_task t ON t.id=o.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' AND o.result='pending' AND o.slot!='once' AND o.slot NOT LIKE 'retired:%'
      AND julianday(json_extract(o.arrangement,'$.remind_at')) BETWEEN julianday(?,'-10 minutes') AND julianday(?)
      AND (o.slot NOT LIKE 'reminder:%' OR (
        NOT EXISTS (SELECT 1 FROM due_notice n WHERE n.task_id=t.id AND n.due_at=julianday(json_extract(o.arrangement,'$.remind_at')))
        AND NOT EXISTS (SELECT 1 FROM task_trigger r WHERE r.task_id=t.id AND r.state='waiting'
          AND json_array_length(json_extract(r.definition,'$.conditions'))>0)))
      AND NOT EXISTS (SELECT 1 FROM sync_outbox s WHERE s.task_id=t.id AND s.kind='task_updated'
        AND json_extract(s.payload,'$.notification.occurrence_id')=o.id AND json_extract(s.payload,'$.notification.scheduled_at')=json_extract(o.arrangement,'$.remind_at'))`).all(now,now)
  }
  dueUsers(now:string):string[] {
    return this.db.prepare(`SELECT DISTINCT t.user_id FROM task_weekly_arrangement w
      JOIN user_task t ON t.id=w.task_id JOIN goal g ON g.id=t.goal_id
      WHERE w.next_boundary<=? AND t.status='open' AND g.status='active'
      UNION SELECT t.user_id FROM task_occurrence o JOIN user_task t ON t.id=o.task_id JOIN goal g ON g.id=t.goal_id
      WHERE o.slot NOT LIKE 'retired:%' AND o.result='pending' AND t.status='open' AND g.status='active'
        AND ${occurrenceDeadline}<=?
      UNION SELECT user_id FROM (${reminderPlans})
      UNION SELECT t.user_id FROM task_step_day d JOIN user_task t ON t.id=d.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' AND d.cadence='daily' GROUP BY t.user_id,t.id HAVING MAX(d.start_at)<=?
      UNION SELECT t.user_id FROM task_sleep_night n JOIN user_task t ON t.id=n.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' GROUP BY t.user_id,t.id HAVING MAX(n.start_at)<=?
      UNION SELECT t.user_id FROM task_health_day h JOIN user_task t ON t.id=h.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' AND h.cadence='daily' GROUP BY t.user_id,t.id HAVING MAX(h.start_at)<=?`).all(now,now,now,now,now).map(row=>String(row.user_id))
  }
  advance(userId:string,now:string,convert:(id:string)=>void) {
    const due=this.db.prepare(`SELECT w.* FROM task_weekly_arrangement w JOIN user_task t ON t.id=w.task_id
      JOIN goal g ON g.id=t.goal_id WHERE t.user_id=? AND t.status='open' AND g.status='active' AND w.next_boundary<=?`).all(userId,now)
    for (const row of due) this.extendWeekly(String(row.task_id),String(row.timezone),JSON.parse(String(row.template)),Number(row.last_week),now)
    return [...due,...this.advanceReminders(userId,now,convert),...this.steps.advance(userId,now),...this.sleep.advance(userId,now),...this.health.advance(userId,now)]
  }
  reschedule(item:ManualOccurrence,arrangement:Arrangement,zone:string) {
    const normalized=shiftedWindow(arrangement,zone,0)
    const result=this.db.prepare(`UPDATE task_occurrence SET arrangement=?,timezone=?,revision=revision+1,result='pending'
      WHERE id=? AND revision=? AND result IN ('pending','unconfirmed')`).run(JSON.stringify(normalized),zone,item.id,item.revision)
    if (!result.changes) throw Error('occurrence_changed')
  }
  planOnce(userId:string,taskId:string,arrangement:Arrangement,zone:string) {
    const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,'once'])).digest('hex').slice(0,40)
    const clock=shiftedWindow(walkingCard(arrangement),zone,0)
    const written=this.db.prepare(`INSERT INTO task_occurrence(id,task_id,slot,timezone,arrangement,revision,result)
      SELECT ?,id,'once',?,?,1,'pending' FROM user_task WHERE id=? AND user_id=? AND status='open'
      ON CONFLICT(task_id,slot) DO UPDATE SET timezone=excluded.timezone,arrangement=excluded.arrangement,
        result='pending',revision=task_occurrence.revision+1 WHERE task_occurrence.result IN ('pending','unconfirmed')`)
      .run(id,zone,JSON.stringify(clock),taskId,userId)
    if (!written.changes) throw Error('occurrence_not_editable')
  }
  expire(userId:string,now:string) {
    return this.db.prepare(`UPDATE task_occurrence AS o SET result='unconfirmed',revision=revision+1
      WHERE task_id IN (SELECT t.id FROM user_task t JOIN goal g ON g.id=t.goal_id
        WHERE t.user_id=? AND t.status='open' AND g.status='active')
      AND result='pending' AND slot NOT LIKE 'retired:%' AND ${occurrenceDeadline}<=?
      RETURNING task_id,id`).all(userId,now)
  }
  chooseRoute(item:ManualOccurrence,route:string|undefined) {
    if (!this.db.prepare("UPDATE task_occurrence SET arrangement=?,revision=revision+1 WHERE id=? AND revision=? AND result='pending'")
      .run(JSON.stringify(walkingCard({...item.arrangement,route})),item.id,item.revision).changes) throw Error('suggestion_target_changed')
  }
  undo(item:ManualOccurrence,original:string) {
    const applied=this.db.prepare(`UPDATE task_occurrence SET result='pending',evidence_event_id=NULL,revision=revision+1
      WHERE id=? AND revision=? AND evidence_event_id=? AND result IN ('ignored','completed')`).run(item.id,item.revision,original)
    if (!applied.changes) throw Error('occurrence_changed')
  }
  settle(item:ManualOccurrence,result:'completed'|'ignored',eventId:string,minutes?:number) {
    const applied=this.db.prepare(`UPDATE task_occurrence SET result=?,evidence_event_id=?,revision=revision+1
      WHERE id=? AND task_id=? AND revision=? AND result IN ('pending','unconfirmed')`)
      .run(result,eventId,item.id,item.taskId,item.revision)
    if (!applied.changes) throw Error('occurrence_changed')
    if (item.walking && minutes!==undefined) this.db.prepare(`UPDATE task_occurrence SET
      arrangement=json_set(arrangement,'$.walking_evidence.minutes',?) WHERE id=?`).run(minutes,item.id)
  }
}
