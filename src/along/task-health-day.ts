import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { civilDayBounds, civilMinutesAfter } from './task-schedule.ts'
import type { ManualOccurrence } from './task-occurrence.ts'

const dayTable = (table: string) => `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES user_task(id),
  timezone TEXT NOT NULL, start_at TEXT NOT NULL, end_at TEXT NOT NULL,
  target INTEGER NOT NULL CHECK(target>0), cadence TEXT NOT NULL DEFAULT 'daily' CHECK(cadence IN ('daily','once')), mandate_event_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, value INTEGER, evidence_event_id TEXT,
  result TEXT NOT NULL DEFAULT 'pending' CHECK(result IN ('pending','completed','missed')),
  UNIQUE(task_id,start_at)
);

`
export const STEP_DAY_DDL = dayTable('task_step_day') + `CREATE INDEX IF NOT EXISTS task_step_windows ON task_step_day(start_at,end_at);
CREATE INDEX IF NOT EXISTS step_summary_window ON health_summary(user_id,type,timezone,window_start,window_end);`
export const SLEEP_NIGHT_DDL = dayTable('task_sleep_night') + `CREATE INDEX IF NOT EXISTS task_sleep_windows ON task_sleep_night(start_at,end_at);`
type Row = Record<string,SQLOutputValue>
function projectSteps(row:Row):ManualOccurrence {
  const start=String(row.start_at),target=Number(row.target)
  return {id:String(row.id),taskId:String(row.task_id),revision:Number(row.revision),timezone:String(row.timezone),
    arrangement:{title:`走满 ${target.toLocaleString('zh-CN')} 步`,detail:`根据 Apple 健康的当日累计步数判定，目标 ${target.toLocaleString('zh-CN')} 步。`,prepare_at:start,scheduled_at:start,action_at:start},
    ...(row.evidence_event_id?{actionEventId:String(row.evidence_event_id)}:{}),result:row.result as ManualOccurrence['result'],steps:{target,endAt:String(row.end_at),...(row.value===null?{}:{value:Number(row.value)})}}
}
const sleepBoundary = 18
// Require a sustained overnight observation before using the first asleep time as a bedtime fact.
const minimumOvernightMinutes = 180
const clockTime = (minute: number) => [Math.floor(minute / 60), minute % 60].map(n=>String(n).padStart(2,'0')).join(':')
export const sleepTarget = (before: string) => {
  const [h,m]=before.split(':').map(Number)
  // Persist minutes since local midnight plus one so midnight fits the positive target column.
  return h!*60+m!+1
}
export function sleepMandate(text:string,quote:string,before:string) {
  if (!text.includes(quote) || /不要|不用|不再|不想|取消|停止|避免|如果|假设|例如|能否|是否|要不要|别|[?？]/.test(text)) return false
  const [h,m]=before.split(':').map(Number)
  const time=String.raw`(?:0?${h}:${String(m).padStart(2,'0')}${m===0?`|0?${h}点`:''})`
  return new RegExp(String.raw`(?:每天(?:晚上)?|每日(?:晚上)?|每晚)\s*${time}\s*(?:之)?前\s*(?:睡觉|入睡|睡着)`).test(quote)
}
const sleepDeadline = (start:string,zone:string,minute:number) =>
  civilMinutesAfter(start,zone,(minute-sleepBoundary*60+1440)%1440)
