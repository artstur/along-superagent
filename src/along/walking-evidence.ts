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

export function matchingWalks(db:DatabaseSync,userId:string,scope:{eventId:string}|{taskId:string}) {
  return db.prepare(`WITH matches AS (
    SELECT t.id AS task_id,t.goal_id,o.id AS occurrence_id,o.revision,h.event_id,
      json_extract(session.value,'$.endAt') AS end_at,
      ROW_NUMBER() OVER (PARTITION BY o.id ORDER BY julianday(json_extract(session.value,'$.endAt')),
        julianday(h.metric_version),h.rowid,session.key) AS rank
    FROM user_task t JOIN goal g ON g.id=t.goal_id JOIN task_occurrence o ON o.task_id=t.id
    JOIN health_summary h ON h.user_id=t.user_id, json_each(h.context,'$.recentSessions') session
    WHERE t.user_id=? AND t.status='open' AND g.status='active' AND o.slot='once'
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
