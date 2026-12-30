/**
 * The only writer of the Along business database (`along.sqlite`): storage primitives owned by the Stage A
 * storage module (design §2.1/§3/§4.3). Every business write goes through this class — other modules must not
 * run their own SQL against the business database. All writes run inside `atomic()` savepoints so that Inbox +
 * business rows + deliveries commit or roll back together (BC-08-01), and every read that returns user data
 * checks ownership itself (BC-07-05): callers never rely on an external assertion.
 *
 * Open pattern copied from `src/app/store.ts` (`node:sqlite` `DatabaseSync`, WAL, `synchronous=FULL`, chmod
 * 0600, version check plus single-transaction migration); the directory lock is held by the Runtime, not here.
 */
import { DatabaseSync, type SQLInputValue, type StatementResultingChanges } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { AlongContinuity } from './continuity.ts'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { isoTime } from '../core/model.ts'
import { alongSchemaVersion,openV26StandbyReads,migrateAlongSchema } from './migrate.ts'
import { ALONG_SCHEMA_VERSION, GOAL_DELETED_PREFIX, goalDeleteReceiptPrefix, nicknameRevisionKey } from './schema.ts'
import { EVENT_ID_SHAPE, LOCATION_EVENT_TYPE } from './event-contract.ts'
import type { LocationObservation } from './location.ts'
import type { AlongIdentity } from './service.ts'
import type { HealthContext } from './health-context.ts'
import { MemoryDocument } from './memory/document.ts'
import {MemoryPlanReviews,standbyMemoryReview} from './memory/plan-review.ts'
import { MemoryStore } from './memory/store.ts'
import { activateHandoffCheckpoint, applyHandoffSourceHolds, assertHandoffImportable, exportHandoffData, importHandoffData,
  sourceHandoffStatus as readSourceHandoffStatus, type SourceHandoffStatus, type HandoffExportInput, type HandoffManifest, type HandoffTargetReceipt, type PersonalHandoff } from './handoff.ts'
import type { ReminderPlan } from './reminder-plan.ts'
import { readTaskCondition } from './task-activation.ts'
import { ResearchStore } from './research-store.ts'
import { HealthStore } from './health-store.ts'
import { MaintenanceStore } from './maintenance-store.ts'
import { recommendedSources, type DataSourceInput, type GoalDataSource } from './data-sources.ts'
import { taskExecution, type TaskExecutionSummary } from './task-execution.ts'
import { TaskIssueStore } from './task-issue.ts'
import { GoalEventLinks } from './goal-event-link.ts'
import { healthProgressInvalidated, sameProgressText, type GoalProgress, type GoalProgressEvidence } from './goal-progress.ts'
import { SuggestionStore } from './task-suggestion.ts'
import { FeedbackAlternatives } from './feedback-alternative.ts'
import { ScheduleCoordination } from './schedule-coordination.ts'
import { matchingWalks } from './walking-evidence.ts'
import { TaskOccurrenceStore, type ManualOccurrence } from './task-occurrence.ts'
import { civilDayBounds } from './task-schedule.ts'
import { TaskTriggerStore, type TaskTriggerView } from './task-trigger.ts'
import { CalculationStore } from './calculation-store.ts'
import { SourceStateStore } from './source-state.ts'
import { CalculationEvidenceStore } from './calculation-evidence.ts'
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_STAGE_CAP, CHAT_IMAGE_STAGE_TTL_MS, ChatImageError,
  chatImageDigest, inspectStagedImage, isChatImageMediaType, newChatImageId,
  type ChatImageMediaType } from './chat-image.ts'

const WORKSPACE_TICKET_CLEANUP_PREFIX = 'workspace_ticket_cleanup:'

// Use the direct conversation that established the current clock, not a later
// content-only edit (the user could have travelled since the original plan).
const scheduleSourceZone = `SELECT m.timezone FROM task_revision v
  LEFT JOIN message m ON m.user_id=v.user_id AND m.event_id=v.origin_event_id
    AND m.audience='conversation' AND m.role='user' AND m.direction='inbound'
  WHERE v.task_id=t.id AND v.user_id=t.user_id AND julianday(v.scheduled_at)=julianday(t.scheduled_at)
    AND NOT EXISTS (SELECT 1 FROM task_revision prior WHERE prior.task_id=v.task_id AND prior.revision=v.revision-1
      AND julianday(prior.scheduled_at)=julianday(v.scheduled_at))
  ORDER BY v.revision DESC LIMIT 1`

/** Page of rows for the paged reads; `nextCursor` feeds back through `PageCursor.cursor`/`beforeSeq`. */
export interface Page<T> { items: T[]; nextCursor?: string }
/** Paging input. `limit` is clamped to 200; seq-keyed pages (messages) take `beforeSeq`, keyset pages take the opaque `cursor`. */
export interface PageCursor { beforeSeq?: number; cursor?: string; limit: number }
export interface TaskFilter { history?:boolean; automatic?:boolean; goalId?: string; status?: 'open' | 'done' | 'cancelled' }

export interface GoalRow {
  id: string; userId: string; domain: 'health' | 'finance' | 'custom'; status: 'active' | 'archived'
  currentRevision: number; originEventId?: string; createdAt: string; updatedAt: string
}
export interface GoalRevisionRow {
  goalId: string; revision: number; userId: string; title: string; metric?: unknown; context?: unknown
  status: 'active' | 'archived'; basisChangeset?: string; originEventId?: string; createdAt: string
}
export interface TaskRow {
  id: string; goalId: string; userId: string; status: 'open' | 'done' | 'cancelled'; content: string
  scheduledAt?: string; reminderPlan?: ReminderPlan; previousDailyOccurrence?: string; completedFeedbackEventId?: string; currentRevision: number; createdAt: string; updatedAt: string
  lastFailure?:{reason:string;at:string}
  additionalOccurrences?: ManualOccurrence[]
  occurrence?: ManualOccurrence
  execution?: TaskExecutionSummary
  trigger?: TaskTriggerView
}
export interface TaskRevisionRow {
  taskId: string; revision: number; userId: string; goalId: string; content: string; status: 'open' | 'done' | 'cancelled'
  scheduledAt?: string; basisChangeset?: string; originEventId?: string; createdAt: string
}
export type MessageAudience = 'conversation' | 'background'
export interface MessageRow {
  audience: MessageAudience
  id: string; userId: string; eventId: string; role: 'user' | 'assistant' | 'system'; direction: 'inbound' | 'outbound'
  text: string; seq: number; occurredAt?: string; receivedAt: string; timezone?: string
  messageId?: string; causationId?: string; replyToMessageId?: string; createdAt: string
}
export interface AppendMessageInput {
  /** Set only by trusted host code; never accepted from an event or model schema. */
  audience?: MessageAudience
  userId: string; eventId: string; role: 'user' | 'assistant' | 'system'; direction: 'inbound' | 'outbound'; text: string
  occurredAt?: string; timezone?: string; messageId?: string; causationId?: string; replyToMessageId?: string
}
/** A message plus the goals it is linked to: one message row, many links — the body is never copied (BC-08-08). */
export interface MessageWithLinks extends MessageRow { goals: { goalId: string; relation: 'direct' | 'derived' }[] }

export interface ChangeSetRow {
  id: string; userId: string; goalId?: string; status: 'applied' | 'conflicted' | 'invalid'
  baseRevision: number; inputVersion: number; appliedRevision?: number; idempotencyKey: string
  triggerEventId?: string; workId?: string; ticketId?: string; assignmentId?: string
  reason: string; ops: unknown; derivedFromChangeset?: string; createdAt: string; result?: unknown
}
export interface ChangeSetSave extends Omit<ChangeSetRow, 'createdAt' | 'ops' | 'result'> { ops: unknown; result?: unknown }

export interface HealthSummaryPayload {
  type: string; metricVersion: string; unit?: string; statistic?: string
  window?: { start: string; end: string } | { night: string }; timezone?: string; value?: unknown
  availability: 'ok' | 'no_permission' | 'unavailable' | 'not_synced'; summarizerVersion: string
  context?: HealthContext
}
/**
 * Structural view of the health event envelope the store needs; the canonical `EventEnvelope` type lives in
 * `src/along/envelope.ts` (inbox module, design §4.3) and is structurally compatible with this input.
 */
export interface HealthSummaryEvent { eventId: string; timezone?: string; payload: { summaries?: readonly HealthSummaryPayload[] } }
export interface HealthSummaryRow {
  id: string; userId: string; type: string; metricVersion: string; windowStart?: string; windowEnd?: string
  timezone?: string; unit?: string; statistic?: string; value?: unknown; availability: 'ok' | 'no_permission' | 'unavailable' | 'not_synced'
  summarizerVersion: string; adapter: 'known' | 'pending'; eventId: string; receivedAt: string; superseded: boolean
  context?: HealthContext
}

export interface InboxEventInput {
  userId: string; eventId: string; schemaVersion: string; eventType: string; deviceId: string
  kind?: string; goalId?: string; taskId?: string; occurredAt?: string; receivedAt: string; timezone?: string
  messageId?: string; causationId?: string; baseRevision?: number
  payload: unknown; payloadHash: string; status: 'accepted' | 'rejected'; rejectReason?: string; triggerId?: string
}
export interface InboxEventRow extends InboxEventInput { createdAt: string }

export interface DeliveryRow {
  seq: number; userId: string; eventId: string; triggerId: string
  status: 'pending' | 'delivered' | 'failed' | 'filtered'; attempts: number; nextAttemptAt: number
  lastAttemptAt?: string; lastError?: string; deliveredAt?: string; createdAt: string
}

export interface WorkLinkInput {
  ticketId: string; assignmentId?: string; workId: string; goalId?: string; taskId?: string
  eventId?: string; triggerId?: string; threadKey: string; kind: 'ticket' | 'resume'
}
export interface WorkLinkRow {
  ticketId: string; assignmentId?: string; workId: string; goalId?: string; taskId?: string
  eventId?: string; triggerId?: string; threadKey: string; kind: 'ticket' | 'resume'; endedAt?: string; createdAt: string
}

export interface RunRecordInput {
  ticketId: string; assignmentId: string; userId?: string; workId?: string; goalId?: string; taskId?: string
  triggerEventId?: string; promptRevisions?: readonly number[]; toolTraceRef?: string
  reportState?: string; reportSummary?: string; changesetId?: string; endedAt?: string
}
export interface RunRecordRow {
  id: string; ticketId: string; assignmentId: string; userId?: string; workId?: string; goalId?: string; taskId?: string
  triggerEventId?: string; promptRevisions?: number[]; toolTraceRef?: string
  reportState?: string; reportSummary?: string; changesetId?: string; endedAt?: string; createdAt: string
}

export interface SyncItemInput {
  userId: string; kind: 'goal_updated' | 'task_updated' | 'changeset_note' | 'message' | 'delivery_failed' | 'workspace_reset'
  goalId?: string; taskId?: string; messageId?: string; changesetId?: string; payload: unknown
}
export interface SyncItem {
  seq: number; userId: string; kind: SyncItemInput['kind']; goalId?: string; taskId?: string
  messageId?: string; changesetId?: string; payload: unknown; createdAt: string; deliveredAt?: string
}

export interface GoalDetail { decisionIssues?:ReturnType<TaskIssueStore['affected']>; linkedProgress?:string[]; latestProgress?:GoalProgress; suggestions?:ReturnType<SuggestionStore['visible']>; hasAutomaticTasks?:boolean; occurrenceContract?:1; goal: GoalRow; revision?: GoalRevisionRow; tasks: TaskRow[]; recentChangesets: ChangeSetRow[]; dataSources: GoalDataSource[] }

/** Thrown when a resource is missing **or** belongs to another user — one shape for both, so existence never leaks (BC-07-05). */
export class OwnershipError extends Error {
  constructor() { super('along resource not found for this user') }
}
/** Thrown when the business data directory would sit inside the worker execution root (or vice versa) — BC-07-02. */
export class AlongIsolationError extends Error {}

/** Random URL-safe token (`12` hex chars by default) for server-generated `g_`/`t_`/`cs_`/`w_` ids. */
export const randomToken = (bytes = 6): string => randomBytes(bytes).toString('hex')

/** The worker execution root defaults to `<stateDir>/work` (`src/app/execution-environment.ts`); see `assertAlongDataIsolation`. */
const containsPath = (parent: string, child: string): boolean => {
  const pathFromParent = relative(parent, child)
  // Only a complete `..` segment escapes the parent; `..private` is an ordinary child name.
  return pathFromParent === '' || (!isAbsolute(pathFromParent)
    && pathFromParent !== '..' && !pathFromParent.startsWith(`..${sep}`))
}
/**
 * Fail-fast startup guard (BC-07-02): the business data directory and the worker execution root must not contain
 * each other, so worker tickets cannot be rooted at (or above) the business database. Directory placement is a
 * convention, not a sandbox — the write path is guarded by this service layer plus version checks.
 */
export function assertAlongDataIsolation(alongStateDir: string, workerRoot: string): void {
  const data = resolve(alongStateDir)
  const root = resolve(workerRoot)
  if (containsPath(data, root) || containsPath(root, data)) throw new AlongIsolationError(`along data directory ${data} must not overlap the worker execution root ${root} (BC-07-02)`)
}

const MAX_PAGE = 200
const pageLimit = (limit: number): number => Math.max(1, Math.min(MAX_PAGE, Math.floor(limit)))
const encodeKeyCursor = (at: string, id: string): string => JSON.stringify([at, id])
const MAX_KEY_CURSOR_LENGTH = 1024
const decodeKeyCursor = (cursor: string | undefined): [string, string] | undefined => {
  if (cursor === undefined) return undefined
  if (cursor.length > MAX_KEY_CURSOR_LENGTH) throw new Error('invalid page cursor')
  let value: unknown
  try { value = JSON.parse(cursor) } catch { throw new Error('invalid page cursor') }
  if (!Array.isArray(value) || value.length !== 2 || !value.every(part => typeof part === 'string' && part.length > 0)) {
    throw new Error('invalid page cursor')
  }
  return [value[0], value[1]]
}
/** Continuation cursor of seq-keyed pages: a plain non-negative integer string. */
const decodeSeqCursor = (cursor: string | undefined): number | undefined => {
  if (cursor === undefined) return undefined
  const seq = Number(cursor)
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(seq)) throw new Error('invalid page cursor')
  return seq
}
const DELIVERY_LEASE_MS = 30_000
const DELIVERY_FAILURE_LIMIT = 12
const DELIVERY_FAILED_RETRY_MS = 600_000
const DELIVERY_MAX_BACKOFF_MS = 60_000
const AVAILABILITIES = new Set(['ok', 'no_permission', 'unavailable', 'not_synced'])

const jsonOrUndefined = (value: unknown): string | null => value === undefined ? null : JSON.stringify(value)

/**
 * SQLite-backed business store. One instance per process; the Runtime holds the `alongStateDir` directory lock
 * so a second process cannot open the same database (single writer).
 */
