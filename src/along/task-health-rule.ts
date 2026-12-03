import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import type { HEALTH_SUMMARY_TYPES } from './envelope.ts'
import { civilDayBounds } from './task-schedule.ts'

const measures = {
  steps: { name:'步数', unit:'count', display:'步', pattern:/步数|走满|[0-9]\s*步|steps?/i },
  workout: { name:'健身', unit:'min', display:'分钟', pattern:/健身|锻炼|训练|workout/i },
  active_energy: { name:'活动消耗', unit:'kcal', display:'千卡', pattern:/活动消耗|活动能量|活动热量|消耗|active energy/i },
  weight: { name:'体重', unit:'kg', display:'公斤', pattern:/体重|称重|称体重|weight|weigh/i },
  resting_heart_rate: { name:'静息心率', unit:'bpm', display:'次/分', pattern:/静息心率|resting heart rate/i },
  wrist_temperature: { name:'手腕温度', unit:'degC', display:'°C', pattern:/手腕温度|腕温|wrist temperature/i },
  sleep: { name:'睡眠', unit:'min', display:'分钟', pattern:/睡眠|睡够|睡满|睡\d|sleep/i },
} as const satisfies Record<(typeof HEALTH_SUMMARY_TYPES)[number],{name:string;unit:string;display:string;pattern:RegExp}>
export type HealthMetric = keyof typeof measures
const isPoint = (metric: HealthMetric) => ['weight','resting_heart_rate','wrist_temperature'].includes(metric)
export const HEALTH_RULE = z.object({
  metric:z.enum(Object.keys(measures) as HealthMetric[]), repeat:z.enum(['once','daily']),
  comparison:z.enum(['recorded','at_least','at_most']),
  target:z.number().finite().nonnegative().max(200000).optional(),
  evidence:z.string().trim().min(2).max(300),
}).strict().refine(r => r.comparison==='recorded'
  ? r.target===undefined && (isPoint(r.metric)||r.metric==='workout')
  : r.target!==undefined && (isPoint(r.metric)||r.comparison==='at_least'),
  'Recording is supported for measurements and workouts; cumulative targets require a minimum. Thresholds use the summary unit.')

export type HealthRule = z.output<typeof HEALTH_RULE>
type Row = Record<string,SQLOutputValue>
const low = /不超过|至多|最多|低于或等于|小于或等于|以下|不高于|at most|no more than|<=|≤/i
const high = /至少|不少于|不低于|以上|达到|睡足|睡够|满|at least|>=|≥/i
const records = /记录|称|测|一次|一回|做.*(?:健身|训练|锻炼)|record|measure|weigh/i
const namedWorkout = /散步|步行|快走|walking|跑步|骑行|游泳|瑜伽|徒步|登山|力量|HIIT|cycling|swim|running|yoga|strength/i

