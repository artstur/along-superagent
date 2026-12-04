/** Stage C: facts are durable before this module creates narrowly bound automatic follow-up work. */
import type {MemoryService} from './memory/service.ts'
import {MEMORY_REVIEW_FINISH} from './memory/plan-review.ts'
import { reconcileSourceGoalReviews,sourceReviewCurrent,sourceReviewContext,finishSourceReview,sourceReviewHistoryAlreadyPlanned,SOURCE_REVIEW_FINISH } from './source-goal-review.ts'
import { recommendation, actionableRecommendation, RECOMMENDATION_INPUT, hikingIntent, recommendationText, recommendationNotice } from './recommendation.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Candidate, Policy } from '../core/index.ts'
import type { Engine } from '../core/engine.ts'
import { canRetry, latestAssignment } from '../core/index.ts'
import type { Decision, Trigger } from '../core/model.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import type { AlongStore, HealthSummaryRow } from './store.ts'
import type { HealthDispatch } from './health-store.ts'
import { HEALTH_SUMMARY_TYPES } from './envelope.ts'
import { PROPOSAL } from './task-suggestion.ts'
import { supportsRecurrence } from './reminder-plan.ts'
import { hasDailyMandate, nextDailyTime } from './task-schedule.ts'
import { alongTool } from './tool.ts'
import { requestTaskReview, taskReviewCurrent, taskReviewContext, finishTaskReview, TASK_REVIEW_FINISH, TaskReviewError } from './task-repair.ts'
import { calculationResultText } from './calculation-result.ts'
import { OKXHistoryReportSchema,okxHistoryResultText } from './okx-history.ts'
import type { AlongIdentity,AlongCommitScope } from './service.ts'
import { TaskActivation, type ActivationHost } from './task-activation.ts'
import type { CalculationScope } from './calculation-store.ts'
import { healthLocalDate, healthTimezone } from './health-daily.ts'
import { MAX_TASK_RESULT_TEXT, ResultPresentationSchema, textPresentation, recommendationPresentation, legacyTaskResultPreview } from './result-presentation.ts'
import { healthSummaryIsCurrent, significantHealthChange, healthSnapshotSuperseded } from './health-facts.ts'
import { wellFormedProductText } from './product-text.ts'
import { verifiedHealthProgress } from './goal-progress.ts'
export { healthSummaryIsCurrent, significantHealthChange } from './health-facts.ts'

