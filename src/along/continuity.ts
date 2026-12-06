/** Durable execution/result projections; no model-reported completion and no timeout-derived failure. */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { canRetry, latestAssignment, type Ticket } from '../core/index.ts'
import type { AlongStore } from './store.ts'
import { taskExecution } from './task-execution.ts'

/** Fixed transport-safe failures; internal runtime diagnostics never reach the paired client. */
export class ContinuityError extends Error {
  constructor(readonly status:number,readonly code:string) { super(code) }
}
export interface ContinuityRuntime {
  routing?(userId:string,eventId:string):{state:'queued'|'evaluating'|'unavailable'|'declined'|'filtered';at:string;revision:string;canResume:boolean}|undefined
  reevaluate?(userId:string,eventId:string):void
  tickets(userId:string):Ticket[]
  permitted(ticket:Ticket):boolean
  retry(ticketId:string):void
  continue(ticketId:string,key:string,text:string):boolean
  resume(ticketId:string,triggerId:string):void
}
export interface RequestState {
  event_id:string;conversation_id:string;goal_id?:string
  state:'queued'|'running'|'waiting'|'needs_input'|'recoverable'|'answered'|'superseded'|'stopped'
  reason_code:string;can_resume:boolean;revision:string;updated_at:string
}
export interface ResultState {
  result_id:string;result_revision:string;goal_id:string;task_id:string;occurrence_id?:string
  event_id?:string;calculation_receipt_id?:string;created_at:string;seen:boolean
  /** The `sync_outbox.seq` of the publication this revision was read from — the same cursor the phone
   *  receives as `item.seq`. Clients bind an on-screen body to a revision only when these agree. */
  publication_seq:number
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const missing=():never=>{throw new ContinuityError(404,'not_found')}
const object=(value:unknown):Record<string,unknown>|undefined=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined

/** The existing business transaction owns these narrowly namespaced metadata writes. */
export class AlongContinuity {
  constructor(private readonly store:AlongStore,private readonly db:DatabaseSync) {}
  private get(key:string):string|undefined {
    const row=this.db.prepare('SELECT value FROM meta WHERE key=?').get('continuity:'+key)
    return row?String(row.value):undefined
  }
  private put(key:string,value:string):void {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('continuity:'+key,value)
  }
  private version(userId:string,version:number):void {
    if(this.store.workspace(userId).version!==version)throw new ContinuityError(409,'workspace_changed')
  }
  private request(userId:string,eventId:string,runtime?:ContinuityRuntime):{item:RequestState;ticket?:Ticket} {
    const source=this.store.getMessage(userId,`msg:${userId}:${eventId}`)
    if(!source||source.role!=='user'||source.direction!=='inbound'||source.audience!=='conversation')return missing()
    const root=this.store.conversationRoot(userId,eventId),goal=this.store.goalForEvent(userId,eventId)??this.store.conversationGoal(userId,eventId)
    const triggerId=`along:${userId}:${eventId}`
    const candidates=runtime?.tickets(userId).filter(t=>t.mandate.actor.source==='along'&&t.mandate.actor.id===userId&&
      (t.origin.triggerIds.includes(triggerId)||t.origin.triggerId===triggerId||t.inputs.some(i=>i.kind==='trigger'&&i.triggerId===triggerId)))??[]
    const ticket=candidates.sort((a,b)=>Number(!!a.ended)-Number(!!b.ended)||b.updatedAt.localeCompare(a.updatedAt))[0]
    const work=ticket&&this.store.getWorkLink(ticket.id)
    const scopeChanged=work?.goalId!==undefined&&goal!==undefined&&work.goalId!==goal
    const last=ticket&&latestAssignment(ticket)
    const idle=last?.idleAt&&(!last.deliveredAt||last.idleAt>=last.deliveredAt)
    const waitingReport=last?.report?.state==='waiting'&&!(last.deliveredAt&&last.deliveredAt>last.report.at)
    const sourceWait=ticket&&this.db.prepare(`SELECT 1 FROM source_state_read WHERE user_id=? AND ticket_id=?
      AND state IN ('pending','stale','unavailable') LIMIT 1`).get(userId,ticket.id)
    const answer=this.db.prepare(`SELECT received_at FROM message WHERE user_id=? AND reply_to_message_id=?
      AND role='assistant' AND direction='outbound' AND audience='conversation'
      AND NOT EXISTS(SELECT 1 FROM message_audience_audit a WHERE a.user_id=message.user_id AND a.message_id=message.id)
      ORDER BY seq DESC LIMIT 1`).get(userId,source.id)
    const delivery=this.store.getDelivery(triggerId)
    const routing=runtime?.routing?.(userId,eventId)
    const changedGoal=goal&&this.db.prepare(`SELECT 1 FROM goal_revision WHERE user_id=? AND goal_id=? AND created_at>?
      AND COALESCE(origin_event_id,'')<>? LIMIT 1`).get(userId,goal,ticket?.createdAt??source.receivedAt,eventId)
    const currentInput=this.store.isCurrentChatInput(userId,eventId,goal)
    let state:RequestState['state']='queued',reason='accepted_pending_dispatch',resume=false
    if(answer&&(!ticket?.attention||!currentInput)) {state='answered';reason='direct_reply_persisted'}
    else if(!currentInput) {state='superseded';reason='input_superseded'}
    else if(goal&&(this.store.getGoal(userId,goal)?.status!=='active'||this.store.isGoalDeleted(goal))) {state='stopped';reason='goal_inactive'}
    else if(changedGoal) {state='superseded';reason='goal_revision_changed'}
    else if(scopeChanged) {state='stopped';reason='request_scope_changed'}
    else if(ticket?.ended?.by==='human') {state='stopped';reason='user_stopped'}
    else if(ticket&&runtime&&!runtime.permitted(ticket)) {state='stopped';reason='authority_unavailable'}
    else if(ticket?.attention) {state='needs_input';reason='necessary_input_requested'}
    else if(ticket?.ended) {state='recoverable';reason='ended_without_direct_reply';resume=ticket.ended.outcome==='completed'}
    else if(ticket&&canRetry(ticket)) {state='recoverable';reason=ticket.delivery?'input_delivery_failed':'worker_reported_failure';resume=true}
    else if(last?.state==='pending') {state='queued';reason='assignment_pending'}
    else if(last&&(last.state==='ended'||idle||waitingReport||last.report?.state==='ready')) {
      state='waiting';reason=idle?'worker_turn_ended_without_reply':'worker_waiting_without_reply'
      // An explicit waiting report belongs to its dependency's existing wake-up mechanism. Only an
      // otherwise unreported/ready completed turn may get a bounded same-request continuation.
      resume=!ticket!.undelivered.length&&last.state!=='ended'&&!!idle&&!sourceWait&&
        (!last.report||last.report.origin==='executor_idle'||last.report.state==='ready')
    }
    else if(last?.state==='running') {state='running';reason='assignment_running'}
    else if(delivery?.status==='filtered') {state='stopped';reason='source_rejected'}
    else if(!ticket&&routing?.state==='evaluating') {state='queued';reason='routing_in_progress'}
    else if(!ticket&&routing?.state==='unavailable') {state='recoverable';reason='routing_unavailable';resume=routing.canResume}
    else if(!ticket&&(routing?.state==='declined'||routing?.state==='filtered')) {state='stopped';reason='routing_declined'}
    const revision=digest([eventId,goal,this.store.workspace(userId).version,ticket,answer,delivery?.status,routing,state])
    return {ticket,item:{event_id:eventId,conversation_id:root,...(goal?{goal_id:goal}:{}),state,reason_code:reason,can_resume:resume,
      revision,updated_at:answer?String(answer.received_at):ticket?.updatedAt??routing?.at??source.receivedAt}}
  }
  requests(userId:string,eventIds:string[],version:number,runtime?:ContinuityRuntime):RequestState[] {
    this.version(userId,version)
    return eventIds.map(id=>this.request(userId,id,runtime).item)
  }
  resume(userId:string,eventId:string,version:number,revision:string,runtime:ContinuityRuntime):RequestState {
    this.version(userId,version)
    const current=this.request(userId,eventId,runtime),key=`resume:${userId}:${version}:${eventId}:${revision}`
    if(this.get(key))return current.item
    if(current.item.revision!==revision)throw new ContinuityError(409,'request_changed')
    const ticket=current.ticket
    if(!current.item.can_resume)throw new ContinuityError(409,'request_not_resumable')
    if(!ticket&&runtime.reevaluate)runtime.reevaluate(userId,eventId)
    else if(!ticket)throw new ContinuityError(409,'request_not_resumable')
    else if(ticket.ended)runtime.resume(ticket.id,`along:${userId}:${eventId}`)
    else if(canRetry(ticket))runtime.retry(ticket.id)
    else runtime.continue(ticket.id,`direct-request:${eventId}:${revision}`,
      'Continue the original authorized direct request using its stored input and existing scope. Finish its missing direct reply through along_chat_reply. Do not invent a new user message, expand authority or repeat completed effects. Ask only for genuinely necessary missing input.')
    this.put(key,'consumed')
    return this.request(userId,eventId,runtime).item
  }
  /** One automatic continuation per original request, irrespective of polls, turns or restarts. */
  tick(runtime:ContinuityRuntime):void {
    // seq is allocated per user (message_user_seq), so a global ORDER BY seq lets one user's history
    // starve every other user's automatic continuation. Bound the scan per user, order globally.
    const rows=this.db.prepare(`SELECT user_id,event_id FROM (
      SELECT user_id,event_id,rowid AS rid,ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY rowid DESC) AS recent
      FROM message WHERE role='user' AND direction='inbound' AND audience='conversation'
    ) WHERE recent<=100 ORDER BY rid DESC`).all()
    for(const row of rows) {
      const user=String(row.user_id),event=String(row.event_id),version=this.store.workspace(user).version
      const key=`automatic:${user}:${version}:${event}`
      if(this.get(key))continue
      const {item}=this.request(user,event,runtime)
      if(item.state!=='waiting'||!item.can_resume)continue
      this.put(key,'consumed')
      // Persist the attempt before crossing into the orchestrator DB: a process crash cannot turn
      // startup passes into repeated model turns. A failed attempt remains explicitly resumable.
      this.resume(user,event,version,item.revision,runtime)
    }
  }
  results(userId:string,taskIds:string[],version:number,now=Date.now()):ResultState[] {
    this.version(userId,version)
    const result:ResultState[]=[]
    for(const taskId of taskIds) {
      const task=this.store.getTask(userId,taskId)
      if(!task)return missing()
      if(task.status==='cancelled'||this.store.isGoalDeleted(task.goalId)||this.store.getGoal(userId,task.goalId)?.status!=='active')continue
      for(const record of taskExecution(this.db,this.store.sources,userId,task,{latestResults:true}).records.slice(0,20)) {
        if(record.kind==='completed')continue
        const row=record.recommendationEventId?this.db.prepare(`SELECT m.event_id,m.text,o.payload,o.seq AS publication_seq FROM sync_outbox o JOIN message m ON m.id=o.message_id
          WHERE o.user_id=? AND o.goal_id=? AND o.task_id=? AND o.kind='message' AND m.user_id=o.user_id AND m.event_id=?
          ORDER BY o.seq DESC LIMIT 1`).get(userId,task.goalId,taskId,record.recommendationEventId):
          this.db.prepare(`SELECT m.event_id,m.text,o.payload,o.seq AS publication_seq FROM sync_outbox o JOIN message m ON m.id=o.message_id
          WHERE o.user_id=? AND o.goal_id=? AND o.task_id=? AND o.kind='message' AND m.user_id=o.user_id
          AND json_extract(o.payload,'$.calculation_receipt_id')=? ORDER BY o.seq DESC LIMIT 1`).get(userId,task.goalId,taskId,record.calculationReceiptId??'')
        if(!row)continue
        const payload=object(JSON.parse(String(row.payload))),recommendation=object(payload?.recommendation)
        if(recommendation&&(recommendation.status==='unavailable'||typeof recommendation.validUntil==='string'&&Date.parse(recommendation.validUntil)<=now))continue
        const resultTaskRevision=payload?.task_execution_revision??object(payload?.notification)?.revision
        if(typeof resultTaskRevision==='number'&&resultTaskRevision!==task.currentRevision)continue
        const event=String(row.event_id),dispatch=event.startsWith('followup_')?event.slice(9):event
        const occurrence=this.db.prepare(`SELECT id,task_revision,state FROM task_trigger_occurrence WHERE user_id=? AND goal_id=? AND task_id=?
          AND dispatch_event_id=? ORDER BY created_at DESC LIMIT 1`).get(userId,task.goalId,taskId,dispatch)
        if(occurrence&&(occurrence.state!=='settled'||Number(occurrence.task_revision)!==task.currentRevision))continue
        const privateRead=this.db.prepare(`SELECT r.state,r.generation,r.actual_result_revision,r.actual_result_reference,r.capability FROM source_state_read r
          WHERE r.user_id=? AND r.goal_id=? AND r.task_id=? AND (r.id=(SELECT json_extract(result,'$.source_request_id') FROM health_dispatch WHERE event_id=?)
          OR r.id=(SELECT request_id FROM task_calculation_source WHERE receipt_id=?)) LIMIT 1`)
          .get(userId,task.goalId,taskId,dispatch,record.calculationReceiptId??'')
        if(privateRead) {
          const current=this.store.sources.queryCurrent(userId,task.goalId,'okx')
          if(!current||current.state!=='ready'||privateRead.state!=='ready'||current.generation!==Number(privateRead.generation)||
            current.revision!==Number(privateRead.actual_result_revision)||current.reference!==privateRead.actual_result_reference||
            !current.capabilities.includes(String(privateRead.capability) as 'trading_history'|'trading_account_summary'))continue
        }
        // Delivery classifications/notification receipts are not a new version of the actual result.
        const revision=digest([record.id,event,String(row.text),payload?.recommendation,payload?.result_presentation,
          payload?.result_text,payload?.calculation_receipt_id,occurrence?.id??null])
        const key=`seen:${userId}:${version}:${record.id}:${revision}`
        result.push({result_id:record.id,result_revision:revision,goal_id:task.goalId,task_id:taskId,
          ...(occurrence?{occurrence_id:String(occurrence.id)}:{}),event_id:event,
          ...(record.calculationReceiptId?{calculation_receipt_id:record.calculationReceiptId}:{}),created_at:record.executedAt,seen:!!this.get(key),
          publication_seq:Number(row.publication_seq)})
      }
    }
    return result
  }
  seen(userId:string,taskId:string,resultId:string,revision:string,version:number):'seen'|'already_seen' {
    const records=this.results(userId,[taskId],version),result=records.find(r=>r.result_id===resultId)
    if(!result)return missing()
    if(result.result_revision!==revision)throw new ContinuityError(409,'result_changed')
    const key=`seen:${userId}:${version}:${resultId}:${revision}`
    if(this.get(key))return 'already_seen'
    this.put(key,new Date().toISOString());return 'seen'
  }
}