export class AlongStore {
  readonly continuity:AlongContinuity
  readonly memoryReviews:MemoryPlanReviews
  private readonly db: DatabaseSync
  private readonly dataDirectory: string
  /** Memory persistence shares this store's handle, savepoints and lifetime. */
  readonly memory: MemoryStore
  readonly memoryDocument: MemoryDocument
  readonly maintenance: MaintenanceStore
  readonly health: HealthStore
  readonly research: ResearchStore
  readonly issues:TaskIssueStore
  readonly links:GoalEventLinks
  readonly coordination:ScheduleCoordination
  readonly feedbackAlternatives:FeedbackAlternatives
  readonly suggestions:SuggestionStore
  readonly occurrences: TaskOccurrenceStore
  readonly triggers: TaskTriggerStore
  readonly calculations: CalculationStore
  readonly sources: SourceStateStore
  readonly calculationEvidence:CalculationEvidenceStore
  private depth = 0
  /**
   * Opens (or creates) the database at `path`, sets the durability PRAGMAs and migrates the schema.
   * @throws When the schema version is unsupported or migration fails; the handle is closed in every error case.
   */
  constructor(path: string,standby=standbyMemoryReview(path)) {
    this.dataDirectory = dirname(resolve(path))
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
      const v26=standby&&alongSchemaVersion(this.db)===26
      // A standby reader stays on the frozen cold-transfer schema; the ordinary writer migrates to the current one.
      migrateAlongSchema(this.db,standby?(v26?26:27):ALONG_SCHEMA_VERSION)
      if(v26)openV26StandbyReads(this.db)
      this.db.function('legacy_day_end',{deterministic:true},(at,zone)=>{
        if (typeof at!=='string'||!Number.isFinite(Date.parse(at))) return null
        if (typeof zone==='string') {
          try { return civilDayBounds(at,zone)[1] } catch { /* Unusable legacy zone. */ }
        }
        // UTC-normalized records without a trusted scheduling zone keep a full
        // two-day grace period; neither the cloud's clock zone nor today's device zone proves it.
        return new Date(Date.parse(at)+48*3600_000).toISOString()
      })
      this.memory = new MemoryStore(this.db, work => this.atomic(work))
      this.memoryDocument = new MemoryDocument(this, this.db)
      this.continuity=new AlongContinuity(this,this.db)
      this.maintenance = new MaintenanceStore(this.db, work => this.atomic(work))
      this.memoryReviews=new MemoryPlanReviews(this,this.db,standby)
      this.health = new HealthStore(this.db,eventId=>this.memoryReviews.get(eventId))
      this.research = new ResearchStore(this.db)
      this.issues=new TaskIssueStore(this.db)
      this.links=new GoalEventLinks(this.db)
      this.coordination=new ScheduleCoordination(this,this.db)
      this.feedbackAlternatives=new FeedbackAlternatives(this,this.db)
      this.suggestions=new SuggestionStore(this.db,this.coordination,this.feedbackAlternatives)
      this.occurrences = new TaskOccurrenceStore(this.db)
      this.triggers = new TaskTriggerStore(this.db)
      this.calculations = new CalculationStore(this.db)
      this.sources = new SourceStateStore(this.db)
      this.calculationEvidence=new CalculationEvidenceStore(this.db,this.sources)
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  /** Closes the underlying SQLite handle. */
  close(): void { this.db.close() }

  /** Administrative cold handoff only; caller holds both Runtime directory locks. No replay or model call. */
  exportPersonalHandoff(input: HandoffExportInput): PersonalHandoff { return this.atomic(() => exportHandoffData(this.db, input)) }
  importPersonalHandoff(packet: unknown): HandoffManifest { return this.atomic(() => importHandoffData(this.db, packet)) }
  assertPersonalHandoffImportable(packet: unknown): void { this.atomic(() => { assertHandoffImportable(this.db, packet) }) }
  applyPersonalHandoffSourceHolds(manifest: HandoffManifest): HandoffTargetReceipt { return this.atomic(() => applyHandoffSourceHolds(this.db, manifest)) }
  activatePersonalHandoffCheckpoint(manifest: HandoffManifest, permit: string): HandoffTargetReceipt { return this.atomic(() => activateHandoffCheckpoint(this.db, manifest, permit)) }
  workspaceHandoffStatus(identity: { userId: string; deviceId: string }): SourceHandoffStatus | undefined {
    return this.atomic(() => readSourceHandoffStatus(this.db, this.dataDirectory, identity))
  }

  private run(sql: string, ...values: unknown[]): StatementResultingChanges {
    return this.db.prepare(sql).run(...values.map(value => value === undefined ? null : value as SQLInputValue))
  }
  private one(sql: string, ...values: unknown[]): Record<string, SQLInputValue> | undefined {
    return this.db.prepare(sql).get(...values.map(value => value === undefined ? null : value as SQLInputValue))
  }
  private all(sql: string, ...values: unknown[]): Record<string, SQLInputValue>[] {
    return this.db.prepare(sql).all(...values.map(value => value === undefined ? null : value as SQLInputValue))
  }
  private scalar(sql: string, ...values: unknown[]): unknown {
    const row = this.one(sql, ...values)
    return row === undefined ? undefined : Object.values(row)[0]
  }
  /**
   * Executes `operation` in a savepoint (nested inside any outer transaction); a failure rolls back its changes
   * only. Every write path of this class runs through here, so composed flows (accept, commit, import) are
   * all-or-nothing (BC-08-01).
   */
  atomic<T>(operation: () => T): T {
    const level = this.depth++
    const name = `along_atomic_${level}`
    this.db.exec(`SAVEPOINT ${name}`)
    let value: T
    try { value = operation(); this.db.exec(`RELEASE ${name}`) }
    catch (error) { this.db.exec(`ROLLBACK TO ${name}`); this.db.exec(`RELEASE ${name}`); throw error }
    finally { this.depth-- }
    return value
  }

  private text = (value: unknown): string => String(value)
  private opt = (value: unknown): string | undefined => value === null || value === undefined ? undefined : String(value)
  private int = (value: unknown): number => Number(value)
  private bool = (value: unknown): boolean => Number(value) === 1

  private goalRow(row: Record<string, SQLInputValue>): GoalRow {
    return { id: this.text(row.id), userId: this.text(row.user_id), domain: this.text(row.domain) as GoalRow['domain'],
      status: this.text(row.status) as GoalRow['status'], currentRevision: this.int(row.current_revision),
      originEventId: this.opt(row.origin_event_id), createdAt: this.text(row.created_at), updatedAt: this.text(row.updated_at) }
  }
  private goalRevisionRow(row: Record<string, SQLInputValue>): GoalRevisionRow {
    return { goalId: this.text(row.goal_id), revision: this.int(row.revision), userId: this.text(row.user_id), title: this.text(row.title),
      metric: row.metric === null ? undefined : JSON.parse(String(row.metric)), context: row.context === null ? undefined : JSON.parse(String(row.context)),
      status: this.text(row.status) as GoalRevisionRow['status'], basisChangeset: this.opt(row.basis_changeset),
      originEventId: this.opt(row.origin_event_id), createdAt: this.text(row.created_at) }
  }
  private taskRow(row: Record<string, SQLInputValue>): TaskRow {
    const [occurrence,...additionalOccurrences]=this.occurrences.projected(this.text(row.id))
    // Older clients render ordinary occurrence actions only when they see a user trigger.
    const trigger=occurrence?.sleep||occurrence?.health ? undefined : this.triggers.view(this.text(row.user_id),this.text(row.id))
    if (trigger?.conditions.length) {
      const scope={userId:this.text(row.user_id),goalId:this.text(row.goal_id),taskId:this.text(row.id)}
      const unmet=trigger.conditions.filter(c=>!readTaskCondition({store:this},scope,c).ready)
      trigger.conditionsReady=unmet.length===0
      if (trigger.conditions.some(c=>c.kind==='task_completed'))
        trigger.unmetTaskIds=unmet.filter(c=>c.kind==='task_completed').map(c=>c.task_id)
    }
    let reminderPlan=this.health.reminderPlan(this.text(row.id))
    if (!occurrence&&trigger?.actor==='user'&&trigger.kind==='time'&&!trigger.conditions.length&&
      reminderPlan?.state==='scheduled'&&reminderPlan.repeat==='once'&&!reminderPlan.timezone&&row.scheduled_at) {
      const source=this.one(`SELECT (${scheduleSourceZone}) AS zone FROM user_task t WHERE t.id=?`,row.id)
      if (typeof source?.zone==='string') {
        try {
          new Intl.DateTimeFormat('en',{timeZone:source.zone})
          reminderPlan={...reminderPlan,timezone:source.zone}
        } catch { /* Old events can have an unrecognized zone. */ }
      }
    }
    return { id: this.text(row.id), goalId: this.text(row.goal_id), userId: this.text(row.user_id),
      status: this.text(row.status) as TaskRow['status'], content: this.text(row.content), scheduledAt: this.opt(row.scheduled_at),
      lastFailure:this.issues.forTask(this.text(row.id)),...(occurrence?{occurrence}:{}), ...(additionalOccurrences.length?{additionalOccurrences}:{}),
      reminderPlan,
      previousDailyOccurrence: this.health.previousDailyOccurrence(this.text(row.id), this.int(row.current_revision)),
      completedFeedbackEventId: this.opt(row.completed_feedback_event_id), currentRevision: this.int(row.current_revision),
      createdAt: this.text(row.created_at), updatedAt: this.text(row.updated_at),
      ...(trigger ? {trigger} : {}) }
  }
  private messageRow(row: Record<string, SQLInputValue>): MessageRow {
    return { id: this.text(row.id), userId: this.text(row.user_id), eventId: this.text(row.event_id),
      audience: this.text(row.audience) as MessageAudience, role: this.text(row.role) as MessageRow['role'], direction: this.text(row.direction) as MessageRow['direction'],
      text: this.text(row.text), seq: this.int(row.seq), occurredAt: this.opt(row.occurred_at), receivedAt: this.text(row.received_at),
      timezone: this.opt(row.timezone), messageId: this.opt(row.message_id), causationId: this.opt(row.causation_id),
      replyToMessageId: this.opt(row.reply_to_message_id), createdAt: this.text(row.created_at) }
  }
  private changeSetRow(row: Record<string, SQLInputValue>): ChangeSetRow {
    return { id: this.text(row.id), userId: this.text(row.user_id), goalId: this.opt(row.goal_id),
      status: this.text(row.status) as ChangeSetRow['status'], baseRevision: this.int(row.base_revision),
      inputVersion: this.int(row.input_version), appliedRevision: row.applied_revision === null ? undefined : this.int(row.applied_revision),
      idempotencyKey: this.text(row.idempotency_key), triggerEventId: this.opt(row.trigger_event_id),
      workId: this.opt(row.work_id), ticketId: this.opt(row.ticket_id), assignmentId: this.opt(row.assignment_id),
      reason: this.text(row.reason), ops: JSON.parse(String(row.ops)), derivedFromChangeset: this.opt(row.derived_from_changeset),
      createdAt: this.text(row.created_at), result: row.result === null ? undefined : JSON.parse(String(row.result)) }
  }
  private healthRow(row: Record<string, SQLInputValue>): HealthSummaryRow {
    return { id: this.text(row.id), userId: this.text(row.user_id), type: this.text(row.type), metricVersion: this.text(row.metric_version),
      windowStart: this.opt(row.window_start), windowEnd: this.opt(row.window_end), timezone: this.opt(row.timezone),
      unit: this.opt(row.unit), statistic: this.opt(row.statistic), value: row.value === null ? undefined : JSON.parse(String(row.value)),
      availability: this.text(row.availability) as HealthSummaryRow['availability'], summarizerVersion: this.text(row.summarizer_version),
      adapter: this.text(row.adapter) as HealthSummaryRow['adapter'], eventId: this.text(row.event_id),
      receivedAt: this.text(row.received_at), superseded: this.bool(row.superseded),
      ...(typeof row.context === 'string' ? { context: JSON.parse(row.context) as HealthContext } : {}) }
  }
  private inboxRow(row: Record<string, SQLInputValue>): InboxEventRow {
    return { userId: this.text(row.user_id), eventId: this.text(row.event_id), schemaVersion: this.text(row.schema_version),
      eventType: this.text(row.event_type), deviceId: this.text(row.device_id), kind: this.opt(row.kind),
      goalId: this.opt(row.goal_id), taskId: this.opt(row.task_id), occurredAt: this.opt(row.occurred_at),
      receivedAt: this.text(row.received_at), timezone: this.opt(row.timezone), messageId: this.opt(row.message_id),
      causationId: this.opt(row.causation_id), baseRevision: row.base_revision === null ? undefined : this.int(row.base_revision),
      payload: JSON.parse(String(row.payload)), payloadHash: this.text(row.payload_hash),
      status: this.text(row.status) as InboxEventRow['status'], rejectReason: this.opt(row.reject_reason),
      triggerId: this.opt(row.trigger_id), createdAt: this.text(row.created_at) }
  }
  private deliveryRow(row: Record<string, SQLInputValue>): DeliveryRow {
    return { seq: this.int(row.seq), userId: this.text(row.user_id), eventId: this.text(row.event_id), triggerId: this.text(row.trigger_id),
      status: this.text(row.status) as DeliveryRow['status'], attempts: this.int(row.attempts), nextAttemptAt: this.int(row.next_attempt_at),
      lastAttemptAt: this.opt(row.last_attempt_at), lastError: this.opt(row.last_error),
      deliveredAt: this.opt(row.delivered_at), createdAt: this.text(row.created_at) }
  }
  private workLinkRow(row: Record<string, SQLInputValue>): WorkLinkRow {
    return { ticketId: this.text(row.ticket_id), assignmentId: this.opt(row.assignment_id), workId: this.text(row.work_id),
      goalId: this.opt(row.goal_id), taskId: this.opt(row.task_id), eventId: this.opt(row.event_id), triggerId: this.opt(row.trigger_id),
      threadKey: this.text(row.thread_key), kind: this.text(row.kind) as WorkLinkRow['kind'],
      endedAt: this.opt(row.ended_at), createdAt: this.text(row.created_at) }
  }
  private syncRow(row: Record<string, SQLInputValue>): SyncItem {
    return { seq: this.int(row.seq), userId: this.text(row.user_id), kind: this.text(row.kind) as SyncItem['kind'],
      goalId: this.opt(row.goal_id), taskId: this.opt(row.task_id), messageId: this.opt(row.message_id),
      changesetId: this.opt(row.changeset_id), payload: JSON.parse(String(row.payload)),
      createdAt: this.text(row.created_at), deliveredAt: this.opt(row.delivered_at) }
  }
  private runRecordRow(row: Record<string, SQLInputValue>): RunRecordRow {
    return { id: this.text(row.id), ticketId: this.text(row.ticket_id), assignmentId: this.text(row.assignment_id),
      userId: this.opt(row.user_id), workId: this.opt(row.work_id), goalId: this.opt(row.goal_id), taskId: this.opt(row.task_id),
      triggerEventId: this.opt(row.trigger_event_id),
      promptRevisions: row.prompt_revisions === null ? undefined : JSON.parse(String(row.prompt_revisions)) as number[],
      toolTraceRef: this.opt(row.tool_trace_ref), reportState: this.opt(row.report_state), reportSummary: this.opt(row.report_summary),
      changesetId: this.opt(row.changeset_id), endedAt: this.opt(row.ended_at), createdAt: this.text(row.created_at) }
  }

  // ---- users & ownership --------------------------------------------------------------------------------------------

  /** Idempotently upserts the paired user (first sight of a bound identity); a provided `deviceId` re-binds the same user (device replacement). */
  assertUser(userId: string, deviceId?: string): void {
    this.atomic(() => {
      this.run('INSERT INTO user (id, name, device_id, created_at) VALUES (?, NULL, ?, ?) ON CONFLICT(id) DO UPDATE SET device_id = CASE WHEN excluded.device_id = \'\' THEN user.device_id ELSE excluded.device_id END',
        userId, deviceId ?? '', new Date().toISOString())
    })
  }
  /** Unpaired local imports have no device yet. Only explicit pairing may replace a nonempty binding. */
  hasDifferentDevice({ userId, deviceId }: AlongIdentity): boolean {
    return !!this.one("SELECT 1 FROM user WHERE id=? AND device_id<>'' AND device_id<>?", userId, deviceId)
  }
  userProfile({ userId, deviceId }: AlongIdentity): { nickname: string | null; revision: number } {
    const row = this.one(`SELECT u.name, m.value AS revision FROM user u LEFT JOIN meta m ON m.key = ?
      WHERE u.id = ? AND u.device_id = ?`, nicknameRevisionKey(userId), userId, deviceId)
    if (!row) throw new OwnershipError()
    return { nickname: this.opt(row.name) ?? null, revision: this.int(row.revision ?? 0) }
  }

  /** NULL is unset. An explicit clear stores an empty string so a legacy nickname cannot be reimported. */
  setUserNickname(identity: AlongIdentity, nickname: string, expectedRevision: number): ReturnType<AlongStore['userProfile']> {
    return this.atomic(() => {
      const current = this.userProfile(identity)
      if (current.revision !== expectedRevision || current.nickname === nickname) return current
      const revision = current.revision + 1
      this.run('UPDATE user SET name = ? WHERE id = ?', nickname, identity.userId)
      this.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        nicknameRevisionKey(identity.userId), String(revision))
      return { nickname, revision }
    })
  }

