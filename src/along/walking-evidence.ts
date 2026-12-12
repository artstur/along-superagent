import type { DatabaseSync } from 'node:sqlite'
import type { Arrangement } from './task-occurrence.ts'
import { civilDayBounds, civilMinutesAfter } from './task-schedule.ts'

// Parse one bounded activity and optional bookkeeping only. Any other clause stays manual.
const recordRequest=/^(?:走完|散步完|完成)(?:后|以后)(?:请)?(?:帮我|给我)?(?:自动)?(?:记一下|记录(?:一下)?|记为完成|标记(?:为)?完成)$/

function walkRequest(text:string) {
  const [action,...others]=text.replace(/\s+/gu,'').split(/[，,。；;！!]/u).filter(Boolean)
  if (!action || others.some(clause=>!recordRequest.test(clause))) return
  const request=action.replace(/^(?:请)?(?:帮我)?(?:安排(?:一下)?|提醒我|记得|我想|我要)?/u,'')
  const match=/^(?:在)?(?:今天|今日)(?:的)?(?:(\d{1,2}):(\d{2})(?:到|至|[-–])(\d{1,2}):(\d{2}))?(?:去)?(?:散步|步行)(?:任务)?(?:(?:至少)?(\d+)分钟)?$/u.exec(request)
  if (!match) return
  const minutes=match[5] ? Number(match[5]) : undefined
  if (!match[1]) return {minutes}
  const [hour,minute,endHour,endMinute]=match.slice(1,5).map(Number)
  if (hour!>23 || endHour!>23 || minute!>59 || endMinute!>59) return
  return {minutes,start:hour!*60+minute!,end:endHour!*60+endMinute!}
}

export function supportsWalkingEvidence(arrangement:Arrangement, text:string, requestedAt:string, zone:string, content:string):boolean {
  const rule=arrangement.walking_evidence
  if (!rule || !arrangement.action_until || !text.includes(rule.evidence)) return false
  const request=walkRequest(text),quote=walkRequest(rule.evidence)
  if (!request || !quote || request.minutes!==rule.minimum_minutes ||
      quote.minutes!==request.minutes || quote.start!==request.start || quote.end!==request.end) return false
  // The same simple activity must also be the task's action. Card copy is generated below.
  if (content.trim()!==text.trim() && content.trim()!==rule.evidence) {
    const label=/^(?:完成)?(?:今天|今日)?(?:的)?(?:去)?(?:散步|步行)(?:任务)?(?:(?:至少)?(\d+)分钟)?$/u.exec(content.replace(/\s+/gu,''))
    if (!label || (label[1] && Number(label[1])!==request.minutes)) return false
  }
  const [day,dayEnd]=civilDayBounds(requestedAt,zone)
  const start=request.start===undefined?day:civilMinutesAfter(day,zone,request.start)
  const end=request.end===undefined?dayEnd:civilMinutesAfter(day,zone,request.end)
  return Date.parse(arrangement.action_at)===Date.parse(start) && Date.parse(arrangement.action_until)===Date.parse(end)
}

export function walkingCard(arrangement:Arrangement):Arrangement {
  const rule=arrangement.walking_evidence
  if (!rule) return arrangement
  const duration=rule.minimum_minutes===undefined?'':`至少 ${rule.minimum_minutes} 分钟`
  const detail=arrangement.route?'按选定的路线散步，完成后可手动确认。'
    :`可以手动确认。Apple 健康记录到活动时段内的一次步行${duration}时，会自动标记为完成。`
  return {...arrangement,title:`散步${duration}`,detail}
}

