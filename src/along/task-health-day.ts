import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { civilDayBounds, civilMinutesAfter } from './task-schedule.ts'
import type { ManualOccurrence } from './task-occurrence.ts'
import { healthRuleLabel, healthRuleResults, healthRuleValueLabel, observeHealthRule, type HealthRule } from './task-health-rule.ts'

const dayTable = (table: string, generic = false) => `
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES user_task(id),
  timezone TEXT NOT NULL, start_at TEXT NOT NULL, end_at TEXT NOT NULL,
  ${generic?"rule TEXT NOT NULL":"target INTEGER NOT NULL CHECK(target>0)"}, cadence TEXT NOT NULL DEFAULT 'daily' CHECK(cadence IN ('daily','once')), mandate_event_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, value ${generic?"REAL":"INTEGER"}, evidence_event_id TEXT,
  result TEXT NOT NULL DEFAULT 'pending' CHECK(result IN ('pending','completed','missed')),
  UNIQUE(task_id,start_at)
);

`
export const STEP_DAY_DDL = dayTable('task_step_day') + `CREATE INDEX IF NOT EXISTS task_step_windows ON task_step_day(start_at,end_at);
CREATE INDEX IF NOT EXISTS step_summary_window ON health_summary(user_id,type,timezone,window_start,window_end);`
export const SLEEP_NIGHT_DDL = dayTable('task_sleep_night') + `CREATE INDEX IF NOT EXISTS task_sleep_windows ON task_sleep_night(start_at,end_at);`
export const HEALTH_RULE_DAY_DDL = dayTable('task_health_day',true) + `
CREATE INDEX IF NOT EXISTS task_health_windows ON task_health_day(start_at,end_at);
CREATE INDEX IF NOT EXISTS health_summary_by_observation ON health_summary(user_id,type,statistic,window_start);`
type Row = Record<string,SQLOutputValue>
function projectHealth(row:Row):ManualOccurrence {
  const rule:HealthRule=JSON.parse(String(row.rule))
  const [title,detail]=healthRuleLabel(rule)
  const start=String(row.start_at)
  return {id:String(row.id),taskId:String(row.task_id),revision:Number(row.revision),timezone:String(row.timezone),
    arrangement:{title,detail,prepare_at:start,scheduled_at:start,action_at:start},
    ...(row.evidence_event_id?{actionEventId:String(row.evidence_event_id)}:{}),
    result:row.result==='missed'?'unconfirmed':row.result as ManualOccurrence['result'],
    health:{endAt:String(row.end_at),...(row.value===null?{}:{observation:healthRuleValueLabel(rule,Number(row.value))})}}
}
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
export function verifiedSleepOnset(context: {
  latestSleepStartAt?: string | null; latestWakeAt?: string | null
  latestAsleepSegmentCount?: number; latestNightMinutes?: number | null
}, value: unknown, version: string, start: string, end: string, zone: string) {
  const onset=Date.parse(context.latestSleepStartAt ?? ''),wake=Date.parse(context.latestWakeAt ?? '')
  const midnight=Date.parse(civilMinutesAfter(start,zone,360))
  const morning=Date.parse(civilMinutesAfter(start,zone,720))
  const duration=(wake-onset)/60_000
  return context.latestAsleepSegmentCount===1 && typeof context.latestNightMinutes==='number' && context.latestNightMinutes===value &&
    onset>=Date.parse(start) && onset<morning && wake>midnight && duration>=minimumOvernightMinutes &&
    Math.abs(duration-context.latestNightMinutes)<=1 &&
    wake<=Math.min(Date.parse(end),Date.parse(version)) ? onset : null
}
function sleepObservation(sample:Row, start:string, end:string, zone:string) {
  if (!sample.context) return null
  return verifiedSleepOnset(JSON.parse(String(sample.context)), JSON.parse(String(sample.value)), String(sample.metric_version), start, end, zone)
}
export function stepMandate(text:string,quote:string,target:number,cadence:'daily'|'once',content:string) {
  if (!text.includes(quote) || /徒步|登山|瑜伽|游泳|hiking|climbing/i.test(content) || /不超过|最多|上限|至多|less than|at most|不要|不用|不再|别|取消|如果|假设|例如|don't|do not|cancel|what if/i.test(text)) return false
  const frequency=cadence==='daily'?/每天|每日|daily|every day/i:/今天|今日|today/i
  return quote.split(/[。；;!?！？\n]/).some(clause=>frequency.test(clause) &&
    [...clause.replace(/(?<=\d)[,，](?=\d{3})/g,'').matchAll(/(\d+)\s*(?:步|steps\b)/gi)].some(match=>Number(match[1])===target))
}
/** Persist daily health targets and the source event supporting each window’s result. */
export class HealthDayStore {
  readonly table: 'task_step_day' | 'task_sleep_night' | 'task_health_day'
  constructor(private readonly db:DatabaseSync, private readonly metric: 'steps' | 'sleep' | 'health') {
    this.table=metric==='steps'?'task_step_day':metric==='sleep'?'task_sleep_night':'task_health_day'
  }
  private bounds(at:string,zone:string,rule:number|HealthRule) {
    return civilDayBounds(at,zone,this.metric==='sleep'||typeof rule!=='number'&&rule.metric==='sleep'?sleepBoundary:0)
  }
  private project(row:Row) { return this.metric==='sleep'?projectSleep(row):this.metric==='health'?projectHealth(row):projectSteps(row) }
  has(taskId:string) { return Boolean(this.db.prepare(`SELECT 1 FROM ${this.table} WHERE task_id=? LIMIT 1`).get(taskId)) }
  start(userId:string,taskId:string,zone:string,rule:number|HealthRule,mandate:string,now:string,cadence:'daily'|'once'='daily') {
    let [start,end]=this.bounds(now,zone,rule)
    if (this.metric==='sleep' && typeof rule==='number' && now>=sleepDeadline(start,zone,rule-1)) [start,end]=this.bounds(end,zone,rule)
    this.insert(userId,taskId,zone,rule,mandate,start,end,cadence)
    this.advance(userId,now)
  }
  private insert(userId:string,taskId:string,zone:string,rule:number|HealthRule,mandate:string,start:string,end:string,cadence:'daily'|'once'='daily') {
    const id='occ_'+createHash('sha256').update(JSON.stringify([taskId,start])).digest('hex').slice(0,40)
    this.db.prepare(`INSERT INTO ${this.table}(id,task_id,timezone,start_at,end_at,${this.metric==='health'?'rule':'target'},mandate_event_id,cadence) VALUES(?,?,?,?,?,?,?,?)`)
      .run(id,taskId,zone,start,end,typeof rule==='number'?rule:JSON.stringify(rule),mandate,cadence)
    if (typeof rule==='number') this.reconcile(userId,start,end,zone)
    else this.reconcileHealthRows(userId,[this.db.prepare('SELECT * FROM task_health_day WHERE id=?').get(id)!])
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
      const rule=this.metric==='health'?JSON.parse(String(row.rule)) as HealthRule:Number(row.target)
      for (;;) {
        const [,end]=this.bounds(start,String(row.timezone),rule)
        this.insert(userId,String(row.task_id),String(row.timezone),rule,String(row.mandate_event_id),start,end)
        if (start>now) break
        start=end
      }
      // 只收本轮新造出来、且已经结束的天：end_at 必须严格晚于 row 自己的 end_at，
      // 否则 row 自己也会被选中，与 rows 重复，导致同一 occurrence_id 写两条 task_updated。
      archived.push(...this.db.prepare(`SELECT task_id,id FROM ${this.table} WHERE task_id=? AND end_at>? AND end_at<=?`).all(String(row.task_id),String(row.end_at),now))
    }
    return [...rows,...archived]
  }
  byId(userId:string,taskId:string,id:string) {
    const row=this.db.prepare(`SELECT d.* FROM ${this.table} d JOIN user_task t ON t.id=d.task_id WHERE t.user_id=? AND t.id=? AND d.id=?`).get(userId,taskId,id)
    return row&&this.project(row)
  }
  projected(taskId:string,now:string) {
    return this.db.prepare(`SELECT * FROM ${this.table} WHERE task_id=? AND (end_at>? OR cadence='once') ORDER BY start_at LIMIT ${this.metric==='steps'?2:1}`)
      .all(taskId,now).map(row=>this.project(row))
  }
  reconcileHealth(userId:string,metric:string,observedAt:string,windowStart:string,windowEnd:string,zone:string) {
    // Daily workout facts are embedded in the weekly summary for the collection day and its previous day.
    let first=windowStart,last=windowEnd
    if (metric==='workout') {
      try {
        const [today]=civilDayBounds(observedAt,zone)
        first=civilDayBounds(new Date(Date.parse(today)-1).toISOString(),zone)[0]
        last=observedAt
      } catch { return [] }
    }
    const rows=this.db.prepare(`SELECT d.* FROM task_health_day d JOIN user_task t ON t.id=d.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND t.status='open' AND g.status='active' AND json_extract(d.rule,'$.metric')=?
        AND d.start_at<=? AND d.end_at>?`).all(userId,metric,last,first)
    return this.reconcileHealthRows(userId,rows)
  }
  private reconcileHealthRows(userId:string,days:Row[]) {
    const changes:Row[]=[]
    for (const day of days) {
      const rule:HealthRule=JSON.parse(String(day.rule))
      const observation=observeHealthRule(this.db,userId,rule,String(day.start_at),String(day.end_at),String(day.timezone))
      if (!observation) continue
      const result=healthRuleResults(rule,observation)
      if (day.value===observation.value&&day.result===result) continue
      this.db.prepare('UPDATE task_health_day SET value=?,result=?,evidence_event_id=?,revision=revision+1 WHERE id=?')
        .run(observation.value,result,observation.eventId,day.id!)
      changes.push(day)
    }
    return changes
  }
  reconcile(userId:string,start:string,end:string,zone:string) {
    const days=this.db.prepare(`SELECT d.* FROM ${this.table} d JOIN user_task t ON t.id=d.task_id JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND d.start_at=? AND d.end_at=? AND (?='steps' OR d.timezone=?)
        AND t.status='open' AND g.status='active'`).all(userId,start,end,this.metric,zone)
    if (!days.length) return []
    const sample=this.db.prepare(`SELECT event_id,value,context,metric_version FROM health_summary WHERE user_id=? AND type=?
      AND adapter='known' AND summarizer_version='along-health-v1' AND unit=? AND statistic=? AND (type='steps' OR timezone=?)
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