  /** The user's goal row, or `undefined` when it is missing **or** owned by someone else (no existence leak). */
  getGoal(userId: string, goalId: string): GoalRow | undefined {
    const row = this.one('SELECT * FROM goal WHERE id = ?', goalId)
    return row === undefined || this.text(row.user_id) !== userId ? undefined : this.goalRow(row)
  }
  /** @throws `OwnershipError` when the goal is missing or belongs to another user (BC-07-05). */
  assertGoalOwner(userId: string, goalId: string): GoalRow {
    const goal = this.getGoal(userId, goalId)
    if (!goal) throw new OwnershipError()
    return goal
  }
  /** The user's task row, or `undefined` when it is missing **or** owned by someone else (no existence leak). */
  taskRevisionOrigin(taskId: string, revision: number): string | undefined {
    return this.opt(this.one('SELECT origin_event_id FROM task_revision WHERE task_id=? AND revision=?', taskId, revision)?.origin_event_id)
  }
  /** The original task wording at a host-bound due revision, with ownership checked. */
  taskRevisionContent(userId:string,taskId:string,revision:number):string | undefined {
    const task=this.getTask(userId,taskId)
    if(!task)return undefined
    return this.opt(this.one('SELECT content FROM task_revision WHERE task_id=? AND revision=? AND user_id=?',taskId,revision,userId)?.content)
      ??(task.currentRevision===revision?task.content:undefined)
  }
  /** Wording before this host message's own edits, using existing revision history (not a clock snapshot). */
  taskBeforeMessage(userId:string,taskId:string,message:MessageRow):{content:string;scheduledAt?:string}|undefined {
    if(!this.getTask(userId,taskId)||message.userId!==userId)return
    const row=this.one(`SELECT content,scheduled_at FROM task_revision WHERE user_id=? AND task_id=? AND created_at<=?
      AND (origin_event_id IS NULL OR origin_event_id<>?) ORDER BY revision DESC LIMIT 1`,userId,taskId,message.receivedAt,message.eventId)
    return row?{content:this.text(row.content),scheduledAt:this.opt(row.scheduled_at)}:undefined
  }
  getTask(userId: string, taskId: string): TaskRow | undefined {
    const row = this.one('SELECT * FROM user_task WHERE id = ?', taskId)
    return row === undefined || this.text(row.user_id) !== userId ? undefined : this.taskRow(row)
  }
  /** @throws `OwnershipError` when the task is missing or belongs to another user (BC-07-05). */
  assertTaskOwner(userId: string, taskId: string): TaskRow {
    const task = this.getTask(userId, taskId)
    if (!task) throw new OwnershipError()
    return task
  }

  // ---- version primitives ---------------------------------------------------------------------------------------------

  /** Current object revision; `0` when the row does not exist yet (`goal.create` expects `base_revision = 0`). */
  currentRevision(kind: 'goal' | 'task', id: string): number {
    const row = kind === 'goal'
      ? this.one('SELECT current_revision FROM goal WHERE id = ?', id)
      : this.one('SELECT current_revision FROM user_task WHERE id = ?', id)
    return row === undefined ? 0 : this.int(row.current_revision)
  }
  /** The goal's input version; `0` when absent, so a stale claimed input version can never match. */
  inputVersion(goalId: string): number {
    const row = this.one('SELECT version FROM input_version WHERE goal_id = ?', goalId)
    return row === undefined ? 0 : this.int(row.version)
  }
  /** Raises the input version (a user's new chat); the raising event is recorded for the audit trail (001 §7.4). */
  raiseInputVersion(userId: string, goalId: string, eventId: string): number {
    return this.atomic(() => {
      this.assertGoalOwner(userId, goalId)
      this.run(`INSERT INTO input_version (goal_id, user_id, version, raised_by, updated_at) VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(goal_id) DO UPDATE SET version = input_version.version + 1, raised_by = excluded.raised_by, updated_at = excluded.updated_at`,
        goalId, userId, eventId, new Date().toISOString())
      return this.inputVersion(goalId)
    })
  }
  /** Inserts `version = 1` when missing (goal creation and legacy import); never bumps an existing row. */
  ensureInputVersion(userId: string, goalId: string, raisedBy?: string): number {
    return this.atomic(() => {
      this.assertGoalOwner(userId, goalId)
      this.run('INSERT INTO input_version (goal_id, user_id, version, raised_by, updated_at) VALUES (?, ?, 1, ?, ?) ON CONFLICT(goal_id) DO NOTHING',
        goalId, userId, raisedBy, new Date().toISOString())
      return this.inputVersion(goalId)
    })
  }

  // ---- goals & tasks (written by the changeset module and the legacy import) -------------------------------------------