// The approved action identifies the activity. The current plan (not an
// older reminder quote) supplies the dose. Do not discard extra requirements.
export function scheduledWalk(content:string,action:string,quote:string) {
  const compact=(s:string)=>s.replace(/\s+/gu,'')
  const [title,...notes]=compact(content.replace(/\n/g,'；')).split(/[；;，,。、]/u).filter(Boolean)
  const walk=/^(?:每天|每日|每晚|每周[一二三四五六日])?(?:\d{1,2}:\d{2})?(?:提醒我)?(户外)?(散步|步行|快走)(?:至少)?(\d{1,4})分钟$/u
  const plan=walk.exec(title??'')
  if(!plan||!action||!quote)return
  const activity=plan[2]!,minutes=Number(plan[3]),outdoor=Boolean(plan[1])
  const mandate=compact(action)
  if(minutes<1||minutes>1440||!mandate.includes(activity)||
    !/^(?:户外)?(?:散步|步行|快走)(?:(?:至少)?\d{1,4}分钟)?$/u.test(mandate)||
    (!outdoor&&/户外/u.test(mandate+quote)))return
  // Only consume a reminder clock when it qualifies the reminder itself.
  // Match the whole inbound request, including any text outside the cited span.
  const request=compact(quote).replace(/[，,。！!]/gu,'')
    .replace(/^(?:请)?(?:帮我)?(?:每天|每日|每周[一二三四五六日天])?(?:(?:早上|晚上|下午|上午|中午)?(?:\d{1,2}:\d{2}|[零一二三四五六七八九十两\d]{1,3}点半?)?(?:提醒|通知)我)?(?:去)?/u,'')
  const confirmation=/^(户外)?(散步|步行|快走)(?:(?:至少)?\d{1,4}分钟)?(?:可以(?:的)?|没问题|就行)?$/u
  const approved=confirmation.exec(outdoor?request.replace(/(?:我(?:是)?说)?(?:在)?(?:健身房|室内)(?:那种|的)?(?:不行|不算)$/u,''):request)
  if(!approved||approved[2]!==activity)return
  // Optional coaching in existing plans must not add another action, place or time constraint.
  for(const note of notes) {
    if (/^(?:不需(?:预约|门票)|配速以能正常说话为准|穿运动鞋|可自由选择时间|以能正常说话为准)$/u.test(note)) continue
    const duration=/^(?:在)?(?:住处附近或小区内外)?(?:走|快走|步行|散步)(\d{1,4})分钟$/u.exec(note)
    if(!duration||Number(duration[1])!==minutes)return
  }
  return {evidence:action,minimum_minutes:minutes,...(outdoor?{outdoor:true}:{})}
}

export function matchingWalks(db:DatabaseSync,userId:string,scope:{eventId:string}|{taskId:string}) {
  return db.prepare(`WITH matches AS (
    SELECT t.id AS task_id,t.goal_id,o.id AS occurrence_id,o.revision,h.event_id,
      json_extract(session.value,'$.endAt') AS end_at,json_extract(session.value,'$.durationMinutes') AS minutes,
      ROW_NUMBER() OVER (PARTITION BY o.id ORDER BY julianday(json_extract(session.value,'$.endAt')),
        julianday(h.metric_version),h.rowid,session.key) AS rank
    FROM user_task t JOIN goal g ON g.id=t.goal_id JOIN task_occurrence o ON o.task_id=t.id
    JOIN health_summary h ON h.user_id=t.user_id, json_each(h.context,'$.recentSessions') session
    WHERE t.user_id=? AND t.status='open' AND g.status='active' AND (o.slot='once' OR o.slot LIKE 'reminder:%')
      AND o.result IN ('pending','unconfirmed') AND json_type(o.arrangement,'$.walking_evidence')='object'
      AND json_type(o.arrangement,'$.route') IS NULL
      AND h.type='workout' AND h.adapter='known' AND h.summarizer_version='along-health-v1'
      AND h.availability='ok' AND h.unit='min' AND h.statistic='sum'
      AND ${'eventId' in scope?'h.event_id=?':'t.id=?'}
      AND julianday(h.metric_version)<=julianday(h.received_at)
      AND NOT EXISTS (SELECT 1 FROM health_summary denied WHERE denied.user_id=h.user_id AND denied.type='workout'
        AND denied.adapter='known' AND denied.summarizer_version='along-health-v1' AND denied.availability='no_permission'
        AND julianday(denied.metric_version)>=julianday(h.metric_version))
      AND session.type='object' AND json_extract(session.value,'$.activity')='walking'
      AND (COALESCE(json_extract(o.arrangement,'$.walking_evidence.outdoor'),0)=0 OR json_extract(session.value,'$.location')='outdoor')
      AND json_type(session.value,'$.durationMinutes') IN ('real','integer')
      AND json_extract(session.value,'$.durationMinutes')>0
      AND json_extract(session.value,'$.durationMinutes')>=COALESCE(json_extract(o.arrangement,'$.walking_evidence.minimum_minutes'),0)
      AND julianday(json_extract(session.value,'$.startAt'))>=julianday(json_extract(o.arrangement,'$.action_at'))
      AND julianday(json_extract(session.value,'$.endAt'))<=julianday(json_extract(o.arrangement,'$.action_until'))
      AND julianday(json_extract(session.value,'$.endAt'))<=julianday(h.metric_version)
      AND NOT EXISTS (SELECT 1 FROM sync_outbox previous WHERE previous.user_id=t.user_id AND previous.task_id=t.id
        AND previous.kind='task_updated' AND json_extract(previous.payload,'$.occurrence_id')=o.id
        AND julianday(json_extract(previous.payload,'$.walking_completion_at'))=julianday(json_extract(session.value,'$.endAt')))
  ) SELECT * FROM matches WHERE rank=1`).all(userId,'eventId' in scope?scope.eventId:scope.taskId)
}
