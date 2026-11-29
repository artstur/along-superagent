import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { civilDayBounds } from './task-schedule.ts'
import type { ManualOccurrence } from './task-occurrence.ts'

export const STEP_DAY_DDL = `
CREATE TABLE IF NOT EXISTS task_step_day (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES user_task(id),
  timezone TEXT NOT NULL, start_at TEXT NOT NULL, end_at TEXT NOT NULL,
  target INTEGER NOT NULL CHECK(target>0), cadence TEXT NOT NULL DEFAULT 'daily' CHECK(cadence IN ('daily','once')), mandate_event_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, value INTEGER, evidence_event_id TEXT,
  result TEXT NOT NULL DEFAULT 'pending' CHECK(result IN ('pending','completed','missed')),
  UNIQUE(task_id,start_at)
);
CREATE INDEX IF NOT EXISTS task_step_windows ON task_step_day(start_at,end_at);
CREATE INDEX IF NOT EXISTS step_summary_window ON health_summary(user_id,type,timezone,window_start,window_end);
`
type Row = Record<string,SQLOutputValue>
function project(row:Row):ManualOccurrence {
  const start=String(row.start_at),target=Number(row.target)
  return {id:String(row.id),taskId:String(row.task_id),revision:Number(row.revision),timezone:String(row.timezone),
    arrangement:{title:String(row.content).slice(0,60),detail:`根据 Apple 健康的当日累计步数判定，目标 ${target.toLocaleString('zh-CN')} 步。`,prepare_at:start,scheduled_at:start,action_at:start},
    ...(row.evidence_event_id?{actionEventId:String(row.evidence_event_id)}:{}),result:row.result as ManualOccurrence['result'],steps:{target,endAt:String(row.end_at),...(row.value===null?{}:{value:Number(row.value)})}}
}
export function stepMandate(text:string,quote:string,target:number,cadence:'daily'|'once',content:string) {
  if (!text.includes(quote) || /徒步|登山|瑜伽|游泳|hiking|climbing/i.test(content) || /不超过|最多|上限|至多|less than|at most|不要|不用|不再|别|取消|如果|假设|例如|don't|do not|cancel|what if/i.test(text)) return false
  const frequency=cadence==='daily'?/每天|每日|daily|every day/i:/今天|今日|today/i
  return quote.split(/[。；;!?！？\n]/).some(clause=>frequency.test(clause) &&
    [...clause.replace(/(?<=\d)[,，](?=\d{3})/g,'').matchAll(/(\d+)\s*(?:步|steps\b)/gi)].some(match=>Number(match[1])===target))
}
/** Persist per-day walking targets, collection evidence and the result for each local day. */
export class StepDayStore {
  constructor(private readonly db:DatabaseSync) {}
  has(taskId:string) { return Boolean(this.db.prepare('SELECT 1 FROM task_step_day WHERE task_id=? LIMIT 1').get(taskId)) }
  start(userId:string,taskId:string,zone:string,target:number,mandate:string,now:string,cadence:'daily'|'once'='daily') {
    const [start,end]=civilDayBounds(now,zone)
    this.insert(userId,taskId,zone,target,mandate,start,end,cadence)
    this.advance(userId,now)
  }
  private insert(userId:string,taskId:string,zone:string,target:number,mandate:string,start:string,end:string,cadence:'daily'|'once'='daily') {
    const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,start])).digest('hex').slice(0,40)
    this.db.prepare('INSERT INTO task_step_day(id,task_id,timezone,start_at,end_at,target,mandate_event_id,cadence) VALUES(?,?,?,?,?,?,?,?)')
      .run(id,taskId,zone,start,end,target,mandate,cadence)
    this.reconcile(userId,start,end,zone)
    return id
  }
  /** Each active series carries its next day. Resume from that durable boundary after downtime. */
  advance(userId:string,now:string) {
    const rows=this.db.prepare(`SELECT d.* FROM task_step_day d JOIN user_task t ON t.id=d.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND t.status='open' AND g.status='active' AND d.cadence='daily' AND d.start_at<=?
      AND NOT EXISTS (SELECT 1 FROM task_step_day n WHERE n.task_id=d.task_id AND n.start_at>d.start_at)`).all(userId,now)
    const archived:Row[]=[]
    for (const row of rows) {
      let start=String(row.end_at)
      for (;;) {
        const [,end]=civilDayBounds(start,String(row.timezone))
        this.insert(userId,String(row.task_id),String(row.timezone),Number(row.target),String(row.mandate_event_id),start,end)
        if (start>now) break
        start=end
      }
      archived.push(...this.db.prepare('SELECT task_id,id FROM task_step_day WHERE task_id=? AND end_at>=? AND end_at<=?').all(String(row.task_id),String(row.start_at),now))
    }
    return [...rows,...archived]
  }
  byId(userId:string,taskId:string,id:string) {
    const row=this.db.prepare('SELECT d.*,t.content FROM task_step_day d JOIN user_task t ON t.id=d.task_id WHERE t.user_id=? AND t.id=? AND d.id=?').get(userId,taskId,id)
    return row&&project(row)
  }
  projected(taskId:string,now:string) {
    return this.db.prepare("SELECT d.*,t.content FROM task_step_day d JOIN user_task t ON t.id=d.task_id WHERE d.task_id=? AND (end_at>? OR cadence='once') ORDER BY start_at LIMIT 2")
      .all(taskId,now).map(project)
  }
  reconcile(userId:string,start:string,end:string,zone:string) {
    const days=this.db.prepare(`SELECT d.* FROM task_step_day d JOIN user_task t ON t.id=d.task_id WHERE t.user_id=? AND d.start_at=? AND d.end_at=? AND d.timezone=?`).all(userId,start,end,zone)
    if (!days.length) return []
    const sample=this.db.prepare(`SELECT event_id,value,availability,metric_version FROM health_summary WHERE user_id=? AND type='steps'
      AND adapter='known' AND summarizer_version='along-health-v1' AND unit='count' AND statistic='sum' AND timezone=?
      AND availability='ok' AND julianday(window_start)=julianday(?) AND julianday(window_end)=julianday(?)
      AND julianday(metric_version)>=julianday(window_start) AND julianday(metric_version)<=julianday(received_at)
      ORDER BY julianday(metric_version) DESC, received_at DESC, rowid DESC LIMIT 1`).get(userId,zone,start,end)
    if (!sample) return []
    const value=sample.availability==='ok'?JSON.parse(String(sample.value)):null
    const count=Number.isSafeInteger(value)&&value>=0?Number(value):null
    const changes:Row[]=[]
    for (const day of days) {
      const result=count===null?'pending':count>=Number(day.target)?'completed':Date.parse(String(sample.metric_version))>=Date.parse(end)?'missed':'pending'
      if(day.evidence_event_id===sample.event_id || day.value===count && day.result===result) continue
      this.db.prepare('UPDATE task_step_day SET value=?,result=?,evidence_event_id=?,revision=revision+1 WHERE id=?')
        .run(count,result,String(sample.event_id),day.id!)
      changes.push(day)
    }
    return changes
  }
}
