/** Storage component owned by AlongStore: same handle, transaction owner and database lifetime. */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { GOAL_DELETED_PREFIX } from '../schema.ts'
import type { GovernedMemory, MemoryCandidate, MemoryOperation, MemorySource, MemoryStatus, UsedMemoryEvidence } from './model.ts'
import {signalMemoryChange} from './plan-review.ts'
import { validateMemoryRepair } from './repair.ts'

const hash = (value: string): string => createHash('sha256').update(value.normalize('NFKC').trim()).digest('hex')
type Row = Record<string, SQLInputValue>
const list = (value: SQLInputValue | undefined): string[] => JSON.parse(String(value)) as string[]
const stamp = (): string => new Date().toISOString()
const memoryRows = `SELECT mem.*, d.*, r.content, (SELECT value FROM meta ps WHERE ps.key='memory_planning_scope:'||mem.id) AS planning_scope FROM memory mem JOIN memory_detail d ON d.memory_id=mem.id
  JOIN memory_revision r ON r.memory_id=mem.id AND r.revision=mem.current_revision`
const deletedSource = `SELECT 1 FROM message_goal_link l JOIN meta d ON d.key='${GOAL_DELETED_PREFIX}'||l.goal_id WHERE l.user_id=m.user_id AND l.message_id=m.id`

// Accepted feedback earns a goal-scoped source while its recorded action is effective.
const feedbackTask = `LEFT JOIN user_task ft ON ft.id=json_extract(e.payload,'$.task_id') AND ft.user_id=m.user_id
        AND (e.task_id IS NULL OR ft.id=e.task_id) AND (e.goal_id IS NULL OR ft.goal_id=e.goal_id)`
const effectiveFeedback = `m.audience='background' AND ft.goal_id IS NOT NULL AND json_type(e.payload,'$.note')='text'
          AND json_extract(e.payload,'$.note')=m.text AND length(trim(m.text))>0
          AND EXISTS(SELECT 1 FROM goal g WHERE g.id=ft.goal_id AND g.user_id=m.user_id AND g.status='active')
          AND (
            e.kind='task.feedback'
            OR (e.kind IN ('task.completed','task.ignored') AND (
              EXISTS(SELECT 1 FROM task_occurrence o WHERE o.task_id=ft.id AND o.evidence_event_id=e.event_id)
              OR EXISTS(SELECT 1 FROM task_trigger_occurrence o WHERE o.task_id=ft.id AND o.user_id=m.user_id AND o.completion_event_id=e.event_id)
              OR EXISTS(SELECT 1 FROM task_revision r WHERE r.task_id=ft.id AND r.user_id=m.user_id AND r.origin_event_id=e.event_id AND r.status IN ('done','cancelled'))
            ))
            OR (e.kind IN ('suggestion.accepted','suggestion.ignored') AND EXISTS(SELECT 1 FROM task_suggestion s
              WHERE s.user_id=m.user_id AND s.task_id=ft.id AND s.decision_event=e.event_id AND s.corrected_by IS NULL
                AND s.state IN ('accepted','ignored')
            ))
          )`

