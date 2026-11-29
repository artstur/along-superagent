import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'

// The activity clock is independent of the scheduler's reminder/dispatch clock.
const instant = z.iso.datetime({ offset: true })
export const ARRANGEMENT = z.object({
  title: z.string().trim().min(1).max(60),
  detail: z.string().trim().min(1).max(1200),
  scheduled_at: instant,
  prepare_at: instant,
  action_at: instant,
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

export interface ManualOccurrence {
  id: string
  taskId: string
  revision: number
  timezone: string
  arrangement: Arrangement
  result: 'pending'|'completed'|'ignored'|'unconfirmed'
}
function read(row: Record<string,SQLOutputValue>): ManualOccurrence {
  return {id:String(row.id),taskId:String(row.task_id),revision:Number(row.revision),timezone:String(row.timezone),
    arrangement:JSON.parse(String(row.arrangement)),result:row.result as ManualOccurrence['result']}
}

/** Persists each manual activity slot on the AlongStore transaction connection. */
export class TaskOccurrenceStore {
  constructor(private readonly db:DatabaseSync) {}
  once(userId:string,taskId:string): ManualOccurrence|undefined {
    const row=this.db.prepare(`SELECT o.* FROM task_occurrence o JOIN user_task t ON t.id=o.task_id
      WHERE t.user_id=? AND o.task_id=? AND o.slot='once'`).get(userId,taskId)
    return row && read(row)
  }
  planOnce(userId:string,taskId:string,arrangement:Arrangement,zone:string) {
    const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,'once'])).digest('hex').slice(0,40)
    const clock=Object.fromEntries(Object.entries(arrangement).map(([key,value])=>
      [key,key==='title'||key==='detail'?value:new Date(value).toISOString()]))
    const written=this.db.prepare(`INSERT INTO task_occurrence(id,task_id,slot,timezone,arrangement,revision,result)
      SELECT ?,id,'once',?,?,1,'pending' FROM user_task WHERE id=? AND user_id=? AND status='open'
      ON CONFLICT(task_id,slot) DO UPDATE SET timezone=excluded.timezone,arrangement=excluded.arrangement,
        result='pending',revision=task_occurrence.revision+1 WHERE task_occurrence.result IN ('pending','unconfirmed')`)
      .run(id,zone,JSON.stringify(clock),taskId,userId)
    if (!written.changes) throw Error('occurrence_not_editable')
  }
  expire(userId:string,now:string) {
    return this.db.prepare(`UPDATE task_occurrence SET result='unconfirmed',revision=revision+1
      WHERE task_id IN (SELECT t.id FROM user_task t JOIN goal g ON g.id=t.goal_id
        WHERE t.user_id=? AND t.status='open' AND g.status='active')
      AND result='pending' AND json_extract(arrangement,'$.confirm_until')<=?
      RETURNING task_id`).all(userId,now)
  }
  settle(item:ManualOccurrence,result:'completed'|'ignored',eventId:string) {
    const applied=this.db.prepare(`UPDATE task_occurrence SET result=?,evidence_event_id=?,revision=revision+1
      WHERE id=? AND task_id=? AND revision=? AND result IN ('pending','unconfirmed')`)
      .run(result,eventId,item.id,item.taskId,item.revision)
    if (!applied.changes) throw Error('occurrence_changed')
  }
}
