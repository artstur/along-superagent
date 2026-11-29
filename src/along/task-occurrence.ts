import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { HealthDayStore } from './task-health-day.ts'
import { shiftCivilWeeks } from './task-schedule.ts'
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
  weekly?: true
  result: 'pending'|'completed'|'ignored'|'skipped'|'unconfirmed'|'missed'
}
function shiftedWindow(template:Arrangement,zone:string,weeks:number):Arrangement {
  const window={...template}
  for (const key of ['prepare_at','scheduled_at','action_at','action_until','confirm_until','remind_at'] as const) {
    if (template[key]) window[key]=shiftCivilWeeks(template[key],zone,weeks)
  }
  // A forward DST gap can map e.g. 02:50–03:10 to 03:50–03:10.
  // Keep the original interval when independent wall clocks would invert a window.
  const after=(end:keyof Omit<Arrangement,'title'|'detail'|'route'>,start:keyof Omit<Arrangement,'title'|'detail'|'route'>)=>{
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
  WHERE later.task_id=o.task_id AND later.slot>o.slot
  AND (o.revision=1 OR json_extract(later.arrangement,'$.prepare_at')>json_extract(o.arrangement,'$.scheduled_at'))`

function read(row: Record<string,SQLOutputValue>): ManualOccurrence {
  return {id:String(row.id),taskId:String(row.task_id),revision:Number(row.revision),timezone:String(row.timezone),
    arrangement:JSON.parse(String(row.arrangement)),...(row.evidence_event_id?{actionEventId:String(row.evidence_event_id)}:{}),...(row.slot==='once'?{}:{weekly:true as const}),
    ...(row.rollover_at?{rolloverAt:String(row.rollover_at)}:{}),
    result:row.slot!=='once' && row.result==='ignored'?'skipped':row.result as ManualOccurrence['result']}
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
    const row=this.db.prepare(`SELECT o.* FROM task_occurrence o JOIN user_task t ON t.id=o.task_id
      WHERE t.user_id=? AND t.id=? AND o.id=?`).get(userId,taskId,id)
    return row ? read(row) : (this.steps.byId(userId,taskId,id)??this.sleep.byId(userId,taskId,id)??this.health.byId(userId,taskId,id))
  }
  projected(taskId:string) {
    const daily=this.steps.projected(taskId,new Date().toISOString())
    if (daily.length) return daily
    const nightly=this.sleep.projected(taskId,new Date().toISOString())
    if (nightly.length) return nightly
    const health=this.health.projected(taskId,new Date().toISOString())
    if (health.length) return health
    return this.db.prepare(`SELECT o.*, CASE WHEN slot!='once' AND json_extract(arrangement,'$.confirm_until') IS NULL THEN (${rollover}) END AS rollover_at
      FROM task_occurrence o WHERE task_id=? AND (slot='once' OR result='pending' OR
        (NOT EXISTS (SELECT 1 FROM task_occurrence p WHERE p.task_id=o.task_id AND p.result='pending')
          AND slot=(SELECT MAX(h.slot) FROM task_occurrence h WHERE h.task_id=o.task_id)))
      ORDER BY json_extract(arrangement,'$.prepare_at'),slot`).all(taskId).map(read)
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
  dueReminders(now:string) {
    return this.db.prepare(`SELECT t.user_id,t.goal_id,t.id AS task_id,o.id,o.revision,json_extract(o.arrangement,'$.remind_at') AS due_at
      FROM task_occurrence o JOIN user_task t ON t.id=o.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' AND o.result='pending' AND o.slot!='once'
      AND julianday(json_extract(o.arrangement,'$.remind_at')) BETWEEN julianday(?,'-10 minutes') AND julianday(?)
      AND NOT EXISTS (SELECT 1 FROM sync_outbox s WHERE s.task_id=t.id AND s.kind='task_updated'
        AND json_extract(s.payload,'$.notification.occurrence_id')=o.id AND json_extract(s.payload,'$.notification.scheduled_at')=json_extract(o.arrangement,'$.remind_at'))`).all(now,now)
  }
  dueUsers(now:string):string[] {
    return this.db.prepare(`SELECT DISTINCT t.user_id FROM task_weekly_arrangement w
      JOIN user_task t ON t.id=w.task_id JOIN goal g ON g.id=t.goal_id
      WHERE w.next_boundary<=? AND t.status='open' AND g.status='active'
      UNION SELECT t.user_id FROM task_step_day d JOIN user_task t ON t.id=d.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' AND d.cadence='daily' GROUP BY t.user_id,t.id HAVING MAX(d.start_at)<=?
      UNION SELECT t.user_id FROM task_sleep_night n JOIN user_task t ON t.id=n.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' GROUP BY t.user_id,t.id HAVING MAX(n.start_at)<=?
      UNION SELECT t.user_id FROM task_health_day h JOIN user_task t ON t.id=h.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.status='open' AND g.status='active' AND h.cadence='daily' GROUP BY t.user_id,t.id HAVING MAX(h.start_at)<=?`).all(now,now,now,now).map(row=>String(row.user_id))
  }
  advance(userId:string,now:string) {
    const due=this.db.prepare(`SELECT w.* FROM task_weekly_arrangement w JOIN user_task t ON t.id=w.task_id
      JOIN goal g ON g.id=t.goal_id WHERE t.user_id=? AND t.status='open' AND g.status='active' AND w.next_boundary<=?`).all(userId,now)
    for (const row of due) this.extendWeekly(String(row.task_id),String(row.timezone),JSON.parse(String(row.template)),Number(row.last_week),now)
    return [...due,...this.steps.advance(userId,now),...this.sleep.advance(userId,now),...this.health.advance(userId,now)]
  }
  reschedule(item:ManualOccurrence,arrangement:Arrangement,zone:string) {
    const normalized=shiftedWindow(arrangement,zone,0)
    const result=this.db.prepare(`UPDATE task_occurrence SET arrangement=?,timezone=?,revision=revision+1,result='pending'
      WHERE id=? AND revision=? AND result IN ('pending','unconfirmed')`).run(JSON.stringify(normalized),zone,item.id,item.revision)
    if (!result.changes) throw Error('occurrence_changed')
  }
  planOnce(userId:string,taskId:string,arrangement:Arrangement,zone:string) {
    const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,'once'])).digest('hex').slice(0,40)
    const clock=shiftedWindow(arrangement,zone,0)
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
      AND result='pending' AND (json_extract(arrangement,'$.confirm_until')<=? OR
        (slot!='once' AND json_extract(arrangement,'$.confirm_until') IS NULL AND (${rollover})<=?))
      RETURNING task_id,id`).all(userId,now,now)
  }
  chooseRoute(item:ManualOccurrence,route:string|undefined) {
    if (!this.db.prepare("UPDATE task_occurrence SET arrangement=?,revision=revision+1 WHERE id=? AND revision=? AND result='pending'")
      .run(JSON.stringify({...item.arrangement,route}),item.id,item.revision).changes) throw Error('suggestion_target_changed')
  }
  undo(item:ManualOccurrence,original:string) {
    const applied=this.db.prepare(`UPDATE task_occurrence SET result='pending',evidence_event_id=NULL,revision=revision+1
      WHERE id=? AND revision=? AND evidence_event_id=? AND result IN ('ignored','completed')`).run(item.id,item.revision,original)
    if (!applied.changes) throw Error('occurrence_changed')
  }
  settle(item:ManualOccurrence,result:'completed'|'ignored',eventId:string) {
    const applied=this.db.prepare(`UPDATE task_occurrence SET result=?,evidence_event_id=?,revision=revision+1
      WHERE id=? AND task_id=? AND revision=? AND result IN ('pending','unconfirmed')`)
      .run(result,eventId,item.id,item.taskId,item.revision)
    if (!applied.changes) throw Error('occurrence_changed')
  }
}