export function healthRuleMandate(text:string, rule:HealthRule) {
  const {evidence,metric,repeat,comparison,target}=rule
  if (!text.includes(evidence)||/不要|不用|不再|不想|取消|停止|如果|假设|例如|是否|要不要|别|[?？]/.test(text)) return false
  if (metric==='workout' && namedWorkout.test(text)) return false
  const cadence=repeat==='daily'?/每天|每日|每晚|daily|every day|every night/i:/今天|今日|今晚|当日|today|tonight/i
  if (!cadence.test(evidence)||!measures[metric].pattern.test(evidence)) return false
  if (comparison==='recorded') return records.test(evidence) && !low.test(evidence) && !high.test(evidence)
  if (comparison==='at_least' ? low.test(evidence)||!high.test(evidence) : high.test(evidence)||!low.test(evidence)) return false
  const unitPattern:Record<HealthMetric,string>={
    steps:'步|steps?',workout:'分钟|min(?:utes?)?',sleep:'小时|分钟|hours?|min(?:utes?)?',
    active_energy:'千卡|大卡|kcal',weight:'公斤|千克|kg|斤',resting_heart_rate:'次\\s*[/／]\\s*分(?:钟)?|bpm',wrist_temperature:'摄氏度|℃|°\\s*C',
  }
  const values=evidence.replace(/(?<=\d)[,，](?=\d{3}(?:\D|$))/g,'').matchAll(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${unitPattern[metric]})`,'gi'))
  return [...values].some(([,n,unit])=>{
    const multiplier=/^(?:小时|hours?)$/i.test(unit!)?60:unit==='斤'?0.5:1
    return Number(n)*multiplier===target
  })
}

export function healthRuleLabel(rule:HealthRule) {
  const metric=measures[rule.metric]
  return rule.comparison==='recorded'?['记录'+metric.name,'按本期内的 Apple 健康记录判定。'] as const :
    [`${metric.name}${rule.comparison==='at_least'?'至少':'至多'} ${rule.target} ${metric.display}`,'按本期内的 Apple 健康汇总判定。'] as const
}

export function healthRuleValueLabel(rule:HealthRule,value:number) {
  if (rule.metric==='workout'&&rule.comparison==='recorded') return '已记录健身'
  return `${value} ${measures[rule.metric].display}`
}

type Observation = {value:number;eventId:string;closed:boolean}
export function observeHealthRule(db:DatabaseSync,userId:string,rule:HealthRule,start:string,end:string,zone:string):Observation|undefined {
  const metric=rule.metric,point=isPoint(metric),workout=metric==='workout'
  const statistic=point?'latest':metric==='sleep'?'night_sum':'sum'
  const common=`SELECT event_id,value,context,metric_version,window_start FROM health_summary
    WHERE user_id=? AND type=? AND unit=? AND statistic=? AND availability='ok' AND adapter='known'
      AND summarizer_version='along-health-v1' AND julianday(metric_version)<=julianday(received_at)
      AND julianday(metric_version)>=julianday(window_start)`
  const args=[userId,metric,measures[metric].unit,statistic]
  if (point) {
    const row=db.prepare(common+` AND julianday(window_start)=julianday(window_end)
      AND julianday(window_start)>=julianday(?) AND julianday(window_start)<julianday(?)
      ORDER BY julianday(window_start) DESC,julianday(metric_version) DESC,received_at DESC,rowid DESC LIMIT 1`).get(...args,start,end)
    return row&&numericObservation(row,true)
  }
  if (workout) return workoutObservation(db,common,args,rule,start,end,zone)
  const row=db.prepare(common+` AND (type='steps' OR timezone=?) AND julianday(window_start)=julianday(?) AND julianday(window_end)=julianday(?)
    ORDER BY julianday(metric_version) DESC,received_at DESC,rowid DESC LIMIT 1`).get(...args,zone,start,end)
  return row&&numericObservation(row,Date.parse(String(row.metric_version))>=Date.parse(end))
}
function numericObservation(row:Row,closed:boolean):Observation|undefined {
  const value:unknown=JSON.parse(String(row.value))
  return typeof value==='number'&&Number.isFinite(value)&&value>=0?{value,eventId:String(row.event_id),closed}:undefined
}

function workoutObservation(db:DatabaseSync,query:string,args:string[],rule:HealthRule,start:string,end:string,zone:string):Observation|undefined {
  const nextEnd=civilDayBounds(end,zone)[1]
  const rows=db.prepare(query+` AND timezone=? AND context IS NOT NULL
    AND julianday(metric_version)>=julianday(?) AND julianday(metric_version)<julianday(?)
    ORDER BY julianday(metric_version) DESC,received_at DESC,rowid DESC`).all(...args,zone,start,nextEnd)
  for (const row of rows) {
    const context=JSON.parse(String(row.context)),closed=Date.parse(String(row.metric_version))>=Date.parse(end)
    let value=closed?context.yesterdayMinutes:context.todayMinutes
    if (rule.comparison==='recorded') {
      // Yesterday's aggregate omits count. Use duration or the dated latest workout as positive evidence only.
      const workoutAt=Date.parse(context.latestWorkoutAt)
      if (closed && (value>0 || (workoutAt>=Date.parse(start)&&workoutAt<Date.parse(end)))) value=1
      else if (!closed&&context.todayCount>0) value=1
      else continue
    }
    if (Number.isSafeInteger(value)&&value>=0) return {value,eventId:String(row.event_id),closed}
  }
}

export function healthRuleResults(rule:HealthRule,sample:Observation) {
  const matches=rule.comparison==='recorded'||(rule.comparison==='at_least'?sample.value>=rule.target!:sample.value<=rule.target!)
  return matches?'completed':sample.closed?'missed':'pending'
}