/** AlongStore-owned persistence for governed memories, source suppression and recoverable batch attempts. */
export class MemoryStore {
  constructor(private readonly db: DatabaseSync, private readonly atomic: <T>(work: () => T) => T) {}
  private rows(sql: string, ...values: SQLInputValue[]): Row[] { return this.db.prepare(sql).all(...values) }
  private run(sql: string, ...values: SQLInputValue[]): void { this.db.prepare(sql).run(...values) }
  private memory(row: Row): GovernedMemory {
    return { id: String(row.id), userId: String(row.user_id), content: String(row.content), topic: String(row.topic),
      goalId: row.goal_id === null ? undefined : String(row.goal_id), expiresAt: row.expires_at === null ? undefined : String(row.expires_at),
      planningScope:row.planning_scope==null?undefined:String(row.planning_scope) as GovernedMemory['planningScope'], status: String(row.status) as MemoryStatus, revision: Number(row.current_revision), sourceMessageIds: list(row.source_ids),
      sourceSeq: Number(row.source_seq), backendIds: list(row.backend_ids), category: String(row.category) as GovernedMemory['category'],
      assertion: String(row.assertion) as GovernedMemory['assertion'] }
  }
  memories(userId: string): GovernedMemory[] {
    return this.rows(`${memoryRows} WHERE mem.user_id=? ORDER BY mem.created_at,mem.id`, userId)
      .map(row => this.memory(row))
  }
  history(userId:string,goalId:string|undefined,now:number):GovernedMemory[] {
    return this.rows(`${memoryRows} WHERE mem.user_id=? AND (d.goal_id IS NULL OR d.goal_id=?)
      AND (mem.status!='active' OR julianday(mem.expires_at)<=julianday(?)) ORDER BY d.source_seq DESC,mem.current_revision DESC`,
      userId,goalId??null,new Date(now).toISOString()).map(row=>this.memory(row))
  }
  recordTicketRead(ticketId:string,userId:string,goalId:string|undefined,version:number,statements:UsedMemoryEvidence[]):void {
    this.atomic(()=>{
      this.run("DELETE FROM memory_ticket_read WHERE ticket_id=? AND user_id=''",ticketId)
      this.writeTicketRead(ticketId,userId,goalId,version,statements)
    })
  }
  private writeTicketRead(ticketId:string,userId:string,goalId:string|undefined,version:number,statements:UsedMemoryEvidence[]):void {
    if (!statements.length) {
      this.run('DELETE FROM memory_ticket_read WHERE ticket_id=? AND user_id=? AND goal_id=?',ticketId,userId,goalId??'')
      return
    }
    this.run(`INSERT INTO memory_ticket_read(ticket_id,user_id,goal_id,workspace_version,statements)
      SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM work_link WHERE ticket_id=? AND ended_at IS NOT NULL)
      ON CONFLICT(ticket_id,user_id,goal_id) DO UPDATE SET workspace_version=excluded.workspace_version,statements=excluded.statements
      WHERE workspace_version!=excluded.workspace_version OR statements!=excluded.statements`,
      ticketId,userId,goalId??'',version,JSON.stringify(statements),ticketId)
  }
  ticketRead(ticketId:string,userId:string,goalId?:string):{version:number;statements:UsedMemoryEvidence[]}|undefined {
    const row=this.rows("SELECT workspace_version,statements FROM memory_ticket_read WHERE ticket_id=? AND ((user_id=? AND goal_id=?) OR user_id='') ORDER BY user_id DESC LIMIT 1",ticketId,userId,goalId??'')[0]
    return row ? {version:Number(row.workspace_version),statements:JSON.parse(String(row.statements))} : undefined
  }
  trackedTickets():string[] { return this.rows('SELECT DISTINCT ticket_id FROM memory_ticket_read').map(r=>String(r.ticket_id)) }
  releaseTicket(ticketId:string):void { this.run('DELETE FROM memory_ticket_read WHERE ticket_id=?',ticketId) }
  /** Cheap negative lookup. A positive result still requires the full governed source checks before SDK access. */
  hasIndexedCandidate(userId:string,goalId?:string):boolean {
    return !!this.rows(`SELECT 1 FROM memory m JOIN memory_detail d ON d.memory_id=m.id
      WHERE m.user_id=? AND m.status='active' AND (d.goal_id IS NULL OR d.goal_id=?) AND json_array_length(d.backend_ids)>0 LIMIT 1`,
      userId,goalId??null).length
  }
  /** Rechecks all filters at read time, including after a slow SDK search returns. */
  effective(userId: string, goalId?: string, now = Date.now()): GovernedMemory[] {
    return this.recallView(userId,goalId,now).active
  }
  /** A standing statement can locate its current exception by topic. Only active rows may leave the service. */
  recallView(userId:string,goalId?:string,now=Date.now()) {
    if (goalId !== undefined) this.assertGoal(userId, goalId)
    const eligible=this.currentRows(userId,now,{goalId})
    const overrides=new Map<string,GovernedMemory>()
    for (const row of eligible) if (row.category==='temporary') {
      const prior=overrides.get(row.topic)
      if (!prior || row.goalId!==undefined && prior.goalId===undefined ||
          row.goalId===prior.goalId && row.sourceSeq>prior.sourceSeq) overrides.set(row.topic,row)
    }
    const active=eligible.filter(row=>!overrides.has(row.topic) || overrides.get(row.topic)?.id===row.id)
    return {eligible,active,overrides}
  }
  /** Same effective statement filters as planning, across the user's currently active goals. */
  documentFacts(userId: string, now: number) {
    const active = new Set(this.rows(`SELECT id FROM goal WHERE user_id=? AND status='active'
      AND NOT EXISTS(SELECT 1 FROM meta WHERE key=?||goal.id)`, userId, GOAL_DELETED_PREFIX).map(row => String(row.id)))
    return this.currentRows(userId,now).filter((item):item is GovernedMemory & {category:'fact'|'preference'}=>
      item.category!=='temporary' && item.assertion==='explicit' && (item.goalId===undefined || active.has(item.goalId)))
  }
  private currentRows(userId:string,now:number,scope?:{goalId?:string}):GovernedMemory[] {
    // Check source eligibility in a single statement; the message/suppression lookups use their primary keys.
    return this.rows(`${memoryRows} WHERE mem.user_id=? AND mem.status='active'
      ${scope?'AND (d.goal_id IS NULL OR d.goal_id=?)':''}
      AND (mem.expires_at IS NULL OR julianday(mem.expires_at)>julianday(?))
      AND NOT EXISTS(SELECT 1 FROM json_each(d.source_ids) src WHERE
        EXISTS(SELECT 1 FROM memory_blocked_source b WHERE b.user_id=mem.user_id AND b.message_id=src.value)
        OR EXISTS(SELECT 1 FROM message_audience_audit a WHERE a.user_id=mem.user_id AND a.message_id=src.value)
        OR EXISTS(SELECT 1 FROM message m JOIN event_inbox e ON e.user_id=m.user_id AND e.event_id=m.event_id
          ${feedbackTask} WHERE m.user_id=mem.user_id AND m.id=src.value AND e.event_type='along.message'
          AND NOT COALESCE((e.status='accepted' AND ${effectiveFeedback}),0)))
      ORDER BY mem.created_at,mem.id`,userId,...(scope?[scope.goalId??null]:[]),new Date(now).toISOString()).map(row=>this.memory(row))
  }
  assertGoal(userId: string, goalId: string): void {
    if (this.rows('SELECT id FROM goal WHERE user_id=? AND id=? AND NOT EXISTS(SELECT 1 FROM meta WHERE key=?||goal.id)',
      userId, goalId, GOAL_DELETED_PREFIX).length !== 1) throw new Error('memory resource not found')
  }
  blocked(userId: string, messageId: string): boolean {
    return this.rows("SELECT 1 FROM memory_blocked_source WHERE user_id=? AND message_id=? UNION ALL SELECT 1 FROM message_audience_audit WHERE user_id=? AND message_id=? LIMIT 1", userId, messageId, userId, messageId).length > 0
  }
  /** Only current-workspace messages with eligible evidence can enter the planner's chat context. */
  contextAllowed(userId: string, messageId: string, text: string, goalId?:string): boolean {
    const row = this.rows(`SELECT seq,text,role FROM message m WHERE user_id=? AND id=? AND NOT EXISTS(${deletedSource})`, userId, messageId)[0]
    if (!row || row.text !== text || Number(row.seq) <= this.workspaceCutoff(userId) || this.blocked(userId, messageId)) return false
    // A verbatim acknowledgement would otherwise reintroduce the withdrawn words as ordinary chat.
    return row.role!=='assistant' || !this.rows(`SELECT 1 FROM memory mem
      JOIN memory_revision r ON r.memory_id=mem.id AND r.revision=mem.current_revision
      WHERE mem.user_id=? AND mem.status='withdrawn' AND (mem.scope IS NULL OR mem.scope=?)
      AND length(rtrim(r.content,'。！？.!?'))>0 AND instr(?,rtrim(r.content,'。！？.!?'))>0 LIMIT 1`,userId,goalId??null,text).length
  }
  private workspaceCutoff(userId: string): number {
    const row = this.rows("SELECT json_extract(value,'$.messageSeq') AS seq FROM meta WHERE key=?", `workspace_reset:${userId}`)[0]
    return Number(row?.seq ?? 0)
  }
  /** Invalidates outstanding extraction attempts without changing governed memories or their evidence. */
  retirePending(userId: string, at: string): void {
    this.run("UPDATE memory_attempt SET status='failed',finished_at=? WHERE finished_at IS NULL AND operation_id IN (SELECT id FROM memory_operation WHERE user_id=? AND status='pending')", at, userId)
    this.run("UPDATE memory_operation SET status='done',finished_at=? WHERE user_id=? AND status='pending'", at, userId)
  }
  /** Only actual user text is eligible, including an accepted, goal-bound feedback note. */
  sources(userId: string, ids?: readonly string[], unprocessed = false, throughSeq = Number.MAX_SAFE_INTEGER, historicalAfter?: number): MemorySource[] {
    if (ids?.length === 0) return []
    const workspaceCutoff = this.workspaceCutoff(userId)
    const rebuilding = workspaceCutoff > 0 && this.projectionPending(userId)
    const rows = this.rows(`SELECT m.*, CASE WHEN e.event_type='along.message' THEN ft.goal_id END AS feedback_goal
      FROM message m LEFT JOIN event_inbox e ON e.user_id=m.user_id AND e.event_id=m.event_id
      ${feedbackTask}
      WHERE m.user_id=? AND m.seq<=? AND m.role='user' AND m.direction='inbound'
      AND (m.seq > ? OR (? = 1 AND EXISTS(SELECT 1 FROM memory kept JOIN memory_detail d ON d.memory_id=kept.id, json_each(d.source_ids) evidence
        WHERE kept.user_id=m.user_id AND d.goal_id IS NULL AND kept.status='active' AND evidence.value=m.id
        AND (kept.expires_at IS NULL OR kept.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')))))
      AND NOT EXISTS(SELECT 1 FROM message_audience_audit a WHERE a.user_id=m.user_id AND a.message_id=m.id)
      AND NOT EXISTS(${deletedSource})
      AND (
        (m.audience='conversation' AND (e.event_id IS NULL OR (e.status='accepted' AND e.event_type='along.user_message')))
        OR (
          e.status='accepted' AND e.event_type='along.message'
          AND (${effectiveFeedback})
        )
      )
      AND NOT EXISTS(SELECT 1 FROM memory_blocked_source b WHERE b.user_id=m.user_id AND b.message_id=m.id)
      AND (m.seq > COALESCE((SELECT MAX(s.through_seq) FROM memory_suppression s WHERE s.user_id=m.user_id),0)
        OR EXISTS(SELECT 1 FROM memory kept JOIN memory_detail d ON d.memory_id=kept.id, json_each(d.source_ids) evidence
          WHERE kept.user_id=m.user_id AND kept.status='active' AND evidence.value=m.id
          AND (kept.expires_at IS NULL OR kept.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))))
      ${historicalAfter === undefined ? '' : `AND m.seq > ? AND EXISTS(SELECT 1 FROM memory_processed p WHERE p.user_id=m.user_id AND p.message_id=m.id)`}
      ${unprocessed ? 'AND NOT EXISTS(SELECT 1 FROM memory_processed p WHERE p.user_id=m.user_id AND p.message_id=m.id)' : ''}
      ${ids ? `AND m.id IN (${ids.map(() => '?').join(',')})` : ''}
      ORDER BY m.seq ${unprocessed || historicalAfter !== undefined ? 'LIMIT 20' : ''}`, userId, throughSeq, workspaceCutoff,
      rebuilding && historicalAfter === undefined ? 1 : 0, ...(historicalAfter === undefined ? [] : [Math.max(workspaceCutoff, historicalAfter)]), ...(ids ?? []))
    const cutoff = Number(this.rows('SELECT IFNULL(MAX(through_seq),0) AS seq FROM memory_suppression WHERE user_id=?', userId)[0]!.seq)
    const kept = cutoff > 0 || rebuilding ? this.memories(userId).filter(item => item.status === 'active'
      && (item.expiresAt === undefined || Date.parse(item.expiresAt) > Date.now())) : []
    return rows.map(row => ({
      // After a withdrawal, old history is not re-sent wholesale. Only unchanged governed quotes can rebuild its projection.
      id: String(row.id), receivedAt:String(row.received_at), ...(typeof row.timezone==='string'?{timezone:row.timezone}:{}), text: Number(row.seq) > Math.max(cutoff, workspaceCutoff) ? String(row.text)
        : [...new Set(kept.filter(item => (Number(row.seq) > workspaceCutoff || item.goalId === undefined) &&
          item.sourceMessageIds.includes(String(row.id))).map(item => item.content))].join('\n'), seq: Number(row.seq),
      ...(typeof row.feedback_goal === 'string' ? { feedbackGoalId: row.feedback_goal } : {}),
      goalIds: Number(row.seq) <= workspaceCutoff ? [] : typeof row.feedback_goal === 'string' ? [row.feedback_goal] : this.rows("SELECT goal_id FROM message_goal_link WHERE user_id=? AND message_id=? AND relation='direct'", userId, String(row.id))
        .map(link => String(link.goal_id)),
    }))
  }
  /** Feedback is read from accepted events joined to effective actions, not fabricated chat text. */
  recentFeedback(userId: string, goalId: string, now: number) {
    return this.rows(`SELECT m.event_id, m.occurred_at, m.received_at, COALESCE(o.timezone,m.timezone) AS timezone, e.kind, t.id AS task_id,
      COALESCE(o.id,legacy.id) AS occurrence_id,
      COALESCE(o.revision,legacy.task_revision,r.revision,e.base_revision) AS revision,
      COALESCE(json_extract(o.arrangement,'$.scheduled_at'),legacy.due_at,r.scheduled_at,prior.scheduled_at,
        CASE WHEN t.current_revision=0 THEN t.scheduled_at END) AS scheduled_at,
      s.id AS suggestion_id,s.version AS suggestion_version,s.option_id,
      CASE WHEN json_type(e.payload,'$.note')='text' AND json_extract(e.payload,'$.note')=m.text
        AND length(trim(m.text))>0 THEN m.text END AS note,
      COALESCE(r.content,trigger_revision.content,prior.content,CASE WHEN t.current_revision=0 THEN t.content END) AS activity_content,
      (SELECT tr.origin_event_id FROM task_revision tr WHERE tr.task_id=t.id AND tr.user_id=m.user_id AND tr.goal_id=t.goal_id
        ORDER BY tr.revision LIMIT 1) AS task_origin_event
      FROM message m JOIN event_inbox e ON e.user_id=m.user_id AND e.event_id=m.event_id
      JOIN user_task t ON t.id=json_extract(e.payload,'$.task_id') AND t.user_id=m.user_id
        AND (e.task_id IS NULL OR t.id=e.task_id) AND (e.goal_id IS NULL OR t.goal_id=e.goal_id)
      LEFT JOIN task_occurrence o ON o.task_id=t.id AND o.evidence_event_id=m.event_id
      LEFT JOIN task_trigger_occurrence legacy ON legacy.task_id=t.id AND legacy.user_id=m.user_id AND legacy.completion_event_id=m.event_id
      LEFT JOIN task_suggestion s ON s.user_id=m.user_id AND s.task_id=t.id AND s.decision_event=m.event_id
        AND s.state IN ('accepted','ignored') AND s.corrected_by IS NULL
      LEFT JOIN task_revision r ON r.user_id=m.user_id AND r.task_id=t.id AND r.origin_event_id=m.event_id AND r.status IN ('done','cancelled')
      LEFT JOIN task_revision trigger_revision ON trigger_revision.user_id=m.user_id AND trigger_revision.task_id=t.id
        AND trigger_revision.goal_id=t.goal_id AND trigger_revision.revision=legacy.task_revision
      LEFT JOIN task_revision prior ON prior.user_id=m.user_id AND prior.task_id=t.id AND prior.goal_id=t.goal_id
        AND prior.revision=(SELECT MAX(tr.revision) FROM task_revision tr WHERE tr.task_id=t.id AND tr.user_id=m.user_id
          AND tr.goal_id=t.goal_id AND tr.created_at<e.received_at)
        AND NOT EXISTS(SELECT 1 FROM task_revision tr WHERE tr.task_id=t.id AND tr.user_id=m.user_id AND tr.goal_id=t.goal_id
          AND tr.created_at=e.received_at AND tr.content<>prior.content)
      WHERE m.user_id=? AND t.goal_id=? AND m.seq>? AND m.role='user' AND m.direction='inbound'
        AND m.audience='background' AND e.status='accepted' AND e.event_type='along.message' AND m.received_at>=?
        AND NOT EXISTS(${deletedSource})
        AND NOT EXISTS(SELECT 1 FROM message_audience_audit a WHERE a.user_id=m.user_id AND a.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM memory_blocked_source b WHERE b.user_id=m.user_id AND b.message_id=m.id)
        AND (e.kind='task.feedback' OR (e.kind IN ('task.completed','task.ignored') AND (o.id IS NOT NULL OR legacy.id IS NOT NULL OR r.revision IS NOT NULL))
          OR (e.kind IN ('suggestion.accepted','suggestion.ignored') AND s.id IS NOT NULL))
      ORDER BY m.seq DESC LIMIT 101`, userId, goalId, this.workspaceCutoff(userId), new Date(now - 30 * 86_400_000).toISOString())
  }
  derivedWithdrawn(userId: string, id: string, goalId: string): boolean {
    return this.rows('SELECT 1 FROM memory_suppression WHERE user_id=? AND memory_id=? AND scope=?', userId, id, goalId).length > 0
  }
  forgetDerived(userId: string, id: string, goalId: string): void {
    this.run('INSERT OR IGNORE INTO memory_suppression(user_id,memory_id,topic,scope,through_seq,content_hash) VALUES(?,?,?,?,0,?)',
      userId, id, id, goalId, hash(id))
  }
  backfill(userId: string, workspace: number) {
    const row = this.rows('SELECT * FROM memory_backfill WHERE user_id=? AND workspace_version=? AND strategy_version=1', userId, workspace)[0]
    return row ? { through: Number(row.through_seq), cursor: Number(row.cursor), failures: Number(row.failures),
      retryAt: typeof row.retry_at === 'string' ? row.retry_at : null } : undefined
  }
  startBackfill(userId: string, workspace: number) {
    const cursor = this.workspaceCutoff(userId)
    this.run(`INSERT OR IGNORE INTO memory_backfill(user_id,workspace_version,strategy_version,through_seq,cursor)
      SELECT ?,?,1,MAX(COALESCE(MAX(seq),0),?),? FROM message WHERE user_id=?`, userId, workspace, cursor, cursor, userId)
    return this.backfill(userId, workspace)!
  }
  advanceBackfill(userId: string, workspace: number, cursor: number, next: number, retryAt: string | null): void {
    this.run(`UPDATE memory_backfill SET cursor=?,retry_at=?,failures=CASE WHEN ? IS NULL THEN 0 ELSE failures+1 END
      WHERE user_id=? AND workspace_version=? AND strategy_version=1 AND cursor=?`, next, retryAt, retryAt, userId, workspace, cursor)
  }