  /** Creates the goal current-state row (revision 0, status `active`); content lands via `appendGoalRevision`. */
  insertGoal(input: { userId: string; domain: GoalRow['domain']; goalId?: string; originEventId?: string }): GoalRow {
    return this.atomic(() => {
      this.assertUser(input.userId)
      const id = input.goalId ?? `g_${randomToken()}`
      const now = new Date().toISOString()
      this.run('INSERT INTO goal (id, user_id, domain, status, current_revision, origin_event_id, created_at, updated_at) VALUES (?, ?, ?, \'active\', 0, ?, ?, ?)',
        id, input.userId, input.domain, input.originEventId, now, now)
      return this.assertGoalOwner(input.userId, id)
    })
  }
  /**
   * Appends the next goal revision and moves the current pointer; the goal row's `status` follows the revision's.
   * Import and first-creation pass `basisChangeset: undefined` (design §3 `goal_revision.basis_changeset`).
   */
  appendGoalRevision(input: { goalId: string; userId: string; title: string; metric?: unknown; context?: unknown
    status: GoalRevisionRow['status']; basisChangeset?: string; originEventId?: string }): number {
    return this.atomic(() => {
      const goal = this.assertGoalOwner(input.userId, input.goalId)
      const revision = goal.currentRevision + 1
      const now = new Date().toISOString()
      this.run(`INSERT INTO goal_revision (goal_id, revision, user_id, title, metric, context, status, basis_changeset, origin_event_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.goalId, revision, input.userId, input.title, jsonOrUndefined(input.metric), jsonOrUndefined(input.context),
        input.status, input.basisChangeset, input.originEventId, now)
      this.run('UPDATE goal SET current_revision = ?, status = ?, updated_at = ? WHERE id = ?', revision, input.status, now, input.goalId)
      if (input.status === 'archived') this.sources.clearTradingWindows(input.userId, input.goalId)
      return revision
    })
  }
  /** The revision row currently pointed at by `goal.current_revision`. */
  currentGoalRevision(goalId: string): GoalRevisionRow | undefined {
    const row = this.one('SELECT * FROM goal_revision WHERE goal_id = ? AND revision = (SELECT current_revision FROM goal WHERE id = ?)', goalId, goalId)
    return row === undefined ? undefined : this.goalRevisionRow(row)
  }
  /** All revisions of one goal, oldest first (`along_goal_read include_revisions`). */
  goalRevisions(goalId: string): GoalRevisionRow[] {
    return this.all('SELECT * FROM goal_revision WHERE goal_id = ? ORDER BY revision', goalId).map(row => this.goalRevisionRow(row))
  }
  /** Creates a task current-state row (revision 0, status `open`); content history lands via `appendTaskRevision`. */
  insertTask(input: { goalId: string; userId: string; content: string; scheduledAt?: string | null; taskId?: string }): TaskRow {
    return this.atomic(() => {
      this.assertGoalOwner(input.userId, input.goalId)
      const id = input.taskId ?? `t_${randomToken()}`
      const now = new Date().toISOString()
      this.run(`INSERT INTO user_task (id, goal_id, user_id, status, content, scheduled_at, completed_feedback_event_id, current_revision, created_at, updated_at)
        VALUES (?, ?, ?, 'open', ?, ?, NULL, 0, ?, ?)`,
        id, input.goalId, input.userId, input.content, input.scheduledAt, now, now)
      return this.assertTaskOwner(input.userId, id)
    })
  }
  /**
   * Appends the next task revision, syncs the current-state row, and moves the pointer. `scheduledAt: null` clears
   * the field; `undefined` keeps it. A completion feedback (`completedFeedbackEventId`) is a fact recorded by the
   * receiver (design §2.2.6, D4), never a ChangeSet, and must not be overwritten afterwards (BC-02-07).
   */
  appendTaskRevision(input: { taskId: string; userId: string; content?: string; status?: TaskRow['status']; scheduledAt?: string | null
    basisChangeset?: string; originEventId?: string; completedFeedbackEventId?: string|null }): number {
    return this.atomic(() => {
      const task = this.assertTaskOwner(input.userId, input.taskId)
      const revision = task.currentRevision + 1
      const content = input.content ?? task.content
      const status = input.status ?? task.status
      const scheduledAt = input.scheduledAt === undefined ? task.scheduledAt : input.scheduledAt
      const completed = input.completedFeedbackEventId === undefined ? task.completedFeedbackEventId : input.completedFeedbackEventId
      const now = new Date().toISOString()
      this.run(`INSERT INTO task_revision (task_id, revision, user_id, goal_id, content, status, scheduled_at, basis_changeset, origin_event_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.taskId, revision, input.userId, task.goalId, content, status, scheduledAt, input.basisChangeset, input.originEventId, now)
      this.run('UPDATE user_task SET content = ?, status = ?, scheduled_at = ?, completed_feedback_event_id = ?, current_revision = ?, updated_at = ? WHERE id = ?',
        content, status, scheduledAt, completed, revision, now, input.taskId)
      if (status !== 'open') {
        this.health.setDaily(input.taskId)
        if (!task.occurrence || task.occurrence.weekly || !input.originEventId || task.occurrence.actionEventId!==input.originEventId) this.health.savePlan(input.taskId,undefined)
      }
      this.triggers.carry({id:task.id,userId:task.userId,goalId:task.goalId,currentRevision:revision,status,content,
        ...(scheduledAt?{scheduledAt}:{}),createdAt:task.createdAt})
      return revision
    })
  }

  // ---- messages (BC-08-07 / BC-08-08) -----------------------------------------------------------------------------------

  /**
   * Appends one message row. `id` is anchored to the event (`msg:<user_id>:<event_id>`), so a re-sent event never
   * creates a second row; `seq` is allocated per user inside the transaction and is the **only** causal order —
   * `occurredAt` is display metadata and never participates in ordering (BC-08-07).
   */
  appendMessage(input: AppendMessageInput): MessageRow {
    return this.atomic(() => {
      const id = `msg:${input.userId}:${input.eventId}`
      const existing = this.one('SELECT * FROM message WHERE id = ?', id)
      if (existing !== undefined) return this.messageRow(existing)
      if (typeof input.text !== 'string' || input.text.trim() === '') throw new Error('along message text must not be empty')
      const now = new Date().toISOString()
      const parent = input.replyToMessageId && this.getMessage(input.userId, input.replyToMessageId)
      const audience = input.role === 'assistant' && parent && parent.audience === 'background' ? 'background' : input.audience ?? 'conversation'
      const seq = Number(this.scalar('SELECT IFNULL(MAX(seq), 0) FROM message WHERE user_id = ?', input.userId) ?? 0) + 1
      this.run(`INSERT INTO message (id, user_id, event_id, role, direction, text, seq, occurred_at, received_at, timezone, message_id, causation_id, reply_to_message_id, created_at, audience)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, input.userId, input.eventId, input.role, input.direction, input.text, seq,
        input.occurredAt === undefined ? null : isoTime(input.occurredAt), now, input.timezone,
        input.messageId, input.causationId, input.replyToMessageId, now, audience)
      return { audience, id, userId: input.userId, eventId: input.eventId, role: input.role, direction: input.direction, text: input.text,
        seq, occurredAt: input.occurredAt === undefined ? undefined : isoTime(input.occurredAt), receivedAt: now,
        timezone: input.timezone, messageId: input.messageId, causationId: input.causationId,
        replyToMessageId: input.replyToMessageId, createdAt: now }
    })
  }
  /** The user's message row by its deterministic id, or `undefined` when missing or owned by someone else. */
  getMessage(userId: string, messageId: string): MessageRow | undefined {
    const row = this.one('SELECT * FROM message WHERE id = ?', messageId)
    return row === undefined || this.text(row.user_id) !== userId ? undefined : this.messageRow(row)
  }
  messageLinkedToGoal(messageId: string, goalId: string): boolean {
    return !!this.one('SELECT 1 FROM message_goal_link WHERE message_id=? AND goal_id=?', messageId, goalId)
  }
  /** Resolves a user-message conversation by server-owned ancestry; unknown/foreign references are identical. */
  conversationRoot(userId: string, eventId: string): string {
    let message = this.getMessage(userId, `msg:${userId}:${eventId}`)
    if (!message || message.role !== 'user' || message.direction !== 'inbound') throw new OwnershipError()
    for (let depth = 0; message.causationId !== undefined; depth++) {
      const parent = this.getMessage(userId, `msg:${userId}:${message.causationId}`)
      if (!parent || parent.role !== 'user' || parent.seq >= message.seq || depth >= 100) throw new OwnershipError()
      message = parent
    }
    return message.eventId
  }
  /** Validated conversation root is stored on follow-up messages; first messages use their own event id. */
  conversationMessages(userId: string, eventId: string): MessageRow[] {
    const root = this.conversationRoot(userId, eventId)
    return this.all('SELECT * FROM message WHERE user_id = ? AND (event_id = ? OR causation_id = ?) ORDER BY seq',
      userId, root, root).map(row => this.messageRow(row))
  }
  /** Goal association from a persisted user message, including a goal created after the message arrived. */
  conversationGoal(userId: string, eventId: string): string | undefined {
    const root = this.conversationRoot(userId, eventId)
    const row = this.one('SELECT goal_id FROM message_goal_link WHERE user_id = ? AND message_id = ? ORDER BY goal_id LIMIT 1',
      userId, `msg:${userId}:${root}`)
    return row === undefined ? undefined : this.text(row.goal_id)
  }
  /** Checks the original input even if a worker re-reads a newer version number before committing. */
  isCurrentChatInput(userId: string, eventId: string, goalId?: string): boolean {
    const source = this.getMessage(userId, `msg:${userId}:${eventId}`)
    if (!source || source.audience !== 'conversation' || source.role !== 'user' || source.seq <= this.workspace(userId).messageSeq) return false
    if (this.isGoalDeleted(goalId) || this.isGoalDeleted(this.goalForMessage(userId, source.id))) return false
    if (goalId !== undefined) {
      this.assertGoalOwner(userId,goalId)
      return !this.one(`SELECT 1 FROM message m JOIN message_goal_link l ON l.message_id=m.id AND l.goal_id=?
        WHERE m.user_id=? AND m.audience='conversation' AND m.direction='inbound' AND m.role='user' AND m.seq>? LIMIT 1`,goalId,userId,source.seq)
    }
    return !this.conversationMessages(userId,eventId).some(message => message.audience === 'conversation' && message.direction === 'inbound' && message.role === 'user' && message.seq > source.seq)
  }
  /** The last reset's immutable cutoff, shared by the inbox, memory and workspace projection. */
  workspace(userId: string): { version: number; afterSeq: number; messageSeq: number } {
    const row = this.one('SELECT value FROM meta WHERE key=?', `workspace_reset:${userId}`)
    return row ? JSON.parse(String(row.value)) : { version: 0, afterSeq: 0, messageSeq: 0 }
  }

  /** Current chat work is proved by its persisted message, and background work by its active goal. */
  isWorkspaceWorkCurrent(userId: string, eventId?: string, goalId?: string): boolean {
    const eventGoalId = eventId === undefined ? undefined : this.goalForEvent(userId, eventId)
    if (this.isGoalDeleted(goalId) || this.isGoalDeleted(eventGoalId)) return false
    const workspace = this.workspace(userId)
    if (workspace.version === 0) return true
    const message = eventId && this.getMessage(userId, `msg:${userId}:${eventId}`)
    if (message) return message.seq > workspace.messageSeq
    return goalId !== undefined && this.getGoal(userId, goalId)?.status === 'active'
  }

  isGoalDeleted(goalId?: string): boolean {
    return goalId !== undefined && !!this.one('SELECT 1 FROM meta WHERE key=?', GOAL_DELETED_PREFIX + goalId)
  }

  /** The durable association also covers the conversation that created the goal. */
  goalForEvent(userId: string, eventId: string): string | undefined {
    const event = this.findInboxEvent(userId, eventId)
    return event?.goalId ?? (event?.taskId ? this.getTask(userId, event.taskId)?.goalId : undefined) ??
      this.goalForMessage(userId, `msg:${userId}:${eventId}`)
  }

  private goalForMessage(userId: string, messageId: string): string | undefined {
    const row = this.one('SELECT goal_id FROM message_goal_link WHERE user_id=? AND message_id=? ORDER BY goal_id LIMIT 1',
      userId, messageId)
    return row ? this.text(row.goal_id) : undefined
  }

  private deletedGoalDetail(userId: string, goalId: string): GoalDetail {
    const {id, currentRevision, createdAt, updatedAt} = this.assertGoalOwner(userId, goalId)
    return {
      goal: {id, userId, domain: 'custom', status: 'archived', currentRevision, createdAt, updatedAt},
      revision: {goalId, userId, revision: currentRevision, status: 'archived', title: '已删除的目标', createdAt: updatedAt},
      tasks: [], recentChangesets: [], dataSources: [],
    }
  }

  private goalConversationId(userId: string, originEventId?: string): string | undefined {
    const origin = originEventId ? this.getMessage(userId, `msg:${userId}:${originEventId}`) : undefined
    const root = origin?.role === 'user' ? origin.causationId ?? origin.eventId : undefined
    return root && EVENT_ID_SHAPE.test(root) ? root : undefined
  }

  deleteGoal(userId: string, goalId: string, requestId: string, expectedVersion: number, ticketIds: () => string[]) {
    return this.atomic(() => {
      const goal = this.assertGoalOwner(userId, goalId)
      if (this.workspace(userId).version !== expectedVersion) return undefined
      const receiptKey = goalDeleteReceiptPrefix(userId) + requestId
      const previous = this.one('SELECT value FROM meta WHERE key=?', receiptKey)
      if (previous && previous.value !== goalId) return undefined
      if (!this.isGoalDeleted(goalId)) {
        if (goal.status !== 'active') throw new OwnershipError()
        this.enqueueWorkspaceTicketCleanup(userId, ticketIds())
        for (const row of this.all("SELECT id FROM user_task WHERE user_id=? AND goal_id=? AND status='open'", userId, goalId)) {
          this.appendTaskRevision({ userId, taskId: this.text(row.id), status: 'cancelled', scheduledAt: null, originEventId: requestId })
        }
        const revision = this.currentGoalRevision(goalId)
        this.appendGoalRevision({ userId, goalId, title: revision?.title ?? '', metric: revision?.metric,
          context: revision?.context, status: 'archived', originEventId: requestId })
        this.raiseInputVersion(userId, goalId, requestId)
        this.run("UPDATE delivery SET status='filtered',last_error='goal_deleted' WHERE user_id=? AND status IN ('pending','failed') AND (" +
          "event_id IN (SELECT e.event_id FROM event_inbox e LEFT JOIN user_task t ON t.id=e.task_id AND t.user_id=e.user_id " +
          "WHERE e.user_id=? AND (e.goal_id=? OR t.goal_id=?)) OR " +
          "event_id IN (SELECT m.event_id FROM message m JOIN message_goal_link l ON l.message_id=m.id WHERE l.user_id=? AND l.goal_id=?))",
          userId, userId, goalId, goalId, userId, goalId)
        this.run('DELETE FROM health_review_schedule WHERE user_id=? AND goal_id=?', userId, goalId)
        this.run('DELETE FROM goal_progress WHERE user_id=? AND goal_id=?', userId, goalId)
        // ATS-216: deleting a goal invalidates the staged images of its own messages; other goals keep theirs.
        this.dropChatImages(userId, goalId)
        this.run('INSERT INTO meta(key,value) VALUES(?,?)', GOAL_DELETED_PREFIX + goalId, userId)
        this.appendSync({userId, goalId, kind: 'goal_updated', payload: {deleted: true}})
      }
      this.run('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)', receiptKey, goalId)
      return {request_id: requestId, goal_id: goalId, workspace_version: expectedVersion,
        conversation_id: this.goalConversationId(userId, goal.originEventId)}
    })
  }

  private enqueueWorkspaceTicketCleanup(userId: string, ticketIds: string[]): void {
    for (const ticketId of ticketIds) {
      this.run('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)', WORKSPACE_TICKET_CLEANUP_PREFIX + ticketId, userId)
    }
  }

  /** Resets an authenticated user's workspace and persists the receipt and cleanup together. */
  resetWorkspace(userId: string, requestId: string, expectedVersion: number, ticketIds?: () => string[]) {
    return this.atomic(() => {
      this.assertUser(userId)
      const key = `workspace_reset_receipt:${userId}:${requestId}`
      const previous = this.one('SELECT value FROM meta WHERE key=?', key)
      const current = this.workspace(userId)
      if (previous) {
        const receipt = JSON.parse(String(previous.value)) as { version: number; afterSeq: number }
        return receipt.version === expectedVersion + 1 ? receipt : undefined
      }
      if (current.version !== expectedVersion) return undefined
      this.enqueueWorkspaceTicketCleanup(userId, ticketIds?.() ?? [])
      const originEventId = requestId
      for (const row of this.all("SELECT id FROM user_task WHERE user_id=? AND status='open'", userId)) {
        this.appendTaskRevision({ userId, taskId: this.text(row.id), status: 'cancelled', scheduledAt: null, originEventId })
      }
      for (const row of this.all("SELECT id FROM goal WHERE user_id=? AND status='active'", userId)) {
        const goalId = this.text(row.id)
        const revision = this.currentGoalRevision(goalId)
        this.appendGoalRevision({ userId, goalId, title: revision?.title ?? '', metric: revision?.metric,
          context: revision?.context, status: 'archived', originEventId })
        this.raiseInputVersion(userId, goalId, originEventId)
      }
      this.run("UPDATE delivery SET status='filtered',last_error='workspace_reset' WHERE user_id=? AND status IN ('pending','failed')", userId)
      // ATS-216: a reset invalidates every staged image of the account, so an old reference stops resolving.
      this.dropChatImages(userId)
      this.run('DELETE FROM health_review_schedule WHERE user_id=?', userId)
      this.run('DELETE FROM goal_progress WHERE user_id=?', userId)
      this.memory.retirePending(userId, new Date().toISOString())
      const messageSeq = Number(this.scalar('SELECT COALESCE(MAX(seq),0) FROM message WHERE user_id=?', userId))
      // Reserve a new sync sequence even for an empty workspace, including native reminder reconciliation.
      const version = current.version + 1
      const afterSeq = this.appendSync({ userId, kind: 'workspace_reset', payload: { version } })
      this.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', `workspace_reset:${userId}`, JSON.stringify({ version, afterSeq, messageSeq }))
      const receipt = { version, afterSeq }
      this.run('INSERT INTO meta(key,value) VALUES(?,?)', key, JSON.stringify(receipt))
      return receipt
    })
  }

  pendingWorkspaceTicketCleanup(): { ticketId: string; userId: string }[] {
    return this.all('SELECT key,value FROM meta WHERE key GLOB ? ORDER BY rowid LIMIT 100', WORKSPACE_TICKET_CLEANUP_PREFIX + '*')
      .map(row => ({ ticketId: this.text(row.key).slice(WORKSPACE_TICKET_CLEANUP_PREFIX.length), userId: this.text(row.value) }))
  }

  finishWorkspaceTicketCleanup(ticketIds: string[]): void {
    this.run('DELETE FROM meta WHERE key IN (SELECT ? || value FROM json_each(?))', WORKSPACE_TICKET_CLEANUP_PREFIX, JSON.stringify(ticketIds))
  }

  refreshOccurrenceDeadlines(userId:string,now:string) {
    this.atomic(()=>{
      const advanced=this.occurrences.advance(userId,now,taskId=>{
        // A reminder cannot perform the exercise. Reuse the existing user
        // schedule and invalidate any still-running legacy reminder dispatch.
        const task=this.assertTaskOwner(userId,taskId)
        this.triggers.put(task,{kind:'time',actor:'user',capability:'reminder'},this.inputVersion(task.goalId))
      })
      const walks=new Set<string>()
      for(const row of advanced) {
        if(row.id && this.occurrences.byId(userId,String(row.task_id),String(row.id))?.walking)
          walks.add(String(row.task_id))
      }
      for(const taskId of walks)this.reconcileWalking(userId,{taskId})
      const expired=this.occurrences.expire(userId,now)
      for (const row of [...advanced,...expired]) {
        const task=this.assertTaskOwner(userId,String(row.task_id))
        this.appendSync({userId,goalId:task.goalId,taskId:task.id,kind:'task_updated',
          payload:{task_id:task.id,goal_id:task.goalId,status:task.status,revision:task.currentRevision,
            ...(row.id?{occurrence_id:row.id}:{}),...(row.legacy_event_id?{legacy_completion_event_id:row.legacy_event_id}:{})}})
      }
      this.links.reconcile(this,userId)
      this.coordination.reconcile(userId,now)
    })
  }

  /** Current display boundaries are workspace facts, including days without any phone events. */
  displayClock(userId:string) {
    const serverTime=new Date().toISOString()
    const row=this.one(`WITH active AS (SELECT t.id FROM user_task t JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND t.status='open' AND g.status='active'), boundaries(at) AS (
      SELECT j.value FROM task_occurrence o JOIN active ON active.id=o.task_id, json_each(o.arrangement) j
        WHERE o.result='pending' AND o.slot NOT LIKE 'retired:%' AND j.key IN ('prepare_at','action_at','action_until','confirm_until')
      UNION ALL SELECT d.end_at FROM task_step_day d JOIN active ON active.id=d.task_id
      UNION ALL SELECT n.end_at FROM task_sleep_night n JOIN active ON active.id=n.task_id
      UNION ALL SELECT n.start_at FROM task_sleep_night n JOIN active ON active.id=n.task_id
      UNION ALL SELECT h.start_at FROM task_health_day h JOIN active ON active.id=h.task_id
      UNION ALL SELECT h.end_at FROM task_health_day h JOIN active ON active.id=h.task_id
      UNION ALL SELECT s.expires_at FROM task_suggestion s JOIN goal g ON g.id=s.goal_id
        WHERE s.user_id=? AND g.status='active' AND s.state='pending'
      UNION ALL SELECT p.valid_until FROM goal_progress p JOIN goal g ON g.id=p.goal_id
        WHERE p.user_id=? AND g.status='active' AND p.text IS NOT NULL)
      SELECT at FROM boundaries WHERE julianday(at)>julianday(?) ORDER BY julianday(at) LIMIT 1`,userId,userId,userId,serverTime)
    return {serverTime,nextBoundary:row?String(row.at):null}
  }

  /** The notification inventory covers every open task, independently of the goal history page. */
  notificationPlan(userId:string) {
    const rows=this.all(`SELECT t.* FROM user_task t JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND g.status='active' AND t.status='open' ORDER BY t.goal_id,t.id`,userId)
    return {userId,complete:true,tasks:rows.map(row=>{
      const {id,goalId,currentRevision,content,status,scheduledAt,reminderPlan,trigger,occurrence,additionalOccurrences}=this.taskRow(row)
      return {id,goalId,currentRevision,content,status,scheduledAt,reminderPlan,trigger,occurrence,additionalOccurrences}
    })}
  }

  private readonly refreshedExecutionHistoryUsers=new Set<string>()

  /** Reproject old cached private-task histories through the ordinary sync stream, once per task. */
  private refreshPrivateExecutionHistory(userId:string):void {
    if(this.refreshedExecutionHistoryUsers.has(userId))return
    this.atomic(()=>{
      const tasks=this.all(`SELECT DISTINCT o.goal_id,o.task_id FROM sync_outbox o
        JOIN user_task t ON t.id=o.task_id AND t.user_id=o.user_id AND t.goal_id=o.goal_id
        WHERE o.user_id=? AND o.kind='task_updated' AND json_type(o.payload,'$.execution_failure')='object'
        AND EXISTS(SELECT 1 FROM source_state_read r
          WHERE r.user_id=o.user_id AND r.goal_id=o.goal_id AND r.task_id=o.task_id)
        AND NOT EXISTS(SELECT 1 FROM sync_outbox previous
          WHERE previous.user_id=o.user_id AND previous.goal_id=o.goal_id AND previous.task_id=o.task_id
          AND previous.kind='task_updated' AND json_extract(previous.payload,'$.execution_history_refresh')=1)`,userId)
      for(const row of tasks)this.appendSync({userId,goalId:String(row.goal_id),taskId:String(row.task_id),
        kind:'task_updated',payload:{task_id:row.task_id,execution_history_refresh:1}})
    })
    this.refreshedExecutionHistoryUsers.add(userId)
  }

  /** Rebuilds a phone cache from durable rows; payloads expose business data only, never execution credentials. */
  workspaceSync(userId: string, afterSeq: number, limit: number, conversationVersion = 1): Page<SyncItem> {
    this.refreshPrivateExecutionHistory(userId)
    this.refreshOccurrenceDeadlines(userId,new Date().toISOString())
    const page = this.syncPage(userId, afterSeq, limit)
    const goals=new Map<string,GoalDetail>()
    return { ...page, items: page.items.map(item => {
      const message = item.messageId === undefined ? undefined : this.getMessage(userId, item.messageId)
      const goalId = item.goalId ?? (message && this.goalForMessage(userId, message.id))
      if (goalId && this.isGoalDeleted(goalId)) {
        let snapshot = goals.get(goalId)
        if (!snapshot) {
          snapshot = this.deletedGoalDetail(userId, goalId)
          goals.set(goalId, snapshot)
        }
        const root = message?.causationId ?? (message?.role === 'user' ? message.eventId : undefined)
        const conversation_id = root && EVENT_ID_SHAPE.test(root)
          ? root : this.goalConversationId(userId, this.getGoal(userId, goalId)?.originEventId)
        return { seq: item.seq, userId, goalId, kind: 'goal_updated', createdAt: item.createdAt,
          payload: { deleted: true, snapshot, conversation_id } }
      }
      if (item.goalId && !goals.has(item.goalId)) {
        const detail=this.readGoalDetail(userId,item.goalId)
        detail.recentChangesets=detail.recentChangesets.flatMap(change=>{
          if (!Array.isArray(change.ops)) return [change]
          const ops=change.ops.filter(op=>op?.op!=='progress.record'&&op?.op!=='progress.clear')
          return ops.length ? [{...change,ops}] : []
        })
        goals.set(item.goalId,detail)
      }
      const snapshot=item.goalId ? {snapshot:goals.get(item.goalId)!} : {}
      const payload = { ...item.payload as Record<string,unknown> }
      delete payload.execution_history_refresh
      const failure=payload.execution_failure as {reason?:unknown;at?:unknown}|undefined
      if(failure&&typeof failure.reason==='string'&&typeof failure.at==='string')
        payload.execution_failure={reason:failure.reason,at:failure.at}
      if (item.kind==='task_updated' && item.taskId && typeof payload.occurrence_id==='string') {
        const occurrence=this.occurrences.byId(userId,item.taskId,payload.occurrence_id)
        const task=this.getTask(userId,item.taskId)
        if (occurrence && task?.goalId===item.goalId) {
          payload.changed_task={...task,additionalOccurrences:undefined,occurrence}
        }
      }
      // A historical model-labelled ask has no host authority to alert a person. Project safely without
      // mutating its original audit/outbox row or refreshing the notification's age.
      if (message && this.one("SELECT 1 FROM message_audience_audit WHERE user_id=? AND message_id=? UNION ALL SELECT 1 FROM health_dispatch WHERE user_id=? AND 'followup_'||event_id=? AND json_extract(result,'$.outcome')='ask' LIMIT 1",userId,message.id,userId,message.eventId)) payload.classification_only=true
      // Old clients cannot understand an audience or remove cached messages. Keep the original sequence so
      // pagination/ack stay sound, but never forward new internal wording to them. An upgraded client replays.
      if (message?.audience === 'background' && conversationVersion !== 1) return {
        ...item, kind: 'changeset_note' as const, payload: snapshot,
      }
      return { ...item, payload: { ...payload, ...snapshot,
        ...(message === undefined ? {} : { message, audience: message.audience }) } }
    }) }
  }

  /** Host-only, evidence-backed correction of known development events. Bodies, goal/task state and inbox
   * receipts stay immutable. No API or Worker tool exposes this operation. Shared conversation roots are NOT
   * followed: a later real user message may share the root but is never a descendant answer to this input. */
  isolateDevelopmentEvents(userId: string, eventIds: readonly string[], evidenceRef: string, options: { dryRun?: boolean } = {}): { changed: string[] } {
    if (!eventIds.length || eventIds.length > 100 || typeof evidenceRef !== 'string' || !evidenceRef.trim() || evidenceRef.length > 1000)
      throw new Error('explicit development events and evidence are required')
    return this.atomic(() => {
      const changed: string[] = []
      for (const eventId of new Set(eventIds)) {
        const source = this.getMessage(userId, `msg:${userId}:${eventId}`)
        const inbox = this.findInboxEvent(userId, eventId)
        if (!source || !inbox || inbox.status !== 'accepted' || inbox.eventType !== 'along.user_message' || source.role !== 'user') throw new OwnershipError()
        const rows = this.all(`SELECT DISTINCT m.* FROM message m WHERE m.user_id=? AND (
          m.id=? OR (m.role='assistant' AND m.direction='outbound' AND m.reply_to_message_id=?) OR m.id IN (
            SELECT o.message_id FROM sync_outbox o JOIN changeset c ON c.id=o.changeset_id
            WHERE o.user_id=? AND c.user_id=? AND c.trigger_event_id=? AND o.kind='message'
          ) OR m.event_id IN (
            SELECT 'out:'||r.ticket_id||':'||r.assignment_id FROM run_record r WHERE r.user_id=? AND r.trigger_event_id=?
          )) ORDER BY m.seq`, userId, source.id, source.id, userId, userId, eventId, userId, eventId)
        for (const row of rows) {
          const message = this.messageRow(row)
          if (message.audience === 'background' || changed.includes(message.id)) continue
          if (options.dryRun) { changed.push(message.id); continue }
          this.run('INSERT INTO message_audience_audit(message_id,user_id,source_event_id,evidence_ref,previous_audience,created_at) VALUES(?,?,?,?,?,?)',
            message.id, userId, eventId, evidenceRef, message.audience, new Date().toISOString())
          this.run("UPDATE message SET audience='background' WHERE id=? AND user_id=?", message.id, userId)
          const prior = this.one("SELECT * FROM sync_outbox WHERE user_id=? AND message_id=? AND kind='message' ORDER BY seq DESC LIMIT 1", userId, message.id)
          const item = prior && this.syncRow(prior)
          this.appendSync({ userId, kind:'message', messageId:message.id,
            goalId:item?.goalId, taskId:item?.taskId, changesetId:item?.changesetId,
            payload:{ ...item?.payload as Record<string,unknown>, audience:'background', classification_only:true } })
          changed.push(message.id)
        }
      }
      return { changed }
    })
  }
  /** Links one message to many goals without copying the body (BC-08-08); every goal must belong to the message's user. */
  linkMessageToGoals(messageId: string, goalIds: readonly string[], relation: 'direct' | 'derived'): void {
    this.atomic(() => {
      const message = this.one('SELECT user_id FROM message WHERE id = ?', messageId)
      if (message === undefined) throw new OwnershipError()
      const userId = this.text(message.user_id)
      for (const goalId of goalIds) {
        const goal = this.one('SELECT user_id FROM goal WHERE id = ?', goalId)
        if (goal === undefined || this.text(goal.user_id) !== userId) throw new OwnershipError()
        this.run('INSERT INTO message_goal_link (message_id, goal_id, user_id, relation) VALUES (?, ?, ?, ?) ON CONFLICT(message_id, goal_id) DO NOTHING',
          messageId, goalId, userId, relation)
      }
    })
  }

  // ---- paged reads (every read checks ownership itself; BC-07-05) --------------------------------------------------------

  /** Goals newest first, keyset-paged by `(updated_at, id)`. */
  listGoals(userId: string, cursor: PageCursor = { limit: 50 }): Page<GoalRow> {
    const limit = pageLimit(cursor.limit)
    const key = decodeKeyCursor(cursor.cursor)
    const rows = key === undefined
      ? this.all('SELECT * FROM goal WHERE user_id=? AND NOT EXISTS (SELECT 1 FROM meta WHERE key=?||goal.id) ORDER BY updated_at DESC,id DESC LIMIT ?', userId, GOAL_DELETED_PREFIX, limit)
      : this.all('SELECT * FROM goal WHERE user_id=? AND NOT EXISTS (SELECT 1 FROM meta WHERE key=?||goal.id) AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC,id DESC LIMIT ?',
        userId, GOAL_DELETED_PREFIX, key[0], key[0], key[1], limit)
    const items = rows.map(row => this.goalRow(row))
    const last = items.at(-1)
    return { items, nextCursor: items.length === limit && last ? encodeKeyCursor(last.updatedAt, last.id) : undefined }
  }
  /** Goal detail: current revision, the goal's tasks, and the most recent change notes. */
  goalDetail(userId: string, goalId: string): GoalDetail {
    if (this.isGoalDeleted(goalId)) return this.deletedGoalDetail(userId, goalId)
    this.refreshOccurrenceDeadlines(userId,new Date().toISOString())
    return this.readGoalDetail(userId,goalId)
  }
  goalProgress(userId: string, goalId: string): GoalProgressEvidence | undefined {
    if (this.assertGoalOwner(userId, goalId).status !== 'active') return undefined
    const row = this.one('SELECT * FROM goal_progress WHERE user_id=? AND goal_id=? AND text IS NOT NULL', userId, goalId)
    if (!row || (row.valid_until !== null && Date.parse(String(row.valid_until)) <= Date.now())) return undefined
    return { text: String(row.text), occurredAt: String(row.occurred_at),
      ...(row.valid_until === null ? {} : { validUntil: String(row.valid_until) }),
      sourceKind: row.source_kind === 'health' ? 'health' : 'chat', sourceId: String(row.source_id) }
  }
  progressDuplicatesTask(userId: string, goalId: string, text: string): boolean {
    return this.hasMatchingTaskProgress(userId,goalId,text,this.snapshotTasks(userId,goalId),this.links.notes(userId,goalId))
  }
  private hasMatchingTaskProgress(userId:string,goalId:string,text:string,
    tasks:ReturnType<AlongStore['snapshotTasks']>,notes:string[]):boolean {
    if (notes.some(note=>sameProgressText(text,note))) return true
    return tasks.some(task => task.status!=='cancelled' &&
      (sameProgressText(text,task.content.split('\n')[0]!) ||
        task.execution.records.some(record => {
          if (record.summary && sameProgressText(text,record.summary)) return true
          if (!record.recommendationEventId) return false
          const result=this.one(`SELECT json_extract(o.payload,'$.recommendation.summary') AS summary FROM sync_outbox o
            JOIN message m ON m.id=o.message_id AND m.user_id=o.user_id
            WHERE o.user_id=? AND o.goal_id=? AND o.task_id=? AND m.event_id=? AND json_valid(o.payload)
            ORDER BY o.seq DESC LIMIT 1`,userId,goalId,task.id,record.recommendationEventId)
          return typeof result?.summary==='string' && sameProgressText(text,result.summary)
        })))
  }
  recordGoalProgress(userId: string, goalId: string, value: GoalProgressEvidence, changesetId?: string): boolean {
    return this.atomic(() => {
      if (this.assertGoalOwner(userId, goalId).status !== 'active') return false
      const result = this.run(`INSERT INTO goal_progress(goal_id,user_id,source_kind,source_id,occurred_at,text,valid_until)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(goal_id) DO UPDATE SET source_kind=excluded.source_kind, source_id=excluded.source_id,
        occurred_at=excluded.occurred_at,text=excluded.text,valid_until=excluded.valid_until
        WHERE goal_progress.user_id=excluded.user_id AND goal_progress.occurred_at<excluded.occurred_at
          AND (goal_progress.text IS NULL OR (goal_progress.source_id<>excluded.source_id
            AND (excluded.source_kind<>'health' OR goal_progress.source_kind<>'health'
              OR goal_progress.valid_until IS NOT excluded.valid_until)))`,
      goalId,userId,value.sourceKind,value.sourceId,value.occurredAt,value.text,value.validUntil)
      if (Number(result.changes) === 0) return false
      this.appendSync({userId,goalId,changesetId,kind:'goal_updated',payload:{}})
      return true
    })
  }
  showsStepsInTasks(userId: string, goalId: string, windowEnd: string): boolean {
    this.assertGoalOwner(userId, goalId)
    return !!this.one(`SELECT 1 FROM task_step_day d JOIN user_task t ON t.id=d.task_id
      WHERE t.user_id=? AND t.goal_id=? AND t.status<>'cancelled' AND julianday(d.end_at)=julianday(?) LIMIT 1`,
    userId,goalId,windowEnd)
  }
  clearGoalProgress(userId: string, goalId: string, occurredAt: string, sourceId?: string, changesetId?: string): boolean {
    return this.atomic(() => {
      this.assertGoalOwner(userId, goalId)
      const result = this.run(`UPDATE goal_progress SET text=NULL,valid_until=NULL,occurred_at=MAX(occurred_at,?)
        WHERE user_id=? AND goal_id=? AND text IS NOT NULL AND (? IS NULL OR source_id=?)`,
      occurredAt,userId,goalId,sourceId,sourceId)
      if (Number(result.changes) === 0) return false
      this.appendSync({userId,goalId,changesetId,kind:'goal_updated',payload:{}})
      return true
    })
  }
  private snapshotTasks(userId:string,goalId:string) {
    const recent=this.listTasks(userId,{goalId},{limit:MAX_PAGE}).items
    if (recent.length===MAX_PAGE) {
      const seen=new Set(recent.map(task=>task.id))
      const actionable=this.all(`SELECT t.* FROM user_task t WHERE t.user_id=? AND t.goal_id=? AND t.status='open'
        AND (EXISTS (SELECT 1 FROM task_occurrence o WHERE o.task_id=t.id AND o.result='pending' AND o.slot NOT LIKE 'retired:%')
          OR EXISTS (SELECT 1 FROM task_step_day d WHERE d.task_id=t.id AND d.end_at>?)
          OR EXISTS (SELECT 1 FROM task_sleep_night n WHERE n.task_id=t.id AND n.end_at>?)
          OR EXISTS (SELECT 1 FROM task_health_day h WHERE h.task_id=t.id AND h.end_at>?)
          OR (NOT EXISTS (SELECT 1 FROM task_trigger r WHERE r.task_id=t.id AND json_extract(r.definition,'$.actor')='agent')
            AND NOT EXISTS (SELECT 1 FROM task_occurrence WHERE task_id=t.id
              UNION ALL SELECT 1 FROM task_step_day WHERE task_id=t.id
              UNION ALL SELECT 1 FROM task_sleep_night WHERE task_id=t.id
              UNION ALL SELECT 1 FROM task_health_day WHERE task_id=t.id)))`,userId,goalId,new Date().toISOString(),new Date().toISOString(),new Date().toISOString())
      for(const row of actionable) if(!seen.has(String(row.id))) recent.push(this.taskRow(row))
    }
    return recent.map(task=>({...task,execution:taskExecution(this.db,this.sources,userId,task)}))
  }
  private readGoalDetail(userId:string,goalId:string):GoalDetail {
    return this.atomic(() => {
      const progress=this.goalProgress(userId,goalId)
      const tasks=this.snapshotTasks(userId,goalId),linkedProgress=this.links.notes(userId,goalId)
      const metric=this.currentGoalRevision(goalId)?.metric as {type?: string} | undefined
      const alreadyShown=progress && (this.hasMatchingTaskProgress(userId,goalId,progress.text,tasks,linkedProgress) ||
        progress.sourceKind==='health' && metric?.type==='steps' && progress.validUntil && this.showsStepsInTasks(userId,goalId,progress.validUntil))
      const latestProgress=progress&&!alreadyShown?{text:progress.text,occurredAt:progress.occurredAt,
        ...(progress.validUntil?{validUntil:progress.validUntil}:{})}:undefined
      return {
        hasAutomaticTasks: Boolean(this.one(`SELECT 1 FROM task_trigger r JOIN user_task t ON t.id=r.task_id
          WHERE r.user_id=? AND t.user_id=r.user_id AND t.goal_id=? AND t.status!='cancelled'
          AND json_extract(r.definition,'$.actor')='agent' LIMIT 1`,userId,goalId)),
        decisionIssues:this.issues.affected(userId,goalId),linkedProgress,suggestions:this.suggestions.visible(userId,goalId,new Date().toISOString()),
        ...(latestProgress?{latestProgress}:{}),
        occurrenceContract:1 as const,goal: this.assertGoalOwner(userId, goalId),
        revision: this.currentGoalRevision(goalId),
        tasks,
        recentChangesets: this.changeSetsByGoal(userId, goalId, { limit: 5 }).items,
        dataSources: this.goalDataSources(userId, goalId),
      }
    })
  }
  /** Display recommendations are scoped to a goal; they never grant access to an account. */
  goalDataSources(userId: string, goalId: string): GoalDataSource[] {
    const goal=this.assertGoalOwner(userId,goalId)
    const row=this.one('SELECT sources FROM goal_data_sources WHERE goal_id=? AND user_id=?',goalId,userId)
    const sources=row?recommendedSources(JSON.parse(String(row.sources))):[]
    const health=this.health.state(goalId)
    if (!sources.some(source=>source.provider==='apple-health') && (goal.domain==='health'||
        health?.inputVersion===this.inputVersion(goalId)&&health.types.length>0)) {
      sources.push({provider:'apple-health',status:'recommended',reason:'此目标需要所选健康摘要，用于评估和跟进安排。'})
    }
    return sources
  }
  /** Shares the goal writer's transaction. Host callers must establish current chat/version scope first. */
  replaceGoalDataSources(userId: string, goalId: string, input: DataSourceInput[]): boolean {
    return this.atomic(()=>{
      if(this.assertGoalOwner(userId,goalId).status!=='active')throw new Error('data sources require an active goal')
      const sources=recommendedSources(input).map(({provider,reason})=>({provider,reason}))
      const serialized=JSON.stringify(sources)
      const previous=this.one('SELECT sources FROM goal_data_sources WHERE goal_id=? AND user_id=?',goalId,userId)
      if((previous?String(previous.sources):'[]')===serialized)return false
      this.run('INSERT INTO goal_data_sources(goal_id,user_id,sources,updated_at) VALUES(?,?,?,?) ON CONFLICT(goal_id) DO UPDATE SET sources=excluded.sources,updated_at=excluded.updated_at',
        goalId,userId,serialized,new Date().toISOString())
      if (!sources.some(source => source.provider === 'okx')) this.sources.clearTradingWindows(userId, goalId)
      this.appendSync({userId,goalId,kind:'goal_updated',payload:{}})
      return true
    })
  }
  /** Product execution evidence, separate from worker assignment/run audit. */
  taskExecution(userId: string, taskId: string): TaskExecutionSummary {
    const task = this.assertTaskOwner(userId, taskId)
    return taskExecution(this.db, this.sources, userId, task)
  }
  /** Shared with activation so the task card and the executor see the same prerequisite. */
  taskCompletionCondition(userId:string,goalId:string,dependentId:string,taskId:string) {
    const task=this.one(`SELECT p.status,p.completed_feedback_event_id,d.created_at AS dependent_created_at
      FROM user_task p JOIN user_task d ON d.user_id=p.user_id AND d.goal_id=p.goal_id
      WHERE p.id=? AND d.id=? AND p.user_id=? AND p.goal_id=? AND p.status!='cancelled'`,taskId,dependentId,userId,goalId)
    const waiting={ready:false,token:'',reason:'等待前置任务完成'}
    if (!task) return waiting
    const created=this.text(task.dependent_created_at)
    const recurringReminder=this.occurrences.projected(taskId)[0]?.reminderRepeat
    const reminder=recurringReminder ? this.occurrences.latestReminderCompletion(userId,taskId,created) : undefined
    const completed=recurringReminder ? reminder&&{id:String(reminder.id),completionEventId:String(reminder.event_id),
      completedAt:String(reminder.completed_at),createdAt:String(reminder.completed_at),outcome:'completed'}
      : this.triggers.dependencyFact(userId,taskId)
    if (completed) {
      if (this.health.daily(taskId) && Date.parse(completed.completedAt??completed.createdAt)<Date.parse(created))
        return {...waiting,reason:'等待前置周期任务本次完成'}
      return {ready:true,token:`completed:${completed.id}:${completed.completionEventId??completed.outcome}`}
    }
    if (task.status==='done' && task.completed_feedback_event_id)
      return {ready:true,token:`completed:${taskId}:${task.completed_feedback_event_id}`}
    const activity=this.occurrences.completedActivity(userId,taskId,created)
    return activity ? {ready:true,token:`activity:${activity}`} : waiting
  }
  /** Tasks newest first, optionally filtered by goal (ownership-checked) and status. */
  listTasks(userId: string, filter: TaskFilter = {}, cursor: PageCursor = { limit: 50 }): Page<TaskRow> {
    const limit = pageLimit(cursor.limit)
    if (filter.goalId !== undefined) this.assertGoalOwner(userId, filter.goalId)
    const conditions = ['user_id = ?', 'NOT EXISTS (SELECT 1 FROM meta WHERE key=?||user_task.goal_id)'], values: unknown[] = [userId, GOAL_DELETED_PREFIX]
    if (filter.goalId !== undefined) { conditions.push('goal_id = ?'); values.push(filter.goalId) }
    if (filter.automatic) {
      conditions.push(`status!='cancelled' AND EXISTS (SELECT 1 FROM task_trigger r
        WHERE r.task_id=user_task.id AND r.user_id=user_task.user_id AND json_extract(r.definition,'$.actor')='agent'
        AND (?=0 OR r.state NOT IN ('settled','cancelled')))`)
      values.push(filter.status==='open'?1:0)
    }
    if (filter.history&&!filter.automatic) {
      const now=new Date().toISOString()
      this.refreshOccurrenceDeadlines(userId,now)
      const key=decodeKeyCursor(cursor.cursor)
      const rows=this.all(`SELECT * FROM (
        SELECT t.*,o.id AS occurrence_id,COALESCE(json_extract(o.arrangement,'$.scheduled_at'),t.updated_at) AS history_at,
          COALESCE(o.id,t.id) AS history_id FROM user_task t JOIN goal g ON g.id=t.goal_id LEFT JOIN (
            SELECT task_id,id,result,arrangement,NULL AS end_at FROM task_occurrence
            UNION ALL SELECT task_id,id,result,json_object('scheduled_at',start_at),end_at FROM task_step_day
            UNION ALL SELECT task_id,id,result,json_object('scheduled_at',start_at),end_at FROM task_sleep_night
            UNION ALL SELECT task_id,id,result,json_object('scheduled_at',start_at),end_at FROM task_health_day
          ) o ON o.task_id=t.id
        WHERE t.user_id=? AND (? IS NULL OR t.goal_id=?) AND NOT EXISTS (SELECT 1 FROM meta WHERE key=?||t.goal_id) AND
          ((o.id IS NULL AND (t.status IN ('done','cancelled') OR EXISTS (SELECT 1 FROM task_trigger r
              WHERE r.task_id=t.id AND json_extract(r.definition,'$.actor')='agent' AND r.state IN ('settled','cancelled'))
            OR (t.status='open' AND g.status='active' AND t.scheduled_at IS NOT NULL AND EXISTS (
              SELECT 1 FROM task_trigger r JOIN task_reminder_plan p ON p.task_id=r.task_id
              WHERE r.task_id=t.id AND json_extract(r.definition,'$.actor')='user' AND json_extract(r.definition,'$.kind')='time'
                AND COALESCE(json_array_length(r.definition,'$.conditions'),0)=0
                AND json_extract(p.plan,'$.state')='scheduled' AND json_extract(p.plan,'$.repeat')='once'
                AND legacy_day_end(t.scheduled_at,COALESCE(json_extract(p.plan,'$.timezone'),(${scheduleSourceZone})))<=?))))
           OR o.result IN ('completed','ignored','missed')
           OR (t.status='open' AND (o.result='unconfirmed' OR
             (o.end_at<=? AND (g.status!='archived' OR o.end_at<=g.updated_at)))))
      ) WHERE (? IS NULL OR (history_at,history_id)<(?,?)) ORDER BY history_at DESC,history_id DESC LIMIT ?`,
        userId,filter.goalId,filter.goalId,GOAL_DELETED_PREFIX,now,now,key?.[0],key?.[0],key?.[1],limit)
      const items=rows.map(row=>{
        const task=this.taskRow(row)
        delete task.additionalOccurrences
        if (row.occurrence_id) task.occurrence=this.occurrences.byId(userId,task.id,String(row.occurrence_id))
        return task
      })
      const last=rows.at(-1)
      return {items,nextCursor:last&&rows.length===limit?encodeKeyCursor(String(last.history_at),String(last.history_id)):undefined}
    }
    if (filter.status !== undefined) { conditions.push('status = ?'); values.push(filter.status) }
    const key = decodeKeyCursor(cursor.cursor)
    if (key !== undefined) { conditions.push('(updated_at < ? OR (updated_at = ? AND id < ?))'); values.push(key[0], key[0], key[1]) }
    values.push(limit)
    const rows = this.all(`SELECT * FROM user_task WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`, ...values)
    const items = rows.map(row => this.taskRow(row))
    const last = items.at(-1)
    return { items, nextCursor: items.length === limit && last ? encodeKeyCursor(last.updatedAt, last.id) : undefined }
  }
  /**
   * Full conversation of one goal, paged backwards from the newest message; each page is ordered by `seq`
   * ascending so it reads chronologically. `beforeSeq`/`cursor` continue into older pages (BC-08-07: order is
   * `seq`, never `occurred_at`).
   */
  messagesByGoal(userId: string, goalId: string, cursor: PageCursor = { limit: 50 }): Page<MessageWithLinks> {
    const limit = pageLimit(cursor.limit)
    return this.atomic(() => {
      this.assertGoalOwner(userId, goalId)
      const before = cursor.beforeSeq ?? decodeSeqCursor(cursor.cursor)
      const rows = (before === undefined
        ? this.all(`SELECT m.* FROM message m JOIN message_goal_link l ON l.message_id = m.id AND l.goal_id = ?
            WHERE m.user_id = ? ORDER BY m.seq DESC LIMIT ?`, goalId, userId, limit)
        : this.all(`SELECT m.* FROM message m JOIN message_goal_link l ON l.message_id = m.id AND l.goal_id = ?
            WHERE m.user_id = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`, goalId, userId, before, limit))
      const items = rows.map(row => this.messageRow(row)).reverse()
        .map(message => ({ ...message,
          goals: this.all('SELECT goal_id, relation FROM message_goal_link WHERE message_id = ? ORDER BY goal_id', message.id)
            .map(link => ({ goalId: this.text(link.goal_id), relation: this.text(link.relation) as 'direct' | 'derived' })) }))
      const oldest = items[0]
      return { items, nextCursor: items.length === limit && oldest ? String(oldest.seq) : undefined }
    })
  }
  /** Worker-facing history: filter trusted conversation and separate task-event facts BEFORE LIMIT. Internal
   * execution/maintenance rows never masquerade as user utterances and cannot consume a conversation page. */
  conversationContextPage(userId:string,goalId:string,beforeSeq?:number,limit=20):Page<MessageRow> {
    this.assertGoalOwner(userId,goalId)
    const size=pageLimit(limit)
    // 重置截止与 inbox / memory / isCurrentChatInput 同口径：resetWorkspace 只归档目标、不删
    // message_goal_link，不加这个下界，重置前的全部对话与任务事实仍会进入 Worker 上下文。
    const cutoff=this.workspace(userId).messageSeq
    const rows=this.all(`SELECT m.* FROM message m WHERE m.user_id=? AND m.seq>? AND (? IS NULL OR m.seq<?) AND (
      (m.audience='conversation' AND EXISTS (SELECT 1 FROM message_goal_link l WHERE l.message_id=m.id AND l.goal_id=?))
      OR EXISTS (SELECT 1 FROM event_inbox e JOIN user_task t ON t.id=COALESCE(e.task_id,json_extract(e.payload,'$.task_id'))
        AND t.user_id=e.user_id WHERE e.user_id=m.user_id AND e.event_id=m.event_id AND t.goal_id=?
        AND e.status='accepted' AND e.event_type='along.message'
        AND COALESCE(e.kind,json_extract(e.payload,'$.kind')) IN ('task.feedback','task.completed','task.ignored','suggestion.accepted','suggestion.ignored'))
      ) ORDER BY m.seq DESC LIMIT ?`,userId,cutoff,beforeSeq,beforeSeq,goalId,goalId,size+1)
    const items=rows.slice(0,size).map(row=>this.messageRow(row)).reverse()
    return {items,...(rows.length>size?{nextCursor:String(items[0]!.seq)}:{})}
  }
  /** Original task feedback from older snapshots may have no message_goal_link; resolve its owned task at read time. */
  taskFeedbackByGoal(userId:string,goalId:string,beforeSeq?:number,limit=50):MessageRow[] {
    this.assertGoalOwner(userId,goalId)
    return this.all(`SELECT m.* FROM message m JOIN event_inbox e ON e.user_id=m.user_id AND e.event_id=m.event_id
      JOIN user_task t ON t.id=COALESCE(e.task_id,json_extract(e.payload,'$.task_id')) AND t.user_id=m.user_id
      WHERE m.user_id=? AND t.goal_id=? AND e.status='accepted' AND e.event_type='along.message'
      AND COALESCE(e.kind,json_extract(e.payload,'$.kind')) IN ('task.feedback','task.completed','task.ignored','suggestion.accepted','suggestion.ignored')
      AND (? IS NULL OR m.seq<?) ORDER BY m.seq DESC LIMIT ?`,userId,goalId,beforeSeq,beforeSeq,pageLimit(limit)).map(row=>this.messageRow(row)).reverse()
  }
  /** ChangeSets of one goal, newest first, keyset-paged by `(created_at, id)` — the「改回去」history. */
  changeSetsByGoal(userId: string, goalId: string, cursor: PageCursor = { limit: 50 }): Page<ChangeSetRow> {
    const limit = pageLimit(cursor.limit)
    return this.atomic(() => {
      this.assertGoalOwner(userId, goalId)
      const key = decodeKeyCursor(cursor.cursor)
      const rows = key === undefined
        ? this.all('SELECT * FROM changeset WHERE goal_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', goalId, userId, limit)
        : this.all(`SELECT * FROM changeset WHERE goal_id = ? AND user_id = ?
            AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
          goalId, userId, key[0], key[0], key[1], limit)
      const items = rows.map(row => this.changeSetRow(row))
      const last = items.at(-1)
      return { items, nextCursor: items.length === limit && last ? encodeKeyCursor(last.createdAt, last.id) : undefined }
    })
  }

  // ---- change sets (written by the changeset module) ---------------------------------------------------------------------

  /** Inserts a ChangeSet row; returns `false` when the user's idempotency key already exists (BC-02-04 replay). */
  saveChangeSet(row: ChangeSetSave): boolean {
    return this.atomic(() => {
      const result = this.run(`INSERT INTO changeset (id, user_id, goal_id, status, base_revision, input_version, applied_revision, idempotency_key,
          trigger_event_id, work_id, ticket_id, assignment_id, reason, ops, derived_from_changeset, created_at, result)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, idempotency_key) DO NOTHING`,
        row.id, row.userId, row.goalId, row.status, row.baseRevision, row.inputVersion, row.appliedRevision, row.idempotencyKey,
        row.triggerEventId, row.workId, row.ticketId, row.assignmentId, row.reason, JSON.stringify(row.ops),
        row.derivedFromChangeset, new Date().toISOString(), jsonOrUndefined(row.result))
      return Number(result.changes) > 0
    })
  }
  /** Backfills `goal_id` / `applied_revision` / `result` after application (goal.create commits insert with `goal_id` NULL). */
  updateChangeSet(id: string, patch: { goalId?: string; appliedRevision?: number; result?: unknown }): void {
    this.atomic(() => {
      this.run('UPDATE changeset SET goal_id = COALESCE(?, goal_id), applied_revision = COALESCE(?, applied_revision), result = COALESCE(?, result) WHERE id = ?',
        patch.goalId, patch.appliedRevision, jsonOrUndefined(patch.result), id)
    })
  }
  /** The row behind a user's idempotency key — the replay source for BC-02-04. */
  changeSetByIdempotencyKey(userId: string, idempotencyKey: string): ChangeSetRow | undefined {
    const row = this.one('SELECT * FROM changeset WHERE user_id = ? AND idempotency_key = ?', userId, idempotencyKey)
    return row === undefined ? undefined : this.changeSetRow(row)
  }
  /** One ChangeSet row by id (owner-checked). */
  getChangeSet(userId: string, changesetId: string): ChangeSetRow | undefined {
    const row = this.one('SELECT * FROM changeset WHERE id = ?', changesetId)
    return row === undefined || this.text(row.user_id) !== userId ? undefined : this.changeSetRow(row)
  }
  /** ChangeSets produced under one work id — the RunRecord tracking link (003 §3). */
  changeSetsByWork(workId: string): ChangeSetRow[] {
    return this.all('SELECT * FROM changeset WHERE work_id = ? ORDER BY created_at, id', workId).map(row => this.changeSetRow(row))
  }

  // ---- health summaries (D5; the receiver derives `adapter`, the store never trusts a client claim) ------------------------

  private invalidateHealthProgress(userId: string, current: HealthSummaryRow): void {
    const candidates = this.all(`SELECT p.goal_id,h.* FROM goal_progress p JOIN health_summary h ON h.id=p.source_id
      JOIN goal g ON g.id=p.goal_id AND g.status='active'
      WHERE p.user_id=? AND h.user_id=p.user_id AND p.source_kind='health' AND p.text IS NOT NULL AND h.type=?`,userId,current.type)
    for (const row of candidates) {
      const goalId=String(row.goal_id), evidence=this.healthRow(row)
      if (Date.parse(current.metricVersion) > Date.parse(evidence.metricVersion) &&
          healthProgressInvalidated(this.currentGoalRevision(goalId)?.metric,evidence,current)) {
        this.clearGoalProgress(userId,goalId,new Date(current.metricVersion).toISOString(),evidence.id)
      }
    }
  }

  /** A notification is an edge, not a projection of every progress update.
   * The outbox survives retries, restarts and corrected measurements. */
  healthCompletionNotice(userId:string,taskId:string,item:ManualOccurrence|undefined) {
    if(!item || item.result!=='completed'||!item.actionEventId||
       !(item.steps||item.sleep||item.health||item.completionSource==='health'))return {}
    const end=item.steps?.endAt??item.sleep?.endAt??item.health?.endAt??item.arrangement.action_until
    if(!end||Date.parse(end)<=Date.now()||Date.parse(item.arrangement.prepare_at)>Date.now())return {}
    const id='completed_'+createHash('sha256').update(JSON.stringify([userId,taskId,item.id])).digest('hex').slice(0,40)
    if(this.one(`SELECT 1 FROM sync_outbox WHERE user_id=? AND task_id=? AND kind='task_updated'
      AND json_extract(payload,'$.notification.event_id')=? LIMIT 1`,userId,taskId,id))return {}
    return {notification:{kind:'task_completed',event_id:id,revision:item.revision,occurrence_id:item.id}}
  }

  /** A verified in-window walk settles the ordinary manual occurrence, in the same transaction as its receipt. */
  reconcileWalking(userId:string,scope:{eventId:string}|{taskId:string}) {
    return this.atomic(()=>{
      const completed:{taskId:string;revision:number}[]=[]
      for (const row of matchingWalks(this.db,userId,scope)) {
        const taskId=String(row.task_id),goalId=String(row.goal_id),evidence=String(row.event_id)
        const item=this.occurrences.byId(userId,taskId,String(row.occurrence_id))!
        this.occurrences.settle(item,'completed',evidence,Number(row.minutes))
        const revision=item.reminderRepeat?this.currentRevision('task',taskId):
          this.appendTaskRevision({userId,taskId,status:'done',originEventId:evidence})
        const settled=this.occurrences.byId(userId,taskId,item.id)
        this.appendSync({userId,goalId,taskId,kind:'task_updated',payload:{
          task_id:taskId,goal_id:goalId,status:item.reminderRepeat?'open':'done',revision,occurrence_id:item.id,
          walking_completion_at:isoTime(String(row.end_at)),walking_completion_event_id:evidence,
          ...this.healthCompletionNotice(userId,taskId,settled)}})
        if(!item.reminderRepeat)completed.push({taskId,revision})
      }
      return completed
    })
  }
  /** Saves one row per summary type, idempotent per `(user, event, type)`; unknown availability is refused. */
  saveHealthSummary(userId: string, envelope: HealthSummaryEvent, adapter: 'known' | 'pending'): void {
    this.atomic(() => {
      if (typeof envelope.eventId !== 'string' || envelope.eventId === '') throw new Error('along health summary event has no event id')
      const summaries = envelope.payload.summaries ?? []
      if (summaries.length === 0) throw new Error('along health summary event carries no summaries')
      const receivedAt = new Date().toISOString()
      for (const summary of summaries) {
        if (!AVAILABILITIES.has(summary.availability)) throw new Error(`unknown health availability ${String(summary.availability)}`)
        const windowStart = summary.window === undefined ? undefined : 'night' in summary.window ? summary.window.night : summary.window.start
        const windowEnd = summary.window === undefined ? undefined : 'night' in summary.window ? summary.window.night : summary.window.end
        const previous = this.latestHealthSummaries(userId).find(row => row.type === summary.type)
        this.run(`INSERT INTO health_summary (id, user_id, type, metric_version, window_start, window_end, timezone, unit, statistic, value,
            availability, summarizer_version, adapter, event_id, received_at, context, superseded)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(id) DO NOTHING`,
          `hs:${userId}:${envelope.eventId}:${summary.type}`, userId, summary.type, summary.metricVersion,
          windowStart, windowEnd, summary.timezone ?? envelope.timezone, summary.unit, summary.statistic,
          jsonOrUndefined(summary.value), summary.availability, summary.summarizerVersion, adapter, envelope.eventId, receivedAt, jsonOrUndefined(summary.context))
        const zone=summary.timezone??envelope.timezone
        if (adapter==='known' && summary.summarizerVersion==='along-health-v1' && summary.availability==='ok' &&
            windowStart && windowEnd && zone &&
            [windowStart,windowEnd,summary.metricVersion].every(at=>Number.isFinite(Date.parse(at)))) {
          const start=new Date(windowStart).toISOString(),end=new Date(windowEnd).toISOString()
          const observedAt=new Date(summary.metricVersion).toISOString()
          if (summary.type==='workout') {
            this.refreshOccurrenceDeadlines(userId,receivedAt)
            this.reconcileWalking(userId,{eventId:envelope.eventId})
          }
          const changes=this.occurrences.health.reconcileHealth(userId,summary.type,observedAt,start,end,zone)
          if (summary.type==='steps'||summary.type==='sleep')
            changes.push(...this.occurrences[summary.type].reconcile(userId,start,end,zone))
          for (const row of changes) {
            const task=this.assertTaskOwner(userId,String(row.task_id))
            this.appendSync({userId,goalId:task.goalId,taskId:task.id,kind:'task_updated',payload:{
              task_id:task.id,goal_id:task.goalId,status:task.status,revision:task.currentRevision,occurrence_id:row.id,
              ...(row.result!=='completed'?this.healthCompletionNotice(userId,task.id,this.occurrences.byId(userId,task.id,String(row.id))):{})}})
          }
        }
        if (summary.summarizerVersion === 'along-health-v1') {
          // A later receive is not a later reading. Unknown -> available may legitimately carry an older observation date.
          const latest = ['weight', 'resting_heart_rate', 'wrist_temperature'].includes(summary.type)
          const orderedWindow = !previous || (latest && (previous.availability !== 'ok' || summary.availability !== 'ok'))
            || Date.parse(windowStart ?? '') >= Date.parse(previous.windowStart ?? '')
          const newer = previous?.summarizerVersion !== 'along-health-v1'
            || Date.parse(summary.metricVersion) >= Date.parse(previous.metricVersion) && orderedWindow
          const currentId = newer ? `hs:${userId}:${envelope.eventId}:${summary.type}` : previous!.id
          this.run(`UPDATE health_summary SET superseded=CASE WHEN id=? THEN 0 ELSE 1 END WHERE user_id=? AND type=?`,
            currentId, userId, summary.type)
          if ((newer || summary.availability==='no_permission') && adapter==='known') {
            const persisted=this.one('SELECT * FROM health_summary WHERE id=?',`hs:${userId}:${envelope.eventId}:${summary.type}`)
            if (persisted) this.invalidateHealthProgress(userId,this.healthRow(persisted))
          }
        }
      }
    })
  }
  /** The current value of each type: the newest non-superseded row per type (superseding is a Stage C concern). */
  latestHealthSummaries(userId: string): HealthSummaryRow[] {
    const rows = this.all('SELECT * FROM health_summary WHERE user_id = ? AND superseded = 0 ORDER BY type, received_at DESC, id', userId)
    const latest: HealthSummaryRow[] = []
    for (const row of rows.map(row => this.healthRow(row))) {
      if (latest.some(item => item.type === row.type)) continue
      latest.push(row)
    }
    return latest
  }

  /** A later authorization denial invalidates even a still-current observation window. */
  healthMemorySourceAvailable(summary: HealthSummaryRow): boolean {
    const latest = this.one(`SELECT availability FROM health_summary h WHERE h.user_id=? AND h.type=?
      AND h.adapter='known' AND h.summarizer_version='along-health-v1'
      ORDER BY h.received_at DESC, h.rowid DESC LIMIT 1`, summary.userId, summary.type)
    return latest?.availability === 'ok' && !this.one(`SELECT 1 FROM health_summary
      WHERE user_id=? AND type=? AND adapter='known' AND summarizer_version='along-health-v1'
        AND availability='no_permission' AND julianday(metric_version)>=julianday(?) LIMIT 1`,
    summary.userId, summary.type, summary.metricVersion)
  }

  /** Rank revisions within each actual night before checking availability. */
  healthMemoryNights(userId: string, zone: string, start: string, end: string): HealthSummaryRow[] {
    return this.all(`SELECT * FROM (
      SELECT h.*, ROW_NUMBER() OVER (PARTITION BY julianday(h.window_start),julianday(h.window_end)
        ORDER BY julianday(h.metric_version) DESC, h.received_at DESC, h.rowid DESC) AS rank
      FROM health_summary h WHERE h.user_id=? AND h.type='sleep' AND h.timezone=?
        AND h.adapter='known' AND h.summarizer_version='along-health-v1'
        AND julianday(h.window_start)>=julianday(?) AND julianday(h.window_end)<=julianday(?)
        AND NOT EXISTS(SELECT 1 FROM health_summary denied WHERE denied.user_id=h.user_id AND denied.type=h.type
          AND denied.adapter='known' AND denied.summarizer_version='along-health-v1' AND denied.availability='no_permission'
          AND julianday(denied.metric_version)>=julianday(h.metric_version))
    ) WHERE rank=1 ORDER BY julianday(window_start) DESC LIMIT 14`, userId, zone, start, end).map(row => this.healthRow(row))
  }

  /** Take one authoritative closed total or latest actual reading per completed local day. */
  healthMemoryLocalDays(userId: string, type: string, zone: string, statistic: 'sum' | 'latest',
    unit: string, days: [string, string][], asOf: string) {
    return this.all(`SELECT * FROM (
      SELECT h.*, CAST(d.key AS INTEGER) AS day_index,
        ROW_NUMBER() OVER (PARTITION BY d.key ORDER BY julianday(h.window_end) DESC,
          julianday(h.metric_version) DESC,h.received_at DESC,h.rowid DESC) AS rank
      FROM json_each(?) d JOIN health_summary h
      WHERE h.user_id=? AND h.type=? AND h.timezone=? AND h.unit=? AND h.statistic=?
        AND h.adapter='known' AND h.summarizer_version='along-health-v1' AND julianday(h.metric_version)<=julianday(?)
        AND julianday(h.metric_version)>=julianday(h.window_end)
        AND ((h.statistic='sum' AND julianday(h.window_start)=julianday(json_extract(d.value,'$[0]'))
                              AND julianday(h.window_end)=julianday(json_extract(d.value,'$[1]')))
          OR (h.statistic='latest' AND julianday(h.window_start)=julianday(h.window_end)
            AND julianday(h.window_start)>=julianday(json_extract(d.value,'$[0]'))
            AND julianday(h.window_start)<julianday(json_extract(d.value,'$[1]'))))
        AND NOT EXISTS(SELECT 1 FROM health_summary denied WHERE denied.user_id=h.user_id AND denied.type=h.type
          AND denied.adapter='known' AND denied.summarizer_version='along-health-v1' AND denied.availability='no_permission'
          AND julianday(denied.metric_version)>=julianday(h.metric_version))
    ) WHERE rank=1 ORDER BY day_index`, JSON.stringify(days), userId, type, zone, unit, statistic, asOf)
      .map(row => ({ dayIndex: Number(row.day_index), summary: this.healthRow(row) }))
  }

  // ---- event inbox (rows written by the inbox module's receive state machine) ---------------------------------------------

  // ---- chat image staging (ATS-216) ---------------------------------------------------------------------------------------

  /**
   * Stages one uploaded chat image against the candidate `event_id` the phone will send with it.
   *
   * For the same device and workspace, replaying the same event id and bytes after a lost response returns the original
   * reference and expiry, while replaying different bytes for the same id is refused (`conflict`) so a retry can
   * never silently swap the image a queued event already points at. Unbound rows are swept before the write, and
   * the per-user cap drops the oldest unbound rows so a phone that keeps uploading without sending cannot grow
   * the database without bound.
   */
  stageChatImage(input: { userId: string; deviceId: string; eventId: string; workspaceVersion: number;
    mediaType: string; data: Uint8Array }): { attachment_id: string; expires_at: string; conflict: boolean } {
    if (!isChatImageMediaType(input.mediaType)) throw new ChatImageError('unsupported_media_type')
    if (input.data.byteLength > CHAT_IMAGE_MAX_BYTES) throw new ChatImageError('image_too_large')
    const { width, height } = inspectStagedImage(input.data, input.mediaType)
    const digest = chatImageDigest(input.data)
    return this.atomic(() => {
      const now = Date.now()
      this.purgeExpiredChatImages(now)
      const existing = this.one('SELECT * FROM chat_image_stage WHERE user_id = ? AND event_id = ?', input.userId, input.eventId)
      if (existing !== undefined) {
        // A bound or delivered row is the image an already-accepted event carries: its bytes must not change.
        const reusable = this.text(existing.device_id) === input.deviceId && this.int(existing.workspace_version) === input.workspaceVersion
          && this.text(existing.digest) === digest && this.text(existing.status) !== 'failed'
        return { attachment_id: this.text(existing.attachment_id), expires_at: this.text(existing.expires_at), conflict: !reusable }
      }
      const unbound = this.all("SELECT attachment_id FROM chat_image_stage WHERE user_id = ? AND status = 'staged' ORDER BY created_at DESC", input.userId)
      for (const row of unbound.slice(CHAT_IMAGE_STAGE_CAP - 1)) this.run('DELETE FROM chat_image_stage WHERE attachment_id = ?', this.text(row.attachment_id))
      const attachmentId = newChatImageId()
      const expiresAt = new Date(now + CHAT_IMAGE_STAGE_TTL_MS).toISOString()
      this.run(`INSERT INTO chat_image_stage (attachment_id, user_id, device_id, event_id, workspace_version, media_type, bytes, width, height, digest, data, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?)`,
        attachmentId, input.userId, input.deviceId, input.eventId, input.workspaceVersion, input.mediaType,
        input.data.byteLength, width, height, digest, input.data, new Date(now).toISOString(), expiresAt)
      return { attachment_id: attachmentId, expires_at: expiresAt, conflict: false }
    })
  }

  /** The staged row of one `(user, event)`, or `undefined` — the receive machine's binding check and the Worker's source. */
  findStagedChatImage(userId: string, eventId: string): {
    attachmentId: string; deviceId: string; mediaType: ChatImageMediaType; bytes: number; width: number; height: number
    workspaceVersion: number; status: string; expiresAt: string; digest: string
  } | undefined {
    const row = this.one('SELECT * FROM chat_image_stage WHERE user_id = ? AND event_id = ?', userId, eventId)
    if (row === undefined) return undefined
    return { attachmentId: this.text(row.attachment_id), deviceId: this.text(row.device_id), mediaType: this.text(row.media_type) as ChatImageMediaType,
      bytes: this.int(row.bytes), width: this.int(row.width), height: this.int(row.height),
      workspaceVersion: this.int(row.workspace_version), status: this.text(row.status), expiresAt: this.text(row.expires_at),
      digest: this.text(row.digest) }
  }

  /** Binds the staged row to its accepted event inside the receive transaction, so accept and binding commit together. */
  bindChatImage(userId: string, eventId: string, at: string): void {
    this.run("UPDATE chat_image_stage SET status = 'bound', bound_at = ? WHERE user_id = ? AND event_id = ? AND status = 'staged'",
      at, userId, eventId)
  }

  /** The staged bytes of one `(user, event)` for Worker delivery; the row's bytes are verified against its digest. */
  chatImageBytes(userId: string, eventId: string): { attachmentId: string; mediaType: ChatImageMediaType; data: Uint8Array } | undefined {
    // failed 是终态：failChatImage 的契约写明「the row stops being retried」，不排除它，
    // 重试会把同一张已判终态失败的图再投一次。
    const row = this.one("SELECT * FROM chat_image_stage WHERE user_id = ? AND event_id = ? AND status <> 'failed'", userId, eventId)
    if (row === undefined) return undefined
    const data = new Uint8Array(row.data as Uint8Array)
    if (chatImageDigest(data) !== this.text(row.digest)) return undefined
    return { attachmentId: this.text(row.attachment_id), mediaType: this.text(row.media_type) as ChatImageMediaType, data }
  }

  /** Marks the row delivered once a Worker persisted its image into a DSH message; its bytes may then be swept. */
  markChatImageDelivered(userId: string, eventId: string): void {
    this.run("UPDATE chat_image_stage SET status = 'delivered' WHERE user_id = ? AND event_id = ? AND status IN ('staged','bound')", userId, eventId)
  }

  /** Terminal failure of one staged image (unreadable bytes, unsupported route, provider refusal); the row stops being retried. */
  failChatImage(userId: string, eventId: string, reason: string): void {
    this.atomic(() => {
      this.run("UPDATE chat_image_stage SET status = 'failed' WHERE user_id = ? AND event_id = ? AND status IN ('staged','bound')", userId, eventId)
      this.appendDeliveryFailedSync(userId, eventId, reason)
    })
  }

  /** Drops unbound rows past their expiry and released rows whose delivery already confirmed; returns the count removed. */
  purgeExpiredChatImages(now = Date.now()): number {
    const result = this.run(`DELETE FROM chat_image_stage WHERE (status = 'staged' AND expires_at <= ?)
      OR status = 'delivered' OR status = 'failed'`, new Date(now).toISOString())
    return Number(result.changes)
  }

  /** Invalidates every staged image of a workspace (reset/delete): old references must stop resolving. */
  dropChatImages(userId: string, goalId?: string): void {
    if (goalId === undefined) { this.run('DELETE FROM chat_image_stage WHERE user_id = ?', userId); return }
    this.run(`DELETE FROM chat_image_stage WHERE user_id = ? AND event_id IN (
      SELECT event_id FROM event_inbox WHERE user_id = ? AND goal_id = ?)`, userId, userId, goalId)
  }

  /** Finds the stored Inbox row for `(user_id, event_id)` — the dedup/conflict/rejected-retry source (BC-08-02/03). */
  findInboxEvent(userId: string, eventId: string): InboxEventRow | undefined {
    const row = this.one('SELECT * FROM event_inbox WHERE user_id = ? AND event_id = ?', userId, eventId)
    return row === undefined ? undefined : this.inboxRow(row)
  }
  /** Inserts an Inbox row; returns `false` when `(user_id, event_id)` already exists (the state machine decides above it). */
  saveInboxEvent(input: InboxEventInput): boolean {
    return this.atomic(() => {
      const result = this.run(`INSERT INTO event_inbox (user_id, event_id, schema_version, event_type, kind, device_id, goal_id, task_id,
          occurred_at, received_at, timezone, message_id, causation_id, base_revision, payload, payload_hash, status, reject_reason, trigger_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, event_id) DO NOTHING`,
        input.userId, input.eventId, input.schemaVersion, input.eventType, input.kind, input.deviceId, input.goalId, input.taskId,
        input.occurredAt === undefined ? undefined : isoTime(input.occurredAt), input.receivedAt, input.timezone, input.messageId, input.causationId, input.baseRevision,
        JSON.stringify(input.payload), input.payloadHash, input.status, input.rejectReason, input.triggerId, new Date().toISOString())
      return Number(result.changes) > 0
    })
  }

  latestLocation(userId: string, asOf: string) {
    const row = this.one(`SELECT payload,timezone FROM event_inbox
      WHERE user_id=? AND event_type=? AND status='accepted' AND json_extract(payload,'$.kind')='current'
        AND occurred_at<=? ORDER BY occurred_at DESC, rowid DESC LIMIT 1`, userId, LOCATION_EVENT_TYPE, asOf)
    return row ? { observation: JSON.parse(String(row.payload)) as Extract<LocationObservation, {kind:'current'}>, timezone: String(row.timezone) } : undefined
  }

  locationVisits(userId: string, from: string, to: string) {
    return this.all(`WITH visits AS (
      SELECT payload,timezone,COALESCE(json_extract(payload,'$.arrived_at'),occurred_at) AS visit_at,
        ROW_NUMBER() OVER (PARTITION BY device_id,COALESCE(json_extract(payload,'$.arrived_at'),event_id)
          ORDER BY json_extract(payload,'$.departed_at') DESC,rowid DESC) AS revision
      FROM event_inbox WHERE user_id=? AND event_type=? AND status='accepted' AND json_extract(payload,'$.kind')='visit'
        AND COALESCE(json_extract(payload,'$.arrived_at'),occurred_at)>=?
        AND COALESCE(json_extract(payload,'$.arrived_at'),occurred_at)<?
    ) SELECT payload,timezone FROM visits WHERE revision=1 ORDER BY visit_at DESC,payload LIMIT 51`, userId, LOCATION_EVENT_TYPE, from, to)
      .map(row => ({ observation: JSON.parse(String(row.payload)) as Extract<LocationObservation, {kind:'visit'}>, timezone: String(row.timezone) }))
  }

  // ---- delivery queue (consumed by the delivery pump; at-least-once into DSH) ----------------------------------------------

  /** Queues a trigger for delivery; `trigger_id` is unique, so re-queuing the same event is a no-op. */
  enqueueDelivery(userId: string, eventId: string, triggerId: string): void {
    this.atomic(() => {
      const now = new Date().toISOString()
      this.run(`INSERT INTO delivery (user_id, event_id, trigger_id, status, attempts, next_attempt_at, created_at)
        VALUES (?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT(trigger_id) DO NOTHING`, userId, eventId, triggerId, Date.now(), now)
    })
  }
  /** One delivery row by its stable trigger id (pump observability and tests). */
  getDelivery(triggerId: string): DeliveryRow | undefined {
    const row = this.one('SELECT * FROM delivery WHERE trigger_id = ?', triggerId)
    return row === undefined ? undefined : this.deliveryRow(row)
  }
  /**
   * Claims due deliveries (`status IN ('pending','failed') AND next_attempt_at <= now`, oldest first) and presets a
   * 30s lease on each so a crashed process's claims expire back into the scan (at-least-once, design §2.2.2).
   */
  claimDueDeliveries(now: number, limit: number): DeliveryRow[] {
    return this.atomic(() => {
      const rows = this.all("SELECT * FROM delivery WHERE status IN ('pending', 'failed') AND next_attempt_at <= ? ORDER BY seq LIMIT ?", now, limit)
      for (const row of rows) {
        this.run("UPDATE delivery SET next_attempt_at = ? WHERE seq = ? AND status IN ('pending', 'failed')", now + DELIVERY_LEASE_MS, row.seq)
      }
      return rows.map(row => this.deliveryRow(row))
    })
  }
  /** Marks a delivery delivered (terminal success). */
  markDelivered(triggerId: string, at: string): void {
    this.atomic(() => {
      this.run("UPDATE delivery SET status = 'delivered', delivered_at = ?, last_attempt_at = ? WHERE trigger_id = ? AND status IN ('pending', 'failed')",
        at, at, triggerId)
    })
  }
  /**
   * Records a failed attempt: `attempts + 1`, exponential backoff `1s/2s/4s…` capped at 60s; from 12 attempts the row
   * turns `failed` (slow 10-minute retries continue) and a one-time `delivery_failed` sync is appended for user
   * messages, so the phone can see the explicit failure (design §2.2.3).
   */
  recordDeliveryFailure(triggerId: string, at: string, error: string): { attempts: number; status: 'pending' | 'failed' } {
    return this.atomic(() => {
      const row = this.one('SELECT * FROM delivery WHERE trigger_id = ?', triggerId)
      if (row === undefined) throw new Error(`delivery ${triggerId} does not exist`)
      const current = this.deliveryRow(row)
      if (current.status === 'delivered' || current.status === 'filtered') {
        return { attempts: current.attempts, status: current.attempts >= DELIVERY_FAILURE_LIMIT ? 'failed' : 'pending' }
      }
      const attempts = current.attempts + 1
      const failed = attempts >= DELIVERY_FAILURE_LIMIT
      const atMs = Date.parse(at)
      const nextAttemptAt = failed ? atMs + DELIVERY_FAILED_RETRY_MS : atMs + Math.min(1000 * 2 ** (attempts - 1), DELIVERY_MAX_BACKOFF_MS)
      this.run("UPDATE delivery SET attempts = ?, status = ?, next_attempt_at = ?, last_attempt_at = ?, last_error = ? WHERE trigger_id = ?",
        attempts, failed ? 'failed' : 'pending', nextAttemptAt, at, error, triggerId)
      if (failed) this.appendDeliveryFailedSync(current.userId, current.eventId, error)
      return { attempts, status: failed ? 'failed' : 'pending' }
    })
  }
  /** Terminal `filtered` outcome (scope refused); the same one-time user-message failure sync applies (design §2.2.3). */
  markDeliveryFiltered(triggerId: string, at: string, reason: string): void {
    this.atomic(() => {
      const row = this.one('SELECT * FROM delivery WHERE trigger_id = ?', triggerId)
      if (row === undefined) throw new Error(`delivery ${triggerId} does not exist`)
      const current = this.deliveryRow(row)
      this.run("UPDATE delivery SET status = 'filtered', last_attempt_at = ?, last_error = ? WHERE trigger_id = ? AND status IN ('pending', 'failed')",
        at, reason, triggerId)
      if (current.status !== 'filtered') this.appendDeliveryFailedSync(current.userId, current.eventId, reason)
    })
  }
  /** One `delivery_failed` sync per event, keyed on the message id the event produced (`msg:<user>:<event>`). */
  private appendDeliveryFailedSync(userId: string, eventId: string, error: string): void {
    const event = this.one('SELECT event_type FROM event_inbox WHERE user_id = ? AND event_id = ?', userId, eventId)
    if (event === undefined || this.text(event.event_type) !== 'along.user_message') return
    const messageId = `msg:${userId}:${eventId}`
    const existing = this.one("SELECT 1 FROM sync_outbox WHERE user_id = ? AND kind = 'delivery_failed' AND message_id = ?", userId, messageId)
    if (existing !== undefined) return
    this.appendSync({ userId, kind: 'delivery_failed', messageId, payload: { event_id: eventId, error } })
  }

  // ---- work links & run records (written by the worklink / record modules) -------------------------------------------------

  /**
   * Upserts the one row per ticket: `ticket.created` inserts, `ticket.resumed` re-points `work_id`/`thread_key` and
   * re-opens the row; assignment updates fill `assignment_id` without clobbering the goal mapping (design §2.5.2).
   */
  recordWorkLink(link: WorkLinkInput): void {
    this.atomic(() => {
      this.run(`INSERT INTO work_link (ticket_id, assignment_id, work_id, goal_id, task_id, event_id, trigger_id, thread_key, kind, ended_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(ticket_id) DO UPDATE SET
          assignment_id = COALESCE(excluded.assignment_id, work_link.assignment_id),
          work_id = excluded.work_id,
          goal_id = COALESCE(excluded.goal_id, work_link.goal_id),
          task_id = COALESCE(excluded.task_id, work_link.task_id),
          event_id = COALESCE(excluded.event_id, work_link.event_id),
          trigger_id = COALESCE(excluded.trigger_id, work_link.trigger_id),
          thread_key = excluded.thread_key,
          kind = excluded.kind,
          ended_at = CASE WHEN excluded.kind = 'resume' THEN NULL ELSE work_link.ended_at END`,
        link.ticketId, link.assignmentId, link.workId, link.goalId, link.taskId, link.eventId, link.triggerId, link.threadKey, link.kind,
        new Date().toISOString())
    })
  }
  /** The mapping row of one ticket (`workScopeForTicket`'s reverse lookup). */
  getWorkLink(ticketId: string): WorkLinkRow | undefined {
    const row = this.one('SELECT * FROM work_link WHERE ticket_id = ?', ticketId)
    return row === undefined ? undefined : this.workLinkRow(row)
  }
  /** Open (in-flight) work rows of one goal — routing reference only; the hard guarantee stays the version check. */
  workLinksForGoal(goalId: string): WorkLinkRow[] {
    return this.all(`SELECT w.* FROM work_link w WHERE w.ended_at IS NULL AND (w.goal_id=? OR w.goal_id IS NULL AND EXISTS (
      SELECT 1 FROM changeset c WHERE c.work_id=w.work_id AND c.goal_id=? AND c.status='applied')) ORDER BY w.created_at`,goalId,goalId)
      .map(row => ({...this.workLinkRow(row),goalId}))
  }
  /** Marks the ticket's row ended (clears the in-flight marker); `ticket.ended` owns this call. */
  markWorkLinkEnded(ticketId: string, at: string): void {
    this.atomic(() => { this.run('UPDATE work_link SET ended_at = ? WHERE ticket_id = ? AND ended_at IS NULL', at, ticketId) })
  }
  /**
   * Upserts the execution record, idempotent on `(ticket_id, assignment_id)` (`rr:<ticket>:<assignment>`): the
   * `assignment.started` ensure and the `assignment.ended` finalize of the same assignment converge on one row.
   */
  recordRunRecord(record: RunRecordInput): void {
    this.atomic(() => {
      const id = `rr:${record.ticketId}:${record.assignmentId}`
      this.run(`INSERT INTO run_record (id, ticket_id, assignment_id, user_id, work_id, goal_id, task_id, trigger_event_id,
          prompt_revisions, tool_trace_ref, report_state, report_summary, changeset_id, ended_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          user_id = COALESCE(excluded.user_id, user_id), work_id = COALESCE(excluded.work_id, work_id),
          goal_id = COALESCE(excluded.goal_id, goal_id), task_id = COALESCE(excluded.task_id, task_id),
          trigger_event_id = COALESCE(excluded.trigger_event_id, trigger_event_id),
          prompt_revisions = COALESCE(excluded.prompt_revisions, prompt_revisions),
          tool_trace_ref = COALESCE(excluded.tool_trace_ref, tool_trace_ref),
          report_state = COALESCE(excluded.report_state, report_state),
          report_summary = COALESCE(excluded.report_summary, report_summary),
          changeset_id = COALESCE(excluded.changeset_id, changeset_id),
          ended_at = COALESCE(excluded.ended_at, ended_at)`,
        id, record.ticketId, record.assignmentId, record.userId, record.workId, record.goalId, record.taskId, record.triggerEventId,
        record.promptRevisions === undefined ? null : JSON.stringify(record.promptRevisions), record.toolTraceRef,
        record.reportState, record.reportSummary, record.changesetId, record.endedAt, new Date().toISOString())
    })
  }
  /** The execution record of one assignment (record module idempotency and tests). */
  getRunRecord(ticketId: string, assignmentId: string): RunRecordRow | undefined {
    const row = this.one('SELECT * FROM run_record WHERE ticket_id = ? AND assignment_id = ?', ticketId, assignmentId)
    return row === undefined ? undefined : this.runRecordRow(row)
  }

  // ---- sync outbox (phone pull + ack; BC-00-05) -----------------------------------------------------------------------------

  /** Appends a sync item; returns its `seq` (the phone's pull cursor position). */
  appendSync(item: SyncItemInput): number {
    return this.atomic(() => {
      if(item.kind==='task_updated' && item.taskId) this.links.enqueue(item.userId,item.taskId)
      if(item.kind==='goal_updated' && item.goalId && this.getGoal(item.userId,item.goalId)?.status==='archived')
        this.run('UPDATE goal_event_link SET dirty=1 WHERE user_id=? AND (goal_id=? OR task_id IN (SELECT id FROM user_task WHERE goal_id=?))',item.userId,item.goalId,item.goalId)
      const result = this.run(`INSERT INTO sync_outbox (user_id, kind, goal_id, task_id, message_id, changeset_id, payload, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        item.userId, item.kind, item.goalId, item.taskId, item.messageId, item.changesetId, JSON.stringify(item.payload), new Date().toISOString())
      return Number(result.lastInsertRowid)
    })
  }
  /** Sync items after `afterSeq`, oldest first — the offline phone pulls forward (BC-00-05). */
  syncPage(userId: string, afterSeq: number, limit: number): Page<SyncItem> {
    const page = pageLimit(limit)
    const rows = this.all('SELECT * FROM sync_outbox WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?', userId, afterSeq, page)
    const items = rows.map(row => this.syncRow(row))
    const last = items.at(-1)
    return { items, nextCursor: items.length === page && last ? String(last.seq) : undefined }
  }
  /** Backfills `delivered_at` for the acked seqs (001 §4.3's third state). */
  markSynced(userId: string, seqs: readonly number[]): void {
    this.atomic(() => {
      if (seqs.length === 0) return
      const placeholders = seqs.map(() => '?').join(', ')
      this.run(`UPDATE sync_outbox SET delivered_at = ? WHERE user_id = ? AND delivered_at IS NULL AND seq IN (${placeholders})`,
        new Date().toISOString(), userId, ...seqs)
    })
  }

  /** Row totals for one user — the audit counts of the legacy import report (BC-09-02). */
  counts(userId: string): { goals: number; tasks: number; messages: number } {
    const count = (sql: string): number => Number(this.scalar(sql, userId) ?? 0)
    return { goals: count('SELECT COUNT(*) FROM goal WHERE user_id = ?'),
      tasks: count('SELECT COUNT(*) FROM user_task WHERE user_id = ?'),
      messages: count('SELECT COUNT(*) FROM message WHERE user_id = ?') }
  }
}
