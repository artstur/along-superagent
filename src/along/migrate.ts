/**
 * Schema version check and single-transaction migration for `along.sqlite`.
 * A database newer than this build is refused; a database older than `ALONG_OLDEST_SCHEMA` is refused with a
 * backup-restore hint; anything in between migrates inside one transaction so a failure leaves the file unchanged.
 */
import type { DatabaseSync } from 'node:sqlite'
import { ALONG_DDL, ALONG_OLDEST_SCHEMA, ALONG_SCHEMA_VERSION } from './schema.ts'
import { RESEARCH_DDL } from './research-store.ts'
import {PLAN_REVIEW_DDL,seedPlanExpiry} from './memory/plan-review.ts'
import { MEMORY_DDL, MEMORY_DOCUMENT_DDL, MEMORY_TICKET_READ_DDL } from './memory/schema.ts'
import { HEALTH_DDL, TASK_SCHEDULE_DDL, TASK_TRIGGER_REVIEW_DDL } from './health-schema.ts'
import { MAINTENANCE_DDL } from './maintenance-schema.ts'
import { DATA_SOURCE_DDL } from './data-sources.ts'
import { TASK_TRIGGER_DDL } from './task-trigger.ts'
import { CALCULATION_SCHEMA } from './calculation-store.ts'
import { SOURCE_STATE_SCHEMA } from './source-state.ts'
import { SOURCE_GOAL_REVIEW_DDL } from './source-goal-review.ts'
import { CALCULATION_EVIDENCE_DDL } from './calculation-evidence.ts'
import { ISSUE_DDL } from './task-issue.ts'
import { LINK_DDL } from './goal-event-link.ts'
import { SUGGESTION_DDL } from './task-suggestion.ts'
import { HEALTH_RULE_DAY_DDL, SLEEP_NIGHT_DDL, STEP_DAY_DDL } from './task-health-day.ts'
import { OCCURRENCE_DDL, WEEKLY_DDL } from './task-occurrence.ts'
import { HEALTH_DAILY_DDL } from './health-daily.ts'
import { GOAL_PROGRESS_DDL } from './goal-progress.ts'
import { OKX_MEMORY_DDL } from './okx-memory.ts'
import { CHAT_IMAGE_DDL } from './chat-image-schema.ts'

/** Raised when `along.sqlite` cannot be opened or migrated; the caller must abort startup. */
export class AlongSchemaError extends Error {}

// v26 has no persisted memory read receipts. Its surviving Workers must obtain current evidence
// after restart. A scope-free fence contains only a ticket id, never user text or facts.
function fenceLegacyMemoryReads(db:DatabaseSync):void {
  db.exec(`INSERT OR IGNORE INTO memory_ticket_read(ticket_id,user_id,goal_id,workspace_version,statements)
    SELECT ticket_id,'','',-1,'[]' FROM work_link WHERE ended_at IS NULL`)
}
/** Keep the persistent v26 schema byte-compatible with the previously shipped cold-transfer inventory. */
export function openV26StandbyReads(db:DatabaseSync):void {
  db.exec(MEMORY_TICKET_READ_DDL.replace('CREATE TABLE','CREATE TEMP TABLE'))
  fenceLegacyMemoryReads(db)
}

/** Reads the stored schema version, or `undefined` for a fresh database without a `meta` table. */
export function alongSchemaVersion(db: DatabaseSync): number | undefined {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
  if (table === undefined) return undefined
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
  if (row === undefined) return undefined
  const version = Number(row.value)
  return Number.isFinite(version) ? version : undefined
}

/**
 * Migration steps keyed by the version they upgrade **to**; the baseline DDL always runs first.
 * Phase A starts at version 1 with no steps; future versions add one entry each.
 */