function projectSleep(row:Row):ManualOccurrence {
  const start=String(row.start_at), endAt=String(row.end_at), minute=Number(row.target)-1
  const before=clockTime(minute)
  const deadline=sleepDeadline(start,String(row.timezone),minute)
  return {id:String(row.id),taskId:String(row.task_id),revision:Number(row.revision),timezone:String(row.timezone),
    arrangement:{title:`${before} 前入睡`,detail:'根据 Apple 健康中可核实的当夜睡眠时刻判定。',prepare_at:start,scheduled_at:deadline,action_at:start},
    ...(row.evidence_event_id?{actionEventId:String(row.evidence_event_id)}:{}),
    result:row.result==='missed'?'unconfirmed':row.result as ManualOccurrence['result'],
    sleep:{before,endAt,...(row.value===null?{}:{observedAt:new Date(Number(row.value)).toISOString()})}}
}
function sleepObservation(sample:Row, start:string, end:string, zone:string) {
  if (!sample.context) return null
  const context=JSON.parse(String(sample.context))
  const onset=Date.parse(context.latestSleepStartAt),wake=Date.parse(context.latestWakeAt)
  const midnight=Date.parse(civilMinutesAfter(start,zone,360))
  const morning=Date.parse(civilMinutesAfter(start,zone,720))
  const duration=(wake-onset)/60_000
  return context.latestAsleepSegmentCount===1 && context.latestNightMinutes===JSON.parse(String(sample.value)) &&
    onset>=Date.parse(start) && onset<morning && wake>midnight && duration>=minimumOvernightMinutes &&
    Math.abs(duration-context.latestNightMinutes)<=1 &&
    wake<=Math.min(Date.parse(end),Date.parse(String(sample.metric_version))) ? onset : null
}
export function stepMandate(text:string,quote:string,target:number,cadence:'daily'|'once',content:string) {
  if (!text.includes(quote) || /徒步|登山|瑜伽|游泳|hiking|climbing/i.test(content) || /不超过|最多|上限|至多|less than|at most|不要|不用|不再|别|取消|如果|假设|例如|don't|do not|cancel|what if/i.test(text)) return false
  const frequency=cadence==='daily'?/每天|每日|daily|every day/i:/今天|今日|today/i
  return quote.split(/[。；;!?！？\n]/).some(clause=>frequency.test(clause) &&
    [...clause.replace(/(?<=\d)[,，](?=\d{3})/g,'').matchAll(/(\d+)\s*(?:步|steps\b)/gi)].some(match=>Number(match[1])===target))
}
/** Persist daily health targets and the source event supporting each window’s result. */
export class HealthDayStore {
  readonly table: 'task_step_day' | 'task_sleep_night'
  constructor(private readonly db:DatabaseSync, private readonly metric: 'steps' | 'sleep') {
    this.table=metric==='steps'?'task_step_day':'task_sleep_night'
  }
  private bounds(at:string,zone:string) { return civilDayBounds(at,zone,this.metric==='sleep'?sleepBoundary:0) }
  private project(row:Row) { return this.metric==='sleep'?projectSleep(row):projectSteps(row) }
  has(taskId:string) { return Boolean(this.db.prepare(`SELECT 1 FROM ${this.table} WHERE task_id=? LIMIT 1`).get(taskId)) }
  start(userId:string,taskId:string,zone:string,target:number,mandate:string,now:string,cadence:'daily'|'once'='daily') {
    let [start,end]=this.bounds(now,zone)
    if (this.metric==='sleep' && now>=sleepDeadline(start,zone,target-1)) [start,end]=this.bounds(end,zone)
    this.insert(userId,taskId,zone,target,mandate,start,end,cadence)
    this.advance(userId,now)
  }
  private insert(userId:string,taskId:string,zone:string,target:number,mandate:string,start:string,end:string,cadence:'daily'|'once'='daily') {
    const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,start])).digest('hex').slice(0,40)
    this.db.prepare(`INSERT INTO ${this.table}(id,task_id,timezone,start_at,end_at,target,mandate_event_id,cadence) VALUES(?,?,?,?,?,?,?,?)`)
      .run(id,taskId,zone,start,end,target,mandate,cadence)
    this.reconcile(userId,start,end,zone)
    return id
  }
  /** Each active series carries its next day. Resume from that durable boundary after downtime. */
  advance(userId:string,now:string) {
    const rows=this.db.prepare(`SELECT d.* FROM ${this.table} d JOIN user_task t ON t.id=d.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND t.status='open' AND g.status='active' AND d.cadence='daily' AND d.start_at<=?
      AND NOT EXISTS (SELECT 1 FROM ${this.table} n WHERE n.task_id=d.task_id AND n.start_at>d.start_at)`).all(userId,now)
    const archived:Row[]=[]
    for (const row of rows) {
      let start=String(row.end_at)
      for (;;) {
        const [,end]=this.bounds(start,String(row.timezone))
        this.insert(userId,String(row.task_id),String(row.timezone),Number(row.target),String(row.mandate_event_id),start,end)
        if (start>now) break
        start=end
      }
      archived.push(...this.db.prepare(`SELECT task_id,id FROM ${this.table} WHERE task_id=? AND end_at>=? AND end_at<=?`).all(String(row.task_id),String(row.start_at),now))
    }
    return [...rows,...archived]
  }
  byId(userId:string,taskId:string,id:string) {
    const row=this.db.prepare(`SELECT d.* FROM ${this.table} d JOIN user_task t ON t.id=d.task_id WHERE t.user_id=? AND t.id=? AND d.id=?`).get(userId,taskId,id)
    return row&&this.project(row)
  }
  projected(taskId:string,now:string) {
    return this.db.prepare(`SELECT * FROM ${this.table} WHERE task_id=? AND (end_at>? OR cadence='once') ORDER BY start_at LIMIT ${this.metric==='sleep'?1:2}`)
      .all(taskId,now).map(row=>this.project(row))
  }
  reconcile(userId:string,start:string,end:string,zone:string) {
    const days=this.db.prepare(`SELECT d.* FROM ${this.table} d JOIN user_task t ON t.id=d.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND d.start_at=? AND d.end_at=? AND d.timezone=?
        AND (?='steps' OR (t.status='open' AND g.status='active'))`).all(userId,start,end,zone,this.metric)
    if (!days.length) return []
    const sample=this.db.prepare(`SELECT event_id,value,context,metric_version FROM health_summary WHERE user_id=? AND type=?
      AND adapter='known' AND summarizer_version='along-health-v1' AND unit=? AND statistic=? AND timezone=?
      AND availability='ok' AND julianday(window_start)=julianday(?) AND julianday(window_end)=julianday(?)
      AND julianday(metric_version)>=julianday(window_start) AND julianday(metric_version)<=julianday(received_at)
      AND (type='steps' OR (json_type(context,'$.latestNightMinutes') IN ('integer','real')
        AND json_type(context,'$.latestSleepStartAt')='text' AND json_type(context,'$.latestWakeAt')='text'
        AND json_type(context,'$.latestAsleepSegmentCount')='integer'))
      ORDER BY julianday(metric_version) DESC, received_at DESC, rowid DESC LIMIT 1`).get(userId,this.metric,this.metric==='sleep'?'min':'count',this.metric==='sleep'?'night_sum':'sum',zone,start,end)
    if (!sample) return []
    const value=JSON.parse(String(sample.value))
    const observation=this.metric==='sleep'?sleepObservation(sample,start,end,zone):Number.isSafeInteger(value)&&value>=0?Number(value):null
    const closed=Date.parse(String(sample.metric_version))>=Date.parse(end) &&
      (this.metric==='steps'||JSON.parse(String(sample.context)).latestWindowOpen===false)
    const changes:Row[]=[]
    for (const day of days) {
      const matched=this.metric==='sleep'?observation!==null&&observation<Date.parse(sleepDeadline(start,zone,Number(day.target)-1)):Number(observation)>=Number(day.target)
      const result=observation===null?'pending':matched?'completed':closed?'missed':'pending'
      if(day.evidence_event_id===sample.event_id || day.value===observation && day.result===result) continue
      this.db.prepare(`UPDATE ${this.table} SET value=?,result=?,evidence_event_id=?,revision=revision+1 WHERE id=?`)
        .run(observation,result,String(sample.event_id),day.id!)
      changes.push(day)
    }
    return changes
  }
}