/** Typed goal crossings bypass noise thresholds; never infer numeric targets from prose. */
export function healthTargetCrossed(
  current: HealthSummaryRow,
  previous: HealthSummaryRow | undefined,
  metric: unknown
): boolean {
  if (
    !previous ||
    current.availability !== 'ok' ||
    previous.availability !== 'ok' ||
    typeof current.value !== 'number' ||
    typeof previous.value !== 'number' ||
    !metric ||
    typeof metric !== 'object'
  )
    return false
  const target = metric as { type?: string; target?: unknown; unit?: string; period?: string }
  const units: Record<string, string> = { 分钟: 'min', 步: 'count', 千卡: 'kcal' }
  const periods: Record<string, string> = { steps: 'day', workout: 'week', active_energy: 'day', sleep: 'day' }
  const value = typeof target.target === 'number' ? target.target : NaN
  return (
    target.type === current.type &&
    (units[target.unit ?? ''] ?? target.unit) === current.unit &&
    periods[current.type] !== undefined &&
    target.period === periods[current.type] &&
    Number.isFinite(value) &&
    current.value !== previous.value &&
    (current.value - value) * (previous.value - value) <= 0
  )
}
function observationChanged(current: HealthSummaryRow, previous: HealthSummaryRow | undefined, metric: unknown): boolean {
  return significantHealthChange(current, previous) || healthTargetCrossed(current, previous, metric)
}
interface HealthHost {
  store: AlongStore
  repo: Pick<Store, 'tickets' | 'triggers' | 'threads' | 'decisions'>
  engine(): Pick<Engine, 'receive' | 'candidate' | 'decide' | 'reevaluate' | 'retryTicket' | 'report' | 'noteOnce'>
  settings(): Settings
  paused(): boolean
  closing(): boolean
  available?:ActivationHost['available']
  source?:ActivationHost['source']
}
/** Owns health change admission, per-goal serialization and host-bound completion evidence. */
export class HealthFollowup {
  readonly activation:TaskActivation
  constructor(private readonly host: HealthHost) {
    this.activation=new TaskActivation({store:host.store,available:host.available,source:host.source,allowed:userId=>this.allowed(userId),currentHealth:healthSummaryIsCurrent})
  }
  /** Direct planning keeps priority even while its newly created goal still lives on a goal-less work row. */
  private directPlanningActive(userId:string,goalId:string):boolean {
    const store=this.host.store
    return this.host.repo.tickets.list().some(ticket=>{
      if(ticket.ended||ticket.mandate.actor.source!=='along'||ticket.mandate.actor.id!==userId||this.forTicket(ticket.id))return false
      const link=store.getWorkLink(ticket.id)
      if(!link?.eventId)return false
      const message=store.getMessage(userId,`msg:${userId}:${link.eventId}`)
      if(message?.audience!=='conversation'||message.role!=='user'||message.direction!=='inbound')return false
      const boundGoal=link.goalId??store.changeSetsByWork(link.workId).find(change=>change.status==='applied'&&change.goalId!==undefined)?.goalId
        ??store.conversationGoal(userId,store.conversationRoot(userId,link.eventId))
      if(boundGoal!==goalId)return false
      const last=latestAssignment(ticket)
      return !last?.report||!['waiting','blocked','failed'].includes(last.report.state)||!!(last.deliveredAt&&last.deliveredAt>last.report.at)
    })
  }
  sourceReviewPlanningRefusal(scope:AlongCommitScope):string|undefined {
    const d=scope.triggerEventId?this.host.store.health.get(scope.triggerEventId):undefined
    return d?.sourceReview?.capabilities.includes('trading_history')&&this.directPlanningActive(d.userId,d.goalId)
      ?'source_review_wait_for_direct_planning':undefined
  }
  private allowed(userId: string, settings = this.host.settings()): boolean {
    return (
      settings.eval.mode === 'auto' &&
      settings.sources.along?.enabled === true &&
      settings.sources.github?.enabled === false &&
      (settings.policy.sources.along?.allowed ?? []).some((user) => user.id === userId)
    )
  }
  requestTaskReview(identity:AlongIdentity,body:unknown) {
    if(this.host.paused()||this.host.closing()||!this.allowed(identity.userId))throw new TaskReviewError('task_review_unavailable')
    return requestTaskReview(this.host.store,identity,body)
  }
  private trigger(d: HealthDispatch): Trigger {
    if(d.memoryReview)return {id:`along:${d.userId}:${d.eventId}`,source:'along',actor:{source:'along',id:d.userId},human:false,at:d.createdAt,
      threads:[{source:'along',id:`goal/${d.goalId}/memory-review/${d.eventId}`}],
      text:'Read along_memory_review_context. Check only the bound pending tasks against current effective evidence, real goal instructions and existing commitments. Keep quietly when the plan already fits. If a future Agent-chosen clock genuinely conflicts, use the narrow ChangeSet and current memory evidence. For a pending human activity, offer one current-occurrence time choice with along_schedule_suggest, or an actionable activity substitute with along_feedback_alternative and current statement evidence. Shorten duration_minutes only within its existing explicit action window; never alter activity or intensity automatically from time-only authority. Use need_data when original authority or the necessary facts are missing. Finish with along_memory_review_finish. Never post background chat, create a task, infer completion or alert on keep.',
      meta:{event_type:'along.memory_review',goal_id:d.goalId,health_dispatch:d.eventId}}
    if(d.sourceReview)return {id:`along:${d.userId}:${d.eventId}`,source:'along',actor:{source:'along',id:d.userId},human:false,at:d.createdAt,
      threads:[{source:'along',id:`goal/${d.goalId}/source-review/${d.eventId}`}],
      text:'A newly admitted real source capability became ready for an existing goal. Read along_source_review_context and all original goal/conversation/task pages. Review minimum useful next steps against actual coverage. Preserve old human meaning/status/clock and unrelated typed tasks; never relabel old tasks as calculations. Every open legacy task needs a persisted user trigger: preserve its existing clock as time, otherwise waiting with a real reason and resume condition. Create a separate registered Agent task only when genuinely useful, or record specific need_data. This is metadata-only background planning, never private data read, account performance evidence, user chat, notification or execution. Finish with along_source_review_finish before reporting ready.',
      meta:{event_type:'along.source_ready_review',goal_id:d.goalId,health_dispatch:d.eventId,provider:d.sourceReview.provider,generation:d.sourceReview.generation,revision:d.sourceReview.revision}}
    if(d.repair)return {id:`along:${d.userId}:${d.eventId}`,source:'along',actor:{source:'along',id:d.userId},human:false,at:d.createdAt,
      threads:[{source:'along',id:`goal/${d.goalId}/task-trigger-review/${d.eventId}`}],
      text:'Inspect only the bound task trigger and cadence against the current goal and real accepted conversation evidence. This is private host maintenance, not a new user message, clock or health observation. Read along_task_review_context, use the existing scoped ChangeSet writer, and call along_task_review_finish only after durable read-back. Preserve original content, status and existing clock. No chat, notifications, calculations, research execution or other task edits.',
      meta:{event_type:'along.task_trigger_review',goal_id:d.goalId,task_id:d.repair.taskId,task_trigger_review:d.eventId}}
    if (d.due) return {
      id: `along:${d.userId}:${d.eventId}`, source: 'along', actor: { source: 'along', id: d.userId },
      human: false, at: d.createdAt, threads: [{ source: 'along', id: `goal/${d.goalId}/review/${d.eventId}` }],
      text: 'Review the scheduled task now. Read its goal, conversation and due context. No new phone observations means no new health facts. Retain, adjust or ask only under the current mandate.',
      meta: { event_type: 'along.task_due', goal_id: d.goalId, task_id: d.due.taskId, health_dispatch: d.eventId }
    }
    return {
      id: `along:${d.userId}:${d.eventId}`,
      source: 'along',
      actor: { source: 'along', id: d.userId },
      human: false,
      at: d.createdAt,
      threads: [{ source: 'along', id: `goal/${d.goalId}/health/${d.eventId}` }],
      text: (d.dailyReview ? `The next local-day health planning review is due (${d.dailyReview.localDate}, ${d.dailyReview.timezone}). The clock is not a new phone observation. ` : d.reassessment ? 'Host requested a review of an earlier completed assessment against existing accepted health facts; this is not a new observation or user instruction. ' : 'Health summaries changed. ') + 'Read the bound goal, conversation, tasks, memory and along_health_read. Load the health skill. Decide relevance and unmet goal needs semantically; incidental health data is not a new goal or a wellness checklist. Use applicable sleep duration/timing, activity and profile only when useful. Consider alternatives beyond yoga/hiking without inventing facts. Preserve fixed commitments and avoid redundant actions. Every added action needs a useful real trigger; bedtime preparation is not an immediate noon action. Keep the goal unchanged and persist only minimum useful changes. Call along_health_followup with relevant watched types, a reason and, when relevant, next_review_at before reporting ready. Ordinary keep is silent.',
      meta: { event_type: d.dailyReview?'along.health_daily_review':d.reassessment?'along.health_reassessment':'along.health_summary_updated', goal_id: d.goalId, health_dispatch: d.eventId, ...(d.reassessment?{source_health_dispatch:d.reassessment.sourceDispatchId,review_reason:d.reassessment.reason}:{}) }
    }
  }
  private bound(t: Trigger): HealthDispatch | undefined {
    const d =
      typeof t.meta.task_trigger_review==='string'?this.host.store.health.get(t.meta.task_trigger_review):
      typeof t.meta.health_dispatch === 'string' ? this.host.store.health.get(t.meta.health_dispatch) : undefined
    if(!d)return undefined
    const expected=this.trigger(d)
    if(isDeepStrictEqual(t,expected))return d
    // A package upgrade changes guidance, not the identity or authority of a persisted main-v17
    // health work item. Accept only its exact previously shipped text and all identical scope fields.
    if(!d.dailyReview&&!d.due&&!d.repair&&!d.sourceReview&&!d.memoryReview) {
      const prefix=d.reassessment?'Host requested a review of an earlier completed assessment against existing accepted health facts; this is not a new observation or user instruction. ':'Health summaries changed. '
      const legacy=prefix+'Read the bound goal, conversation, tasks, memory and along_health_read. Decide relevance semantically. Keep the user goal unchanged; adjust tasks only when justified. Call along_health_followup with watched types and a reason before reporting ready. Ordinary keep needs no chat or notification.'
      if(t.text===legacy&&isDeepStrictEqual({...t,text:expected.text},expected))return d
    }
    return undefined
  }
  private current(d: HealthDispatch): boolean {
    const store = this.host.store
    if(d.memoryReview)return !store.memoryReviews.standby&&store.memoryReviews.current(d)
    if(d.sourceReview)return sourceReviewCurrent(store,d)
    if(d.repair)return taskReviewCurrent(store,d)
    if (d.inputVersion !== store.inputVersion(d.goalId)) return false
    if(!d.due&&d.readSnapshot) {
      const state=store.health.state(d.goalId)
      const watched=state?.inputVersion===d.inputVersion?state.types:HEALTH_SUMMARY_TYPES
      if(healthSnapshotSuperseded(store.latestHealthSummaries(d.userId),d.readSnapshot,watched,d.snapshot))return false
    }
    if(d.dailyReview) {
      const current=store.latestHealthSummaries(d.userId).filter(row=>row.adapter==='known'&&row.summarizerVersion==='along-health-v1')
      if(healthTimezone(current)!==d.dailyReview.timezone||healthLocalDate(Date.now(),d.dailyReview.timezone)!==d.dailyReview.localDate)return false
    }
    if(!this.activation.current(d))return false
    if (!d.due) return true
    const task = store.getTask(d.userId, d.due.taskId)
    if (!task || store.getGoal(d.userId, d.goalId)?.status !== 'active') return false
    if (task.status === 'open' && task.currentRevision === d.due.revision && task.scheduledAt === d.due.dueAt) return true
    // A worker may have committed its own revision before finalizing the same ticket.
    return store.taskRevisionOrigin(task.id, task.currentRevision) === d.eventId
  }
  policy(base: Policy, settings: Settings): Policy {
    return {
      ...base,
      gate: (t, thread, tickets) => {
        if (t.source==='along' && t.meta.event_type==='along.message' && t.meta.kind==='task.feedback') {
          const note=this.host.store.feedbackAlternatives.boundNote(t)
          return note && this.allowed(note.user,settings) ? {admissible:true,strength:'explicit',
            basis:{via:'feedback_review',source:'along',scope:t.meta,eventId:note.event,goalId:note.goal}} : {admissible:false,reason:'not_human'}
        }
        if (t.meta.event_type!=='along.memory_review'&&t.meta.event_type!=='along.source_ready_review'&&t.meta.event_type!=='along.task_trigger_review'&&t.meta.event_type !== 'along.task_due' && (!['along.health_summary_updated','along.health_reassessment','along.health_daily_review'].includes(String(t.meta.event_type)) || t.meta.health_dispatch === undefined))
          return base.gate(t, thread, tickets)
        const d = this.bound(t),
          g = d && this.host.store.getGoal(d.userId, d.goalId)
        return d && !d.result && this.current(d) && g?.status === 'active' && this.allowed(d.userId, settings)
          ? {
              admissible: true,
              strength: 'explicit',
              basis: { via: d.memoryReview?'memory_review':d.sourceReview?'source_review':d.repair?'task_trigger_review':d.due ? 'task_due' : 'health', source: 'along', scope: t.meta, eventId: d.eventId, goalId: d.goalId }
            }
          : { admissible: false, reason: 'untrusted_health_followup' }
      },
      revalidate: (m) => {
        if (m.basis.via==='feedback_review') {
          const trigger=this.host.repo.triggers.get(`along:${m.actor.id}:${m.basis.eventId}`)
          const note=trigger && this.host.store.feedbackAlternatives.boundNote(trigger)
          return m.actor.source==='along' && !!note && note.goal===m.basis.goalId && this.allowed(note.user,settings)
        }
        if (m.basis.via !== 'memory_review'&&m.basis.via !== 'source_review'&&m.basis.via !== 'task_trigger_review'&&m.basis.via !== 'health' && m.basis.via !== 'task_due') return base.revalidate(m)
        const d = this.host.store.health.get(m.basis.eventId)
        return (
          !!d &&
          d.goalId === m.basis.goalId && (m.basis.via === 'task_due') === !!d.due &&
          (m.basis.via==='memory_review')===!!d.memoryReview&&(m.basis.via==='task_trigger_review')===!!d.repair&&(m.basis.via==='source_review')===!!d.sourceReview&&(!(d.repair||d.sourceReview||d.memoryReview)||this.current(d))&&
          m.actor.source === 'along' &&
          m.actor.id === d.userId &&
          this.allowed(d.userId, settings) &&
          this.host.store.getGoal(d.userId, d.goalId)?.status === 'active'
        )
      }
    }
  }
  routingUser(candidate: Candidate): string | undefined {
    const trigger = candidate.triggers[0]
    if (candidate.triggers.length !== 1 || trigger?.meta.event_type !== 'along.health_summary_updated') return
    return this.bound(trigger)?.userId
  }
  routingCandidates(userId: string): { evalId: string; card: Record<string, unknown> }[] {
    const { repo, store } = this.host
    return repo.threads.active().flatMap(thread => {
      const evaluation = thread.evaluating
      if (!evaluation?.primary || evaluation.delivered || evaluation.basis.via !== 'health' || evaluation.actor.id !== userId) return []
      const trigger = repo.triggers.get(evaluation.primary)
      if (trigger?.meta.event_type !== 'along.health_summary_updated') return []
      const dispatch = this.bound(trigger)
      if (!dispatch || dispatch.userId !== userId) return []
      const goal = store.currentGoalRevision(dispatch.goalId)
      const state = store.health.state(dispatch.goalId)
      const prior = state?.inputVersion === dispatch.inputVersion ? state : undefined
      const tasks = store.listTasks(userId, { goalId: dispatch.goalId, status: 'open' }, { limit: 8 })
      return [{ evalId: evaluation.id, card: {
        trigger_id: trigger.id, eval_id: evaluation.id,
        goal: { title: (goal?.title ?? '').slice(0, 240), metric: goal?.metric, context: JSON.stringify(goal?.context)?.slice(0, 1200) },
        open_tasks: tasks.items.map(task => ({
          text: task.content.slice(0, 350),
          scheduled_at: task.occurrence?.arrangement.scheduled_at ?? task.scheduledAt,
          trigger_state: task.trigger?.state
        })),
        more_tasks: !!tasks.nextCursor,
        watched_types: prior?.types ?? [],
        observations: dispatch.snapshot.map(row => {
          const previous = prior?.baseline.find(previous => previous.type === row.type)
          return { type: row.type, unit: row.unit, value: row.value, availability: row.availability,
            window_start: row.windowStart, window_end: row.windowEnd,
            previous_value: previous?.availability === 'ok' ? previous.value : undefined,
            changed: observationChanged(row, previous, goal?.metric) }
        })
      } }]
    })
  }
  private routingCurrent(dispatch: HealthDispatch): boolean {
    const store = this.host.store
    const goal = store.getGoal(dispatch.userId, dispatch.goalId)
    if (goal?.status !== 'active' || goal.domain === 'finance' || !this.current(dispatch)) return false
    const state = store.health.state(dispatch.goalId)
    const current = store.latestHealthSummaries(dispatch.userId)
    const watched: readonly string[] = state?.inputVersion === dispatch.inputVersion
      ? [...state.types, ...HEALTH_SUMMARY_TYPES.filter(type => !state.seenTypes.includes(type))]
      : HEALTH_SUMMARY_TYPES
    if (healthSnapshotSuperseded(current, [], watched, dispatch.snapshot)) return false
    const metric = store.currentGoalRevision(dispatch.goalId)?.metric
    return !current.some(row => watched.includes(row.type) && healthSummaryIsCurrent(row) &&
      healthTargetCrossed(row, dispatch.snapshot.find(previous => previous.type === row.type), metric))
  }
  routeObservation(input: {
    triggerId: string; evalId: string; kind: 'accept' | 'ignore'; reason: string; relevantTypes: string[]
  }): Decision {
    const { repo, store } = this.host, engine = this.host.engine()
    const trigger = repo.triggers.get(input.triggerId)
    const candidate = engine.candidate(input.triggerId)
    const dispatch = trigger?.meta.event_type === 'along.health_summary_updated' ? this.bound(trigger) : undefined
    if (!dispatch || candidate?.evalId !== input.evalId || this.routingUser(candidate) !== dispatch.userId ||
      dispatch.result || this.host.paused() || this.host.closing() || !this.allowed(dispatch.userId) ||
      !this.routingCurrent(dispatch)) {
      throw new Error('Health candidate is no longer current')
    }
    const state = store.health.state(dispatch.goalId)
    const prior = state?.inputVersion === dispatch.inputVersion ? state : undefined
    const known = new Set([...dispatch.snapshot.map(row => row.type), ...prior?.types ?? []])
    if (new Set(input.relevantTypes).size !== input.relevantTypes.length || input.relevantTypes.some(type => !known.has(type))) {
      throw new Error('Health relevance must use distinct types from this candidate')
    }
    if (input.kind === 'accept') {
      const metric = store.currentGoalRevision(dispatch.goalId)?.metric
      const actionableChange = dispatch.snapshot.some(row => {
        if (!input.relevantTypes.includes(row.type)) return false
        const previous = prior?.baseline.find(previous => previous.type === row.type)
        return observationChanged(row, previous, metric)
      })
      if (!actionableChange) throw new Error('Health follow-up requires a changed, relevant observation in the candidate')
    }
    const decision = engine.decide(input.triggerId, input.kind === 'accept' ? {
      evalId: input.evalId, kind: 'accept', title: '健康变化跟进', name: 'health-followup',
      scope: 'Evaluate this existing goal using the scoped health context and apply validated task changes only as warranted. Never change the goal.',
      reason: { code: 'healthRouteAccepted', values: { text: input.reason } },
      note: trigger!.text
    } : {
      evalId: input.evalId, kind: 'ignore',
      reason: { code: 'healthRouteIgnored', values: { text: input.reason, types: JSON.stringify(input.relevantTypes) } }
    })
    this.settleObservation(dispatch, decision)
    return decision
  }
  /** The committed Engine decision is authoritative. Reconcile it after a crash between the two stores. */
  private settleObservation(dispatch: HealthDispatch, decision: Decision | undefined): boolean {
    const store = this.host.store
    const details = decision?.reason.find(reason => reason.code === 'healthRouteIgnored')?.values
    if (decision?.kind === 'ignore' && details?.types && details.text) {
      const types = JSON.parse(details.types) as string[]
      const text = details.text
      store.atomic(() => store.health.settleRouting(dispatch, 'router_ignored', types, text))
      return true
    }
    if (decision?.kind === 'unavailable' && decision.reason.some(reason => reason.code === 'timeout')) {
      store.atomic(() => store.health.settleRouting(dispatch, 'router_unavailable', [], 'Router assessment timed out'))
      return true
    }
    return false
  }
  assess(candidate: Candidate): boolean {
    if (candidate.triggers.length !== 1) return false
    const t = candidate.triggers[0]!
    const note=this.host.store.feedbackAlternatives.boundNote(t)
    if (note && this.allowed(note.user)) {
      this.host.engine().decide(t.id,{evalId:candidate.evalId,kind:'accept',title:'本次任务反馈',name:'activity-feedback',
        scope:'Read this task’s explicit note and pending occurrence. Offer a feasible substitute through along_feedback_alternative if useful. Otherwise report ready quietly.',
        reason:'Authenticated task feedback about the current pending occurrence',note:t.text})
      return true
    }
    const d=this.bound(t)
    if (!d || d.result || t.meta.event_type === 'along.health_summary_updated') return false
    this.host.engine().decide(t.id, {
      evalId: candidate.evalId,
      kind: 'accept',
      title: d.memoryReview?'按最新偏好复核待办':d.sourceReview?'来源就绪后续评':d.repair?'任务触发修复':d.due ? '到期任务复查' : d.dailyReview?'每日健康计划复评':'健康变化跟进',
      name: d.memoryReview?'memory-plan-review':d.sourceReview?'source-goal-review':d.repair?'task-trigger-review':d.due ? 'scheduled-task-review' : d.dailyReview?'daily-health-planning':'health-followup',
      scope: d.memoryReview?'Review only the bound existing tasks. Reuse original authority, keep silently or minimally adjust a delegated clock.':d.sourceReview?'Review this goal against current accepted source capability metadata. Preserve original human tasks and unrelated typed fields; create only useful separate typed Agent steps or honest need_data. Never read private data, change goals, post chat or execute tasks in this review.':d.repair?'Inspect and repair only this existing task trigger/plan through validated ChangeSets; preserve goal, other tasks, content, status and existing clock. Read original evidence and finish with persisted postconditions. No user chat or execution notification.':d.due ? 'Review the single bound due task under the current user mandate. Never change the goal.' :
        'Evaluate the bound existing goal against current aggregate health data; update user tasks through validated Along tools or keep. Never create, rewrite or archive the goal.',
      reason: d.memoryReview?'A governed memory changed or expired.':d.sourceReview?'Host-verified new-capability bootstrap for an existing goal':d.repair?'Persisted private task-trigger maintenance request with real same-goal user evidence':d.due ? 'Host-verified scheduled task for an allowed paired user' : 'Host-verified health change for an allowed paired user',
      note: t.text
    })
    return true
  }
  forTicket(ticketId: string): HealthDispatch | undefined {
    const ticket = this.host.repo.tickets.get(ticketId),
      t = ticket && this.host.repo.triggers.get(ticket.origin.triggerId)
    return (ticket?.mandate.basis.via==='memory_review'||ticket?.mandate.basis.via==='source_review'||ticket?.mandate.basis.via==='task_trigger_review'||ticket?.mandate.basis.via === 'health' || ticket?.mandate.basis.via === 'task_due') && t ? this.bound(t) : undefined
  }
  tick(): void {
    if (this.host.closing() || this.host.paused()) return
    const { store, repo } = this.host
    const now = new Date().toISOString()
    store.atomic(()=>{
      for (const user of new Set([...store.links.users(),...store.occurrences.dueUsers(now)])) store.refreshOccurrenceDeadlines(user,now)
      this.activation.prepare(now);reconcileSourceGoalReviews(store);store.memoryReviews.prepare(now)
      for (const row of store.occurrences.dueReminders(now)) {
        const userId=String(row.user_id),goalId=String(row.goal_id),taskId=String(row.task_id)
        if (!this.allowed(userId)) continue
        const eventId='reminder_'+createHash('sha256').update(JSON.stringify([row.id,row.due_at])).digest('hex').slice(0,40)
        store.appendSync({userId,goalId,taskId,kind:'task_updated',payload:{task_id:taskId,goal_id:goalId,occurrence_id:row.id,
          notification:{event_id:eventId,kind:'reminder_due',revision:row.revision,scheduled_at:row.due_at,occurrence_id:row.id}}})
      }
    })
    for (const { userId, goalId, due } of store.health.recentUnnotifiedTasks(now)) {
      if (!this.allowed(userId)) continue
      const task=store.getTask(userId,due.taskId)
      if(!task||task.occurrence?.reminderRepeat||!this.activation.allowDue(task)||!this.activation.notifyBefore(task))continue
      if(task.occurrence && (task.occurrence.result!=='pending' ||
          task.occurrence.arrangement.confirm_until && task.occurrence.arrangement.confirm_until<=now))continue
      store.atomic(() => {
        if (!store.health.claimDueNotice(due.taskId, due.dueAt)) return
        const eventId = 'reminder_' + createHash('sha256')
          .update(JSON.stringify([userId, goalId, due.taskId, Date.parse(due.dueAt)])).digest('hex').slice(0,40)
        store.appendSync({ userId, goalId, taskId:due.taskId, kind:'task_updated',
          payload:{ task_id:due.taskId, goal_id:goalId, revision:due.revision, status:'open',
            notification:{event_id:eventId,kind:'reminder_due',revision:due.revision,scheduled_at:due.dueAt,
              ...(task.occurrence?{occurrence_id:task.occurrence.id}:{})} } })
      })
    }
    // A crash after business completion but before the Worker's final report must not hold this goal forever.
    for (const ticket of repo.tickets.list()) {
      if (ticket.ended) continue
      const completed = this.forTicket(ticket.id),
        last = latestAssignment(ticket)
      if (
        completed?.result &&
        this.allowed(completed.userId) &&
        last?.report &&
        ['waiting', 'failed', 'blocked'].includes(last.report.state) &&
        !(last.deliveredAt && last.deliveredAt > last.report.at) &&
        Date.now() - Date.parse(last.report.at) > 60_000
      ) {
        this.host.engine().report(ticket.id, { state: 'ready', summary: completed.result.reason, question: null })
      }
    }
    // The immutable row is an outbox across the Along/DSH database boundary.
    // reserve before async admission creates a ticket/work link, so sibling recoveries cannot race.
    const submittedGoals=new Set<string>()
    for (const d of store.health.pending()) {
      if(d.memoryReview&&store.memoryReviews.standby)continue
      if (!this.allowed(d.userId)) continue
      if(!this.activation.capabilityAvailable(d))continue
      const trigger = this.trigger(d)
      const decisionId = repo.triggers.disposition(trigger.id)?.decisionId
      if (trigger.meta.event_type === 'along.health_summary_updated' && decisionId &&
        this.settleObservation(d, repo.decisions.get(decisionId))) continue
      const ticket = repo.tickets.list().find((t) => t.origin.triggerId === trigger.id)
      if (!ticket && trigger.meta.event_type === 'along.health_summary_updated' && !this.routingCurrent(d)) {
        const engine = this.host.engine()
        const evalId = engine.candidate(trigger.id)?.evalId
        if (evalId) engine.decide(trigger.id, { evalId, kind: 'ignore', reason: 'Health candidate was superseded' })
        store.atomic(() => store.health.settleRouting(d, 'router_unavailable', [], 'Health candidate was superseded'))
        continue
      }
      if(d.sourceReview?.capabilities.includes('trading_history')) {
        if(!d.sourceReview.legacyTasks.length&&sourceReviewHistoryAlreadyPlanned(store,d)) {
          store.health.retireSourceReview(d.eventId)
          if(ticket&&!ticket.ended)this.host.engine().report(ticket.id,{state:'dropped',summary:'A direct planner already persisted this history subscription; the metadata bootstrap is no longer needed.'})
          continue
        }
        if(this.directPlanningActive(d.userId,d.goalId))continue
      }
      if (!this.current(d)) {
        if (ticket && !ticket.ended && latestAssignment(ticket) && latestAssignment(ticket)!.state !== 'ended') this.host.engine().report(ticket.id, { state: 'dropped', summary: 'Superseded scheduled task.' })
        if(d.memoryReview)store.atomic(()=>store.memoryReviews.retire(d));else if(d.sourceReview)store.health.retireSourceReview(d.eventId);else if(d.repair)store.health.retireRepair(d.eventId);else if(d.due)store.health.retireDue(d.eventId)
        continue
      }
      if (ticket) {
        // A persisted private read is Host work, not another model turn. Construct its exact
        // occurrence scope directly; taskContext would falsely mark a Worker context as read.
        const occurrence=d.due&&this.activation.occurrence(d)
        const continuation=d.due&&occurrence&&store.sources.readContinuation({userId:d.userId,goalId:d.goalId,taskId:d.due.taskId,
          taskRevision:d.due.revision,inputVersion:d.inputVersion,ticketId:ticket.id,executionKey:occurrence.id})
        if(continuation==='waiting')continue
        const last = latestAssignment(ticket)
        if(continuation&&!ticket.ended&&!ticket.delivery&&!ticket.attention&&last?.state==='running'&&last.report?.state==='waiting'
          &&!(last.deliveredAt&&last.deliveredAt>last.report.at)) {
          if(this.host.engine().noteOnce(ticket.id,continuation.receiptKey,
            'The authorized source read is ready. Call along_source_read again for this occurrence and finish with its verified result.'))continue
          if(ticket.undelivered.length)continue
        }
        if (d.due && (last?.report?.state==='failed'||last?.report?.state==='blocked'))
          store.atomic(()=>store.issues.observe(store,d.userId,d.due!.taskId,d.eventId,ticket.id,last.report!.at,last.report!.state as 'failed'|'blocked'))
        const retryFrom = ticket.delivery?.at ?? last?.report?.at ?? last?.endedAt
        if (
          !ticket.ended &&
          d.inputVersion === store.inputVersion(d.goalId) &&
          retryFrom &&
          Date.now() - Date.parse(retryFrom) > 60_000
        ) {
          if (canRetry(ticket)) this.host.engine().retryTicket(ticket.id)
          else if (last?.report?.state === 'waiting' && !(last.deliveredAt && last.deliveredAt > last.report.at)) {
            this.host.engine().report(ticket.id, {
              state: 'failed',
              summary: 'The health worker became idle without a durable follow-up result; retry after backoff.'
            })
          }
        }
        continue
      } // Never reopen an ended/stopped ticket; a subsequent changed input gets a new dispatch.
      // An obsolete audited row must not reserve this goal ahead of a current recovery.
      if(!this.current(d))continue
      if (store.getGoal(d.userId, d.goalId)?.status !== 'active') continue
      // Persisted recoveries queue behind actual planning/work and behind a sibling just admitted this pump.
      if(submittedGoals.has(d.goalId)||this.directPlanningActive(d.userId,d.goalId))continue
      if(store.workLinksForGoal(d.goalId).some(link=>{
        const other=repo.tickets.get(link.ticketId)
        if(!other||other.ended)return false
        const review=this.forTicket(other.id)
        if(review&&(review.result||!this.current(review)))return false
        const assignment=latestAssignment(other),report=assignment?.report
        return !report||!['waiting','blocked','failed'].includes(report.state)||!!(assignment?.deliveredAt&&assignment.deliveredAt>report.at)
      }))continue
      const t = this.trigger(d),
        saved = repo.triggers.get(t.id)
      this.host.engine().receive(t)
      submittedGoals.add(d.goalId)
      if (saved) {
        const thread = repo.threads.get(`along:${t.threads[0]!.id}`)
        if (!thread?.evaluating && !thread?.pending.includes(t.id)) this.host.engine().reevaluate(t.id)
      }
    }
    const busy = (goalId: string, version: number): boolean => {
      const active = store.workLinksForGoal(goalId).some(link => {
        const ticket = repo.tickets.get(link.ticketId)
        if (!ticket || ticket.ended) return false
        const review = this.forTicket(ticket.id)
        if (review&&(review.result||!this.current(review)))return false
        const assignment = latestAssignment(ticket), report = assignment?.report
        // A settled question can wait while a new fact or clock tick gets its own work.
        return !report || !['waiting', 'blocked', 'failed'].includes(report.state)
          || !!(assignment?.deliveredAt && assignment.deliveredAt > report.at)
      })
      return active || store.health.pending().some(d => d.goalId === goalId && d.inputVersion === version && this.current(d)
        && !repo.tickets.list().some(t => t.origin.triggerId === this.trigger(d).id))
    }
    for (const { userId, goalId, due } of store.health.dueTasks(now)) {
      const version = store.inputVersion(goalId)
      if (!this.allowed(userId) || busy(goalId, version)) continue
      const task=store.getTask(userId,due.taskId)
      if(!task||!this.activation.allowDue(task))continue
      const snapshot = this.dueSummaries(userId, goalId, due.dueAt)
      const d = store.atomic(() => {
        const dispatched=store.health.dispatchDue(userId, goalId, version, due, snapshot)
        this.activation.bind(dispatched)
        return dispatched
      })
      this.host.engine().receive(this.trigger(d))
    }
    for (const userId of store.health.users()) {
      if (!this.allowed(userId)) continue
      const observed = store
        .latestHealthSummaries(userId)
        .filter((s) => s.adapter === 'known' && s.summarizerVersion === 'along-health-v1')
      const summaries=observed.filter(s=>healthSummaryIsCurrent(s))
      // Pagination is intentional: no implicit first-200-goals limit.
      let cursor: string | undefined
      do {
        const page = store.listGoals(userId, { limit: 200, cursor })
        cursor = page.nextCursor
        for (const goal of page.items) {
          if (goal.domain === 'finance' || goal.status !== 'active') continue
          const version = store.inputVersion(goal.id)
          if (busy(goal.id, version)) continue
          const state = store.health.state(goal.id)
          const savedClock=store.health.reviewSchedule(goal.id),observedZone=healthTimezone(observed)
          const timezoneChanged=savedClock?.inputVersion===version&&observedZone!==undefined&&savedClock.timezone!==observedZone
          const revision = store.currentGoalRevision(goal.id)
          const metric = revision?.metric
          const watched: readonly string[] = state?.inputVersion === version ? state.types : HEALTH_SUMMARY_TYPES
          if (revision && state?.inputVersion === version) {
            for (const current of summaries.filter(row => watched.includes(row.type))) {
              const progress = verifiedHealthProgress(metric,revision.title,current,state.baseline.find(row=>row.type===current.type),Date.now())
              if (progress && !(current.type==='steps' && store.showsStepsInTasks(userId,goal.id,progress.validUntil!)) &&
                  !store.progressDuplicatesTask(userId,goal.id,progress.text)) store.recordGoalProgress(userId,goal.id,progress)
            }
          }
          const unchanged = (
            state?.inputVersion === version &&
            !timezoneChanged &&
            !summaries.some((s) => !state.seenTypes.includes(s.type)) &&
            !summaries.some(
              (s) =>
                watched.includes(s.type) &&
                observationChanged(s, state.baseline.find(b => b.type === s.type), metric)
            )
          )
          if(unchanged) {
            if(!state.types.length&&!store.health.reviewSchedule(goal.id))continue
            store.health.ensureReviewSchedule(goal.id)
            const schedule=store.health.reviewSchedule(goal.id),zone=healthTimezone(state.types.length?observed.filter(row=>watched.includes(row.type)):observed)
            if(!schedule||schedule.inputVersion!==version||schedule.timezone!==zone||Date.parse(schedule.nextAt)>Date.now())continue
            const d=store.health.dispatchDaily(userId,goal.id,version,summaries,{timezone:schedule.timezone,
              localDate:healthLocalDate(Date.now(),schedule.timezone),scheduledAt:schedule.nextAt})
            const t=this.trigger(d)
            if(!d.result&&!repo.triggers.get(t.id))this.host.engine().receive(t)
            continue
          }
          if(!summaries.length)continue
          // All current values travel in one bounded snapshot; later arrivals wait for the next work.
          const d = store.health.dispatch(userId, goal.id, version, summaries)
          const t = this.trigger(d)
          if (!d.result && !repo.triggers.get(t.id)) this.host.engine().receive(t)
        }
      } while (cursor)
    }
  }
  private dueSummaries(userId: string, goalId: string, dueAt: string): HealthSummaryRow[] {
    const store = this.host.store, goal = store.getGoal(userId, goalId)
    if (!goal || goal.domain === 'finance') return []
    const state = store.health.state(goalId)
    const metric = store.currentGoalRevision(goalId)?.metric as {type?: string} | undefined
    const watched = state?.inputVersion === store.inputVersion(goalId) ? state.types :
      goal.domain === 'health' && metric?.type ? [metric.type] : []
    if (!watched.length) return []
    return store.latestHealthSummaries(userId).filter(s => watched.includes(s.type) && s.adapter === 'known'
      && s.summarizerVersion === 'along-health-v1' && healthSummaryIsCurrent(s) && Date.parse(s.metricVersion) >= Date.parse(dueAt))
  }
  assertActive(ticketId: string): void {
    const feedbackTicket=this.host.repo.tickets.get(ticketId)
    if (feedbackTicket?.mandate.basis.via==='feedback_review') {
      const trigger=this.host.repo.triggers.get(feedbackTicket.origin.triggerId)
      if (feedbackTicket.ended || this.host.paused() || this.host.closing() || !this.allowed(feedbackTicket.mandate.actor.id) ||
          !trigger || !this.host.store.feedbackAlternatives.boundNote(trigger)) throw Error('task feedback is no longer current')
      return
    }
    const d = this.forTicket(ticketId)
    if(feedbackTicket?.mandate.basis.via==='memory_review'&&!d?.memoryReview)throw Error('memory_review_unavailable')
    if (!d) return
    const ticket = this.host.repo.tickets.get(ticketId)
    if (
      !ticket ||
      ticket.ended ||
      (d.repair||d.sourceReview||d.memoryReview)&&!this.current(d)||
      !this.allowed(d.userId) ||
      this.host.paused() ||
      this.host.closing() ||
      this.host.store.getGoal(d.userId, d.goalId)?.status !== 'active'
    )
      throw new Error('health capability unavailable')
  }
  /** Host-owned context for a single automatic task. A UI timestamp or model-selected id grants no execution scope. */
  taskContext(ticketId:string) {
    this.assertActive(ticketId)
    const d=this.forTicket(ticketId)
    if(!d?.due)throw new Error('no task execution is bound to this planning work; persist triggers, read them back, reply and report ready so the Host can dispatch the occurrence separately')
    if(!d.result&&!this.current(d))throw new Error('task input or trigger was superseded')
    const task=this.host.store.assertTaskOwner(d.userId,d.due.taskId)
    const observed=this.read(ticketId,this.host.store.latestHealthSummaries(d.userId))
    return {task,dispatch:d,definition:this.activation.definition(d),occurrence:this.activation.occurrence(d),observed}
  }
  /** Scope consumed by the deterministic journal, never selected or widened by the model. */
  calculationScope(ticketId:string):CalculationScope {
    const {task,dispatch,definition,occurrence}=this.taskContext(ticketId)
    if(definition?.definition.actor!=='agent'||definition.definition.capability!=='calculation'||dispatch.result)
      throw new Error('calculation requires an active host-bound calculation task')
    return {userId:dispatch.userId,goalId:dispatch.goalId,taskId:task.id,taskRevision:dispatch.due!.revision,
      taskContent:this.host.store.taskRevisionContent(dispatch.userId,task.id,dispatch.due!.revision)!,
      inputVersion:dispatch.inputVersion,ticketId,executionKey:occurrence?.id??dispatch.eventId}
  }
  sourceScope(ticketId:string) {
    const {task,dispatch,definition,occurrence}=this.taskContext(ticketId)
    if(definition?.definition.actor!=='agent'||dispatch.result||!occurrence)throw new Error('source reads require an active host-bound Agent task')
    return {userId:dispatch.userId,goalId:dispatch.goalId,taskId:task.id,taskRevision:dispatch.due!.revision,
      inputVersion:dispatch.inputVersion,ticketId,executionKey:occurrence.id}
  }
  read(ticketId: string, summaries: HealthSummaryRow[]) {
    const d = this.forTicket(ticketId)
    const mandate=d?.due?this.host.store.health.daily(d.due.taskId):undefined
    const eligible = d?.due ? this.dueSummaries(d.userId, d.goalId, d.due.dueAt).filter(s => summaries.some(row => row.id === s.id))
      :d?.dailyReview?summaries.filter(row=>healthSummaryIsCurrent(row)):summaries
    if (d && !d.result) this.host.store.health.read(d.eventId, eligible)
    return { summaries: eligible, ...(d?.dailyReview?{daily_review:{...d.dailyReview,
      previous_review_at:this.host.store.health.state(d.goalId)?.updatedAt,current_observations_available:eligible.length>0,
      observation_notice:'Scheduled review of accepted facts; not evidence of a new night or phone upload. Read labelled windows and freshness before planning.'}}:{}),
      ...(!d?.due?{next_review_at:this.host.store.health.reviewSchedule(d?.goalId??'')?.nextAt}:{}), ...(d?.due ? { review: { ...d.due, repeat:mandate?(mandate.weekday?'weekly':'daily'):'once',
      ...(mandate?{timezone:mandate.zone,weekday:mandate.weekday,next_occurrence_if_kept:nextDailyTime(d.due.dueAt,mandate.zone,Date.now(),mandate.wallTime,mandate.weekday)}:{}),
      daily_evidence_event_id: this.host.store.health.daily(d.due.taskId)?.weekday ? undefined : this.host.store.health.daily(d.due.taskId)?.evidence,
      reminder_plan: this.host.store.getTask(d.userId,d.due.taskId)?.reminderPlan } } : {}) }
  }
  assertReport(ticketId: string, state: string): void {
    const d = this.forTicket(ticketId)
    if(d?.memoryReview&&state==='ready'&&(!d.result||!this.current(d)))throw new Error('memory review has not been settled against current evidence')
    if(d?.sourceReview&&state==='ready'&&(!d.result||!this.current(d)))throw new Error('source review not complete: read the bound context and persist an honest review outcome first')
    if(d?.repair&&state==='ready'&&(!d.result||d.result.outcome==='ask'||!this.current(d)))throw new Error('task trigger review not complete: persist and verify the actual bound trigger/plan first')
    if (
      d &&
      ['ready', 'dropped'].includes(state) &&
      !d.result &&
      !(state === 'dropped' && !this.current(d))
    )
      throw new Error('health follow-up not complete; read health and call along_health_followup first')
  }
  private renewDaily(d: HealthDispatch, evidence: string, inherited: boolean): void {
    if (!d.due) throw new Error('daily renewal requires a bound due task')
    const store = this.host.store, due = d.due
    const task = store.assertTaskOwner(d.userId, due.taskId)
    const prior = store.health.daily(task.id)
    if (!prior && !store.health.soleTaskFromMandate(task.id, d.goalId, evidence)) throw new Error('no bound daily user mandate for this task')
    if (prior && prior.evidence !== evidence) throw new Error('daily mandate belongs to another instruction')
    const message = store.getMessage(d.userId, `msg:${d.userId}:${evidence}`)
    const supported = message && (prior?.quote && prior.action
      ? supportsRecurrence(message.text,prior.quote,prior.action,task.content,prior.weekday ? 'weekly' : 'daily',prior.weekday ?? 1,
          task.reminderPlan?.state==='scheduled'?task.reminderPlan.recurrenceSource:undefined)
      : hasDailyMandate(message.text))
    if (task.status !== 'open' || !task.scheduledAt || !message || message.role !== 'user'
      || message.direction !== 'inbound' || !message.timezone || !supported
      || !store.messageLinkedToGoal(message.id, d.goalId)) {
      if (inherited) { store.health.setDaily(task.id); return }
      throw new Error('no bound daily user mandate')
    }
    const wallTime = task.scheduledAt !== due.dueAt ? task.scheduledAt : prior?.wallTime ?? due.dueAt
    const next = nextDailyTime(due.dueAt, message.timezone, Date.now(), wallTime,prior?.weekday)
    store.health.setDaily(task.id, { ...prior,eventId: evidence, zone: message.timezone, wallTime })
    // Respect a different future time explicitly selected by this review.
    if (Date.parse(task.scheduledAt) > Date.now()) return
    const revision = store.appendTaskRevision({ taskId: task.id, userId: d.userId, scheduledAt: next, originEventId: d.eventId })
    store.health.recordRenewal(d.eventId, revision)
    store.appendSync({ userId: d.userId, kind: 'task_updated', goalId: d.goalId, taskId: task.id,
      payload: { task_id: task.id, goal_id: d.goalId, status: task.status, revision } })
  }
  tools(ticketId: string,memoryService?:MemoryService) {
    const memory=this.forTicket(ticketId)?.memoryReview
    if(memory){
      const run=<T>(action:(d:HealthDispatch)=>T)=>{this.assertActive(ticketId);return this.host.store.atomic(()=>action(this.forTicket(ticketId)!))}
      return [
        alongTool({name:'along_memory_review_context',description:'Read pending task ids and current applicable governed facts. Check the original instructions and obtain memory evidence IDs through the scoped read tools before a write.',schema:z.object({}).strict(),execute:async()=>run(d=>this.host.store.memoryReviews.context(d,ticketId,memoryService))}),
        alongTool({name:'along_memory_review_finish',description:'Seal a quiet keep, a verified minimum schedule change, or need_data. Records internal review only.',schema:MEMORY_REVIEW_FINISH,execute:async args=>run(d=>this.host.store.memoryReviews.finish(d,args))}),
      ]
    }
    if(this.forTicket(ticketId)?.sourceReview)return [
      alongTool({name:'along_source_review_context',description:'Read this existing goal, original tasks/conversation and accepted source capability coverage. Follow remaining conversation/task pages. Ready metadata is not private data. Only the declared legacy trigger fields or useful separate Agent tasks may change; no chat, execution or source write.',schema:z.object({}).strict(),execute:async()=>{this.assertActive(ticketId);const d=this.forTicket(ticketId);if(!d?.sourceReview)throw new Error('source review unavailable');return this.host.store.atomic(()=>sourceReviewContext(this.host.store,d))}}),
      alongTool({name:'along_source_review_finish',description:'Seal this background planning review with keep/revise/need_data after current-state read-back. need_data names missing facts/capabilities and settles only this review, never the actual goal/task. No health baseline, message, notification or execution count is written.',schema:SOURCE_REVIEW_FINISH,execute:async args=>{this.assertActive(ticketId);const d=this.forTicket(ticketId);if(!d?.sourceReview)throw new Error('source review unavailable');return this.host.store.atomic(()=>finishSourceReview(this.host.store,d,args))}}),
    ]
    if(this.forTicket(ticketId)?.repair)return [
      alongTool({name:'along_task_review_context',description:'Read the current bound goal, task, original accepted user evidence and conversation for this private background repair. This is not a new user input, due occurrence or health observation. Existing content, status and scheduled clock are immutable. The returned scope grants only this task trigger/plan repair.',schema:z.object({}).strict(),execute:async()=>{this.assertActive(ticketId);const d=this.forTicket(ticketId);if(!d?.repair)throw new TaskReviewError('task_review_unavailable');return this.host.store.atomic(()=>taskReviewContext(this.host.store,d))}}),
      alongTool({name:'along_task_review_finish',description:'Finish the private trigger/plan repair only after actual validated ChangeSet persistence and read-back. Supply the exact expected trigger and cadence to verify them. Waiting is not ready. This tool never creates chat, notifications, execution history or health baselines.',schema:TASK_REVIEW_FINISH,execute:async args=>{this.assertActive(ticketId);const d=this.forTicket(ticketId);if(!d?.repair)throw new TaskReviewError('task_review_unavailable');return this.host.store.atomic(()=>finishTaskReview(this.host.store,d,args))}}),
    ]
    return [
      alongTool({
        name: 'along_health_followup',
        description:
          'Finish the bound automatic health evaluation. types lists health types actually relevant to this goal (empty for unrelated). keep changes nothing; update requires an applied task ChangeSet; ask records missing information in the background without adding personal chat or a notification. It does not prove the user task completed. Use existing report states honestly; do not require a human action for routine missing observations. Read along_health_read first. Ordinary keep is silent. Identity, goal and evaluated snapshot are host-bound.',
        schema: z
          .object({
            outcome: z.enum(['keep', 'update', 'ask']),
            renew_daily_from_event: z.string().min(1).max(96).optional().describe('Due task only: original user event explicitly delegating this daily schedule. Already bound daily mandates continue automatically. Omit for one-off tasks.'),
            types: z.array(z.enum(HEALTH_SUMMARY_TYPES)).max(7),
            reason: z.string().trim().min(1).max(800),
            text: z.string().trim().min(1).max(MAX_TASK_RESULT_TEXT).refine(wellFormedProductText,'Task result contains an incomplete Unicode surrogate').optional(),
            next_review_at:z.string().max(64).optional().describe('Automatic review only: future next-local-day planning review within 48 hours in trusted observation timezone. With types:[] it requires an applied relevant goal plan or continuation of its current review schedule. Reconsideration only, not a notification or new observation.'),
            presentation:ResultPresentationSchema.optional().describe('Actual due task result only: concise product title/summary/actions with complete optional sections. No tool traces or unverified numbers/sources; does not change task or notification authority.'),
            source_request_id:z.string().min(1).max(128).optional().describe('Typed Agent research only: this occurrence’s actual ready trading_history request_id. Publishes Host-rendered facts plus qualitative text without fabricating web citations; fresh scoped read is rechecked at finish.'),
            proposals:z.array(PROPOSAL).min(1).max(4).optional().describe('Actionable choices backed by this research result. Bind a route to its owned occurrence and put additional actions such as booking in separate create proposals. Omit for information only.'),
            recommendation: RECOMMENDATION_INPUT.optional().describe('Due research task only: structured result grounded in this ticket’s actual web source ids and exact quotes. Read the research skill.'),
            calculation_receipt:z.string().min(1).max(96).optional().describe('Calculation task only: the receipt_id returned by the registered along_calculate tool in this exact occurrence.')
          })
          .strict(),
        execute: async (args) =>
          this.host.store.atomic(() => {
            const d = this.forTicket(ticketId),
              ticket = this.host.repo.tickets.get(ticketId),
              store = this.host.store
            if (!d || !ticket || ticket.ended || this.host.paused() || this.host.closing() || !this.allowed(d.userId))
              throw new Error('health capability unavailable')
            if (d.result) {
              if (!isDeepStrictEqual(d.result, args)) throw new Error('follow-up already finished differently')
              return { status: 'recorded', reused: true, ...(d.result.outcome==='ask'?{audience:'background',delivery:'background_only'}:{}) }
            }
            if (!d.readSnapshot) throw new Error('read along_health_read before finishing')
            if((!d.due||args.outcome==='ask')&&args.text&&args.text.length>1200)throw new Error('complete long result text requires a verified task result; health notes and questions remain bounded')
            if(args.presentation&&(!d.due||!args.text||args.outcome==='ask'))throw new Error('result presentation requires a bound due task result and complete text')
            if(args.recommendation&&(!d.due||!args.text))throw new Error('recommendation requires a bound due task and user-facing text')
            if (!this.current(d))
              return { status: 'conflicted', reason: 'conflicted_input' }
            const definition=this.activation.definition(d)?.definition
            if(definition?.actor==='agent'&&definition.capability==='research'&&args.outcome!=='ask'&&
              (definition.conditions?.some(c=>(c.kind==='source_ready'||c.kind==='source_updated')&&c.capability==='trading_history')||
                store.sources.hasRead(this.sourceScope(ticketId),'trading_history'))&&!args.source_request_id)
              throw new Error('history-dependent research requires its actual fresh source_request_id; public citations cannot replace the private read')
            const historyRead=args.source_request_id?store.sources.getRead(this.sourceScope(ticketId),args.source_request_id):undefined
            if(args.source_request_id&&(definition?.actor!=='agent'||definition.capability!=='research'||args.outcome==='ask'||
              args.recommendation||args.calculation_receipt||!args.text||historyRead?.state!=='ready'||historyRead.capability!=='trading_history'||!historyRead.data))
              throw new Error('history result requires this typed Agent research occurrence’s fresh authorized history read and qualitative text')
            const historyReport=historyRead?.data?OKXHistoryReportSchema.parse(historyRead.data):undefined
            const calculation=args.calculation_receipt?store.calculations.get(this.calculationScope(ticketId),args.calculation_receipt):undefined
            if(args.calculation_receipt&&!calculation)throw new Error('calculation receipt is not bound to this task occurrence')
            const privateCalculation=!!calculation&&(store.calculationEvidence.has(calculation.id)||store.sources.hasRead(this.sourceScope(ticketId)))
            if(calculation&&(privateCalculation||definition?.conditions?.some(c=>c.kind==='source_ready'||c.kind==='source_updated')))
              store.calculationEvidence.assertCurrent(this.sourceScope(ticketId),calculation.id,calculation.calculation.input.quantities)
            if(definition?.actor==='agent'&&args.outcome!=='ask') {
              if(definition.capability==='calculation'&&!calculation)throw new Error('calculation task requires its actual persisted tool receipt')
              if(definition.capability==='research'&&!args.recommendation&&!historyReport)throw new Error('research task requires a structured sourced result')
              if(definition.capability==='reminder'&&!args.text)throw new Error('reminder execution requires its user-facing notification text')
            }
            const link = store.getWorkLink(ticketId),
              applied = link && store.changeSetsByWork(link.workId).some((c) => c.status === 'applied')
            if ((args.outcome === 'update') !== !!applied) throw new Error('outcome must match applied changes')
            if (args.outcome === 'ask' && !args.text) throw new Error('ask requires a concrete question')
            const dailyEvidence = args.renew_daily_from_event ?? (d.due && store.health.daily(d.due.taskId)?.evidence)
            if (dailyEvidence) this.renewDaily(d, dailyEvidence, !args.renew_daily_from_event)
            const originalContent=d.due?store.taskRevisionContent(d.userId,d.due.taskId,d.due.revision):undefined
            const hiking=hikingIntent(originalContent??'') || args.proposals?.some(proposal=>{
              if (proposal.kind==='create') return hikingIntent(proposal.arrangement.title)
              const destination=store.getTask(d.userId,proposal.task_id)
              return destination?.goalId===d.goalId && hikingIntent(destination.content)
            })
            const researched=args.recommendation?recommendation(store.research,{userId:d.userId,goalId:d.goalId,ticketId,
              ...(hiking?{requiredKind:'hiking' as const}:{})},args.recommendation):undefined
            let structured=researched
            if(args.proposals) {
              if (!structured || !d.due || args.outcome==='ask' || definition?.actor!=='agent' || definition.capability!=='research') throw Error('proposal_requires_verified_research')
              const evidence=structured
              const declined=args.proposals.map(proposal=>store.suggestions.publish(store,d.userId,d.goalId,d.due!.taskId,'followup_'+d.eventId,evidence,proposal))
              structured=actionableRecommendation(evidence,declined)
            }
            if(args.text&&args.text.length>1200&&!structured&&!calculation&&!historyReport)throw new Error('long task result text requires actual verified research or calculation evidence; reminder text remains bounded')
            if(definition?.actor==='agent'&&definition.capability==='research'&&args.outcome!=='ask'&&!structured?.sources.length&&!historyReport)
              throw new Error('research execution requires actual verified sources; report failed or blocked, not completion')
            const resultText=calculation?calculationResultText(calculation.calculation,privateCalculation):historyReport?okxHistoryResultText(historyReport,args.text!):args.text
            const completeResultText=resultText?recommendationText(structured,structured && structured!==researched?structured.summary:resultText):undefined
            if(completeResultText&&completeResultText.length>MAX_TASK_RESULT_TEXT)throw new Error('Complete verified task result exceeds 16000 characters; reduce qualitative explanation while preserving verified facts')
            const presentation=d.due&&resultText&&args.outcome!=='ask'
              ?structured?recommendationPresentation(structured):calculation||historyReport?textPresentation(resultText):args.presentation??textPresentation(resultText)
              :undefined
            const priorSources=JSON.stringify(store.goalDataSources(d.userId,d.goalId))
            if (d.due && args.outcome!=='ask') {
              const at=new Date().toISOString()
              if (researched) store.issues.researchResult(store,d.userId,d.goalId,d.due.taskId,d.eventId,researched,at)
              else if (historyReport||calculation) store.issues.recovered(store,d.userId,d.goalId,d.due.taskId,at)
            }
            store.health.finish(d, args)
            this.activation.settle(d,args.outcome==='ask'?'waiting':calculation?'calculated':historyReport?'agent_researched':structured?(definition?.actor==='agent'&&definition.capability==='research'?'agent_researched':'researched'):'notification_queued')
            if(definition?.actor==='agent'&&args.outcome==='ask') {
              const task=store.assertTaskOwner(d.userId,d.due!.taskId)
              store.triggers.put(task,{kind:'waiting',actor:'agent',capability:definition.capability,conditions:definition.conditions,
                resume:'user_input',reason:args.text!.slice(0,240)},d.inputVersion)
            }
            if(definition?.actor==='agent'&&(calculation||structured||historyReport)&&args.outcome!=='ask'
              &&!(definition.kind==='event'&&definition.repeat==='on_change')&&!store.health.daily(d.due!.taskId)) {
              const task=store.assertTaskOwner(d.userId,d.due!.taskId)
              const revision=store.appendTaskRevision({taskId:task.id,userId:d.userId,status:'done',originEventId:d.eventId})
              store.appendSync({userId:d.userId,goalId:d.goalId,taskId:task.id,kind:'task_updated',payload:{task_id:task.id,goal_id:d.goalId,revision,status:'done'}})
            }
            const currentTask=d.due?store.getTask(d.userId,d.due.taskId):undefined
            const notice=args.outcome==='ask'?undefined:structured?recommendationNotice(structured,currentTask,originalContent,definition?.actor==='agent'&&definition.capability==='research'):'task_result'
            if(priorSources!==JSON.stringify(store.goalDataSources(d.userId,d.goalId))) {
              store.appendSync({userId:d.userId,goalId:d.goalId,kind:'goal_updated',payload:{}})
            }
            if ((args.outcome !== 'keep'||structured||calculation||historyReport||definition?.actor==='agent'&&definition.capability==='reminder') && resultText) {
              const eventId = `followup_${d.eventId}`,
                message = store.appendMessage({
                  userId: d.userId,
                  eventId,
                  role: 'assistant',
                  direction: 'outbound',
                  audience: 'background',
                  text: d.due?legacyTaskResultPreview(completeResultText!):completeResultText!
                })
              store.linkMessageToGoals(message.id, [d.goalId], 'derived')
              store.appendSync({
                userId: d.userId,
                kind: 'message',
                goalId: d.goalId,
                taskId: d.due?.taskId,
                messageId: message.id,
                payload: { message_id: message.id, text: message.text, ...(d.due?{task_execution_revision:d.due.revision}:{}), ...(structured?{recommendation:structured}:{}),
                  ...(presentation?{result_presentation:presentation}:{}),
                  ...(d.due?{result_text:completeResultText}:{}),
                  ...(calculation?{calculation_receipt_id:calculation.id}:{}),
                  ...(notice?{notification: {
                  event_id: eventId, kind:notice, revision: currentTask?.currentRevision ?? d.inputVersion
                }}:{}) }
              })
            }
            return { status: 'recorded', reused: false, ...(args.outcome==='ask'?{audience:'background',delivery:'background_only'}:{}) }
          })
      })
    ]
  }
}