const MIGRATIONS: Record<number, (db: DatabaseSync) => void> = {
  29: db => db.exec(CHAT_IMAGE_DDL),
  28: db => {db.exec(PLAN_REVIEW_DDL);seedPlanExpiry(db)},
  27: db => {db.exec(MEMORY_TICKET_READ_DDL);fenceLegacyMemoryReads(db)},
  26: db => db.exec(MEMORY_DOCUMENT_DDL),
  25: db => db.exec(OKX_MEMORY_DDL),
  24: db => db.exec(HEALTH_RULE_DAY_DDL),
  23: db => db.exec(SLEEP_NIGHT_DDL),
  22: db => db.exec(GOAL_PROGRESS_DDL),
  21: db => db.exec(STEP_DAY_DDL+SUGGESTION_DDL+LINK_DDL+ISSUE_DDL),
  20: db => db.exec(WEEKLY_DDL),
  19: db => db.exec(OCCURRENCE_DDL),
  18: db => db.exec(HEALTH_DAILY_DDL),
  17: db => {
    const columns=db.prepare('PRAGMA table_info(health_dispatch)').all()
    for(const name of ['reassessment_of','reassessment_reason'])
      if(!columns.some(row=>row.name===name))db.exec(`ALTER TABLE health_dispatch ADD COLUMN ${name} TEXT`)
  },
  16: db => {
    if (!db.prepare('PRAGMA table_info(health_summary)').all().some(row => row.name === 'context'))
      db.exec('ALTER TABLE health_summary ADD COLUMN context TEXT')
  },
  15:db=>{
    if(!db.prepare('PRAGMA table_info(source_goal_review)').all().some(row=>row.name==='capabilities'))
      db.exec(`ALTER TABLE source_goal_review ADD COLUMN capabilities TEXT NOT NULL DEFAULT '["trading_account_summary"]'`)
  },
  14:db=>{
    if(!db.prepare('PRAGMA table_info(task_trigger)').all().some(row=>row.name==='capability_missing'))
      db.exec('ALTER TABLE task_trigger ADD COLUMN capability_missing INTEGER NOT NULL DEFAULT 0')
  },
  13:db=>db.exec(SOURCE_GOAL_REVIEW_DDL),
  12:db=>db.exec(TASK_TRIGGER_REVIEW_DDL),
  11:db=>db.exec(CALCULATION_EVIDENCE_DDL),
  10: db => { db.exec(TASK_TRIGGER_DDL); db.exec(CALCULATION_SCHEMA); db.exec(SOURCE_STATE_SCHEMA) },
  9: db => { db.exec(DATA_SOURCE_DDL) },
  8: db => {
    const columns = new Set(db.prepare('PRAGMA table_info(message)').all().map(row => row.name))
    if (!columns.has('audience')) db.exec("ALTER TABLE message ADD COLUMN audience TEXT NOT NULL DEFAULT 'conversation' CHECK(audience IN ('conversation','background'))")
    db.exec(`CREATE TABLE IF NOT EXISTS message_audience_audit (
      message_id TEXT PRIMARY KEY REFERENCES message(id), user_id TEXT NOT NULL,
      source_event_id TEXT NOT NULL, evidence_ref TEXT NOT NULL, previous_audience TEXT NOT NULL, created_at TEXT NOT NULL
    );
    UPDATE message SET audience='background' WHERE id IN (
      SELECT message_id FROM sync_outbox WHERE kind='message' AND json_valid(payload) AND json_extract(payload,'$.presentation')='execution'
    ) OR EXISTS (SELECT 1 FROM health_dispatch d WHERE d.user_id=message.user_id
      AND message.event_id='followup_'||d.event_id)
      OR EXISTS (SELECT 1 FROM event_inbox e WHERE e.user_id=message.user_id AND e.event_id=message.event_id
        AND e.status='accepted' AND e.event_type='along.message');`)
  },
  7: db => { db.exec(RESEARCH_DDL) },
  2: db => { db.exec(MEMORY_DDL) }, 3: db => { db.exec(MAINTENANCE_DDL) }, 4: db => { db.exec(HEALTH_DDL) },
  5: db => { db.exec(TASK_SCHEDULE_DDL) },
  6: db => {
    db.exec('CREATE TABLE IF NOT EXISTS task_reminder_plan (task_id TEXT PRIMARY KEY REFERENCES user_task(id), plan TEXT NOT NULL)')
    const existing = new Set(db.prepare('PRAGMA table_info(task_daily)').all().map(row => row.name))
    for (const [column,type] of [['weekday','INTEGER'],['evidence_quote','TEXT'],['task_action','TEXT']] as const) {
      if (!existing.has(column)) db.exec(`ALTER TABLE task_daily ADD COLUMN ${column} ${type}`)
    }
  },
}

/**
 * Verifies the schema version and brings the database to `ALONG_SCHEMA_VERSION` inside one transaction.
 * @throws `AlongSchemaError` when the version is unsupported, or when a migration fails (the transaction is
 * rolled back, so the database file is unchanged); the caller closes the handle.
 */
export function migrateAlongSchema(db: DatabaseSync, requested:26|27|28|29=ALONG_SCHEMA_VERSION): void {
  const version = alongSchemaVersion(db)
  if (version !== undefined && version > ALONG_SCHEMA_VERSION) {
    throw new AlongSchemaError(`Unsupported along.sqlite schema version ${version}: this build supports up to ${ALONG_SCHEMA_VERSION}`)
  }
  if (version !== undefined && version < ALONG_OLDEST_SCHEMA) {
    throw new AlongSchemaError(`along.sqlite schema ${version} predates schema ${ALONG_OLDEST_SCHEMA}, which this build cannot migrate; ` +
      'restore a backup taken with scripts/along-backup.mjs or start with a new data directory')
  }
  const targetVersion=Math.max(requested,version??0)
  const migrating = version !== undefined && version < targetVersion
  try {
    db.exec('BEGIN')
    try {
      db.exec(ALONG_DDL)
      for (let target = (version ?? 0) + 1; target <= targetVersion; target++) MIGRATIONS[target]?.(db)
      if (version !== targetVersion) {
        db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(String(targetVersion))
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } catch (error) {
    if (!migrating) throw error instanceof AlongSchemaError ? error : new AlongSchemaError(error instanceof Error ? error.message : String(error), { cause: error })
    const reason = error instanceof Error ? error.message : String(error)
    throw new AlongSchemaError(`along.sqlite is unchanged at schema ${version}: its migration to schema ${targetVersion} failed: ${reason}`, { cause: error })
  }
}