  /** One bounded legacy classification batch, using only still-readable original sources.
   * No goal is dispatched while applicability is unknown; failed batches use normal retry policy. */
  private planningBackfillSources(userId:string,throughSeq:number) {
    const rows=this.rows(`${memoryRows} WHERE mem.user_id=? AND mem.status='active' AND d.category='temporary'
      AND d.goal_id IS NULL AND mem.expires_at>? AND NOT EXISTS(SELECT 1 FROM meta p WHERE p.key='memory_planning_scope:'||mem.id)
      AND NOT EXISTS(SELECT 1 FROM memory_operation o,json_each(o.source_ids) s,json_each(d.source_ids) own
        WHERE o.user_id=mem.user_id AND o.id LIKE 'mp_%' AND o.status='done' AND s.value=own.value)
      ORDER BY d.source_seq,mem.id LIMIT 20`,userId,stamp()).map(row=>this.memory(row))
    const ids=[...new Set(rows.flatMap(m=>m.sourceMessageIds))]
    if (!ids.length) return []
    return this.sources(userId,ids).filter(source=>source.seq<=throughSeq && !this.rows(
      "SELECT 1 FROM memory_operation o,json_each(o.source_ids) s WHERE o.user_id=? AND o.id LIKE 'mp_%' AND o.status='done' AND s.value=? LIMIT 1",userId,source.id).length).slice(0,20)
  }
  hasWork(userId: string, throughSeq = Number.MAX_SAFE_INTEGER): boolean {
    return (throughSeq === Number.MAX_SAFE_INTEGER ? this.projectionPending(userId) : this.cleanupGeneration(userId) !== undefined)
      || this.sources(userId, undefined, true, throughSeq).length > 0 || this.planningBackfillSources(userId,throughSeq).length > 0
      || this.rows("SELECT 1 FROM memory_operation o WHERE user_id=? AND status='pending' AND EXISTS (SELECT 1 FROM json_each(o.source_ids) s JOIN message m ON m.id=s.value WHERE m.seq<=?) LIMIT 1", userId, throughSeq).length > 0
  }
  prepare(userId: string, throughSeq = Number.MAX_SAFE_INTEGER): MemoryOperation | undefined {
    return this.atomic(() => {
      const pending = this.rows("SELECT * FROM memory_operation o WHERE user_id=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM json_each(o.source_ids) s JOIN message m ON m.id=s.value WHERE m.seq>?) ORDER BY created_at,id LIMIT 1", userId, throughSeq)[0]
      if (pending) return this.operation(pending)
      const unread = this.sources(userId, undefined, true, throughSeq).slice(0, 20)
      const sources = unread.length?unread:this.planningBackfillSources(userId,throughSeq)
      if (sources.length === 0) return undefined
      const epoch = this.rows('SELECT value FROM meta WHERE key=?', `memory_epoch:${userId}`)[0]?.value ?? '0'
      const id = `${unread.length?'mo':'mp'}_${hash(JSON.stringify([userId, epoch, sources.map(source => source.id)])).slice(0, 32)}`
      this.run('INSERT OR IGNORE INTO memory_operation(id,user_id,source_ids,created_at) VALUES(?,?,?,?)', id, userId,
        JSON.stringify(sources.map(source => source.id)), stamp())
      return this.operation(this.rows('SELECT * FROM memory_operation WHERE id=?', id)[0]!)
    })
  }
  private operation(row: Row): MemoryOperation {
    return { id: String(row.id), userId: String(row.user_id), sourceIds: list(row.source_ids),
      status: String(row.status) as MemoryOperation['status'], attempts: Number(row.attempts) }
  }
  startAttempt(operation: MemoryOperation): string {
    return this.atomic(() => {
      const id = `ma_${randomUUID()}`
      // A prior process can have died after SDK success; the next attempt stays attached to the same logical operation.
      this.run("UPDATE memory_attempt SET status=CASE WHEN status='sdk_done' THEN 'interrupted_after_sdk' ELSE 'interrupted' END,finished_at=? WHERE operation_id=? AND status IN ('running','sdk_done')", stamp(), operation.id)
      this.run("UPDATE memory_operation SET attempts=attempts+1 WHERE id=? AND user_id=?", operation.id, operation.userId)
      this.run("INSERT INTO memory_attempt(id,operation_id,status,started_at) VALUES(?,?,'running',?)", id, operation.id, stamp())
      return id
    })
  }
  failAttempt(attemptId: string): void {
    this.atomic(() => { this.run("UPDATE memory_attempt SET status='failed',finished_at=? WHERE id=?", stamp(), attemptId) })
  }
  recordSdkResult(attemptId: string, requestId: string | undefined, backendIds: string[]): void {
    this.atomic(() => { this.run("UPDATE memory_attempt SET status='sdk_done',request_id=?,backend_ids=? WHERE id=?",
      requestId ?? null, JSON.stringify(backendIds), attemptId) })
  }
  finish(operation: MemoryOperation, attemptId: string, requestId: string | undefined, backendIds: string[], apply: () => void): void {
    this.atomic(() => {
      apply()
      for (const id of operation.sourceIds) this.run('INSERT OR IGNORE INTO memory_processed(user_id,message_id,operation_id) VALUES(?,?,?)',
        operation.userId, id, operation.id)
      this.run("UPDATE memory_attempt SET status='done',request_id=?,backend_ids=?,finished_at=? WHERE id=?", requestId ?? null,
        JSON.stringify(backendIds), stamp(), attemptId)
      this.run("UPDATE memory_operation SET status='done',finished_at=? WHERE id=?", stamp(), operation.id)
      this.finishRebuild(operation.userId)
    })
  }
  suppressed(userId: string, candidate: MemoryCandidate, sourceSeq: number): boolean {
    if (candidate.sourceMessageIds.some(id => this.blocked(userId, id))) return true
    return this.rows('SELECT * FROM memory_suppression WHERE user_id=?', userId).some(row =>
      sourceSeq <= Number(row.through_seq) && (row.scope === '*' || row.scope === (candidate.goalId ?? '*'))
        && (row.content_hash === hash(candidate.quote) || row.topic === candidate.topic))
  }
  /** Called only after service validation, within finish's transaction. Stable evidence id makes retries idempotent. */
  save(userId: string, candidate: MemoryCandidate, sourceSeq: number, backendIds: string[], status: MemoryStatus): GovernedMemory {
    const id = `m_${hash(JSON.stringify([userId, candidate.goalId ?? '', candidate.topic, hash(candidate.quote), candidate.expiresAt ?? '', [...candidate.sourceMessageIds].sort()])).slice(0, 32)}`
    const exists = this.memories(userId).find(memory => memory.id === id || (memory.topic === candidate.topic
      && memory.goalId === candidate.goalId && memory.content === candidate.quote && memory.expiresAt === candidate.expiresAt && memory.status === status))
    if (exists) {
      // A rebuilt SDK projection may assign new node ids to identical governed evidence. No semantic/status change.
      this.run('UPDATE memory_detail SET backend_ids=?,source_ids=?,source_seq=MAX(source_seq,?) WHERE memory_id=?',
        JSON.stringify([...new Set([...exists.backendIds, ...backendIds])]),
        JSON.stringify([...new Set([...exists.sourceMessageIds, ...candidate.sourceMessageIds])]), sourceSeq, exists.id)
      if (candidate.planningScope && exists.planningScope!==candidate.planningScope && exists.status==='active') {
        this.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value','memory_planning_scope:'+exists.id,candidate.planningScope)
        signalMemoryChange(this.db,exists.id,'active',exists.expiresAt)
      }
      return this.memories(userId).find(m=>m.id===exists.id)! // Never reactivate a revoked/superseded revision on retry.
    }
    const now = stamp()
    this.run(`INSERT INTO memory(id,user_id,status,scope,evidence_message_id,expires_at,current_revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?)`, id, userId, status, candidate.goalId ?? null, candidate.sourceMessageIds[0]!, candidate.expiresAt ?? null, now, now)
    this.run('INSERT INTO memory_revision(memory_id,revision,content,status,created_at) VALUES(?,1,?,?,?)', id, candidate.quote, status, now)
    this.run(`INSERT INTO memory_detail(memory_id,topic,goal_id,category,assertion,source_ids,source_seq,backend_ids,content_hash)
      VALUES(?,?,?,?,?,?,?,?,?)`, id, candidate.topic, candidate.goalId ?? null, candidate.category, candidate.assertion,
      JSON.stringify(candidate.sourceMessageIds), sourceSeq, JSON.stringify(backendIds), hash(candidate.quote))
    if(candidate.planningScope)this.run('INSERT INTO meta(key,value) VALUES(?,?)','memory_planning_scope:'+id,candidate.planningScope)
    if(status==='active')signalMemoryChange(this.db,id,status,candidate.expiresAt)
    return this.memories(userId).find(memory => memory.id === id)!
  }
  classifyPlanning(memory:GovernedMemory,scope:GovernedMemory['planningScope']) {
    if(!scope || memory.status!=='active' || memory.planningScope===scope)return false
    this.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value','memory_planning_scope:'+memory.id,scope)
    signalMemoryChange(this.db,memory.id,'active',memory.expiresAt)
    return true
  }
  setStatus(userId: string, id: string, status: MemoryStatus): void {
    const memory = this.memories(userId).find(memory => memory.id === id)
    if (!memory) throw new Error('memory resource not found')
    if (memory.status === status || memory.status === 'withdrawn') return
    const now = stamp()
    this.run('INSERT INTO memory_revision(memory_id,revision,content,status,created_at) VALUES(?,?,?,?,?)', id, memory.revision + 1, memory.content, status, now)
    this.run('UPDATE memory SET status=?,current_revision=current_revision+1,updated_at=? WHERE id=? AND user_id=?', status, now, id, userId)
    if(memory.status==='active'||status==='active')signalMemoryChange(this.db,id,status,status==='active'?memory.expiresAt:undefined)
  }
  /** Administrative repair shares this store's writer and records the exact reviewed plan once. */
  applyRepair(input: unknown) {
    return this.atomic(() => {
      const { plan, receiptKey, appliedAt } = validateMemoryRepair(this.db, input)
      if (appliedAt !== undefined) return { status: 'already_applied' as const, digest: plan.digest, changed: 0, appliedAt }
      for (const change of plan.changes) {
        this.setStatus(plan.request.userId, change.id, change.after)
        if (change.fromTopic !== change.toTopic)
          this.run('UPDATE memory_detail SET topic=? WHERE memory_id=?', change.toTopic, change.id)
      }
      const at = stamp()
      this.run('INSERT INTO meta(key,value) VALUES(?,?)', receiptKey, at)
      return { status: 'applied' as const, digest: plan.digest, changed: plan.changes.length, appliedAt: at }
    })
  }
  /** A replay of retained evidence may refresh its index references only. */
  indexRetained(memory: GovernedMemory, backendIds: string[]): void {
    this.run('UPDATE memory_detail SET backend_ids=? WHERE memory_id=?',
      JSON.stringify([...new Set([...memory.backendIds, ...backendIds])]), memory.id)
  }
  /** Synchronous withdrawal; closure over shared evidence also covers derived/merged memories. */
  forget(userId: string, id: string): string[] {
    return this.atomic(() => {
      const memories = this.memories(userId)
      const root = memories.find(memory => memory.id === id)
      if (!root) throw new Error('memory resource not found')
      const affected = new Set([id]), blocked = new Set(root.sourceMessageIds)
      let grew = true
      while (grew) {
        grew = false
        for (const memory of memories) if (!affected.has(memory.id) && (memory.sourceMessageIds.some(source => blocked.has(source))
          || (memory.topic === root.topic && (root.goalId === undefined || memory.goalId === root.goalId)))) {
          affected.add(memory.id); memory.sourceMessageIds.forEach(source => blocked.add(source)); grew = true
        }
      }
      const throughSeq = Number(this.rows('SELECT IFNULL(MAX(seq),0) AS seq FROM message WHERE user_id=?', userId)[0]!.seq)
      for (const memory of memories.filter(item => affected.has(item.id))) {
        this.setStatus(userId, memory.id, 'withdrawn')
        this.run('INSERT OR IGNORE INTO memory_suppression(user_id,memory_id,topic,scope,through_seq,content_hash) VALUES(?,?,?,?,?,?)',
          userId, memory.id, memory.topic, memory.goalId ?? '*', throughSeq, hash(memory.content))
      }
      for (const source of blocked) this.run('INSERT OR IGNORE INTO memory_blocked_source(user_id,message_id) VALUES(?,?)', userId, source)
      this.run(`INSERT INTO memory_cleanup(user_id,generation,created_at) VALUES(?,1,?)
        ON CONFLICT(user_id) DO UPDATE SET generation=generation+1,created_at=excluded.created_at`, userId, stamp())
      return [...affected]
    })
  }
  cleanupGeneration(userId: string): number | undefined {
    const row = this.rows('SELECT generation FROM memory_cleanup WHERE user_id=?', userId)[0]
    return row ? Number(row.generation) : undefined
  }
  /** Deleting or rebuilding the SDK projection must not hide current SQLite facts. */
  projectionPending(userId: string): boolean {
    return this.cleanupGeneration(userId) !== undefined
      || this.rows('SELECT 1 FROM meta WHERE key=?', `memory_rebuild:${userId}`).length > 0
  }
  finishCleanup(userId: string, generation: number): void {
    this.atomic(() => {
      // Another forget may have happened while Python was deleting. Keep that generation pending.
      if (this.cleanupGeneration(userId) !== generation) return
      this.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?, '1')", `memory_rebuild:${userId}`)
      this.run('DELETE FROM memory_cleanup WHERE user_id=? AND generation=?', userId, generation)
      // Governed SQLite facts remain available during rebuild; SDK content is never the authority.
      this.run('DELETE FROM memory_processed WHERE user_id=? AND message_id NOT IN (SELECT message_id FROM memory_blocked_source WHERE user_id=?)', userId, userId)
      this.run(`INSERT INTO meta(key,value) VALUES(?, '1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`, `memory_epoch:${userId}`)
    })
  }
  /** Clear fallback only after the last rebuild operation commits, or no eligible sources remain. */
  finishRebuild(userId: string): void {
    this.atomic(() => {
      if (this.cleanupGeneration(userId) !== undefined
        || !this.rows('SELECT 1 FROM meta WHERE key=?', `memory_rebuild:${userId}`).length) return
      if (this.rows("SELECT 1 FROM memory_operation WHERE user_id=? AND status='pending' LIMIT 1", userId).length
        || this.sources(userId, undefined, true).length) return
      this.run('DELETE FROM meta WHERE key=?', `memory_rebuild:${userId}`)
    })
  }
  /** Diagnostic counts, no prompts or secrets. */
  attempts(userId: string): { id: string; status: string; operationId: string; requestId?: string }[] {
    return this.rows(`SELECT a.* FROM memory_attempt a JOIN memory_operation o ON o.id=a.operation_id WHERE o.user_id=? ORDER BY a.started_at`, userId)
      .map(row => ({ id: String(row.id), status: String(row.status), operationId: String(row.operation_id),
        requestId: row.request_id === null ? undefined : String(row.request_id) }))
  }
  /** Consecutive failed attempts of the user's pending operations; a completed page resets the streak. */
  failureStreak(userId: string): number {
    const rows = this.rows(`SELECT a.status FROM memory_attempt a JOIN memory_operation o ON o.id=a.operation_id
      WHERE o.user_id=? AND o.status='pending' ORDER BY a.started_at DESC LIMIT 50`, userId)
    let streak = 0
    for (const row of rows) {
      if (!['failed', 'interrupted', 'interrupted_after_sdk'].includes(String(row.status))) break
      streak++
    }
    return streak
  }
}
