import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { GOAL_DELETED_PREFIX } from '../schema.ts'

export const MEMORY_REPAIR_PLAN_FILE = 'memory-repair.plan.json'
const planFormat = 'along-memory-repair/v1'
const maxFileBytes = 65_536
export const memoryRepairReceiptPrefix = (userId: string) => 'memory_repair:' + userId + ':'
const id = z.string().min(1).max(150).regex(/^[A-Za-z0-9_-]+$/)
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const topic = z.string().trim().min(1).max(100).refine(value => !/[\u0000-\u001f\u007f]/.test(value))
const requestSchema = z.strictObject({
  userId: id,
  operations: z.array(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('downgrade_question'), id }),
    z.strictObject({ kind: z.literal('split_conflict'), members: z.array(z.strictObject({ id, topic })).min(2).max(20) }),
  ])).min(1).max(20),
})
const changeSchema = z.strictObject({
  id, revision: z.number().int().positive(), goalId: id.nullable(),
  before: z.enum(['active', 'conflict']), after: z.enum(['candidate', 'active']),
  fromTopic: topic, toTopic: topic, evidenceDigest: sha,
})
const planSchema = z.strictObject({
  format: z.literal(planFormat), request: requestSchema, workspaceVersion: z.number().int().nonnegative(),
  messageCutoff: z.number().int().nonnegative(), changes: z.array(changeSchema).min(1).max(20), digest: sha,
})
type RepairRequest = z.infer<typeof requestSchema>
type RepairChange = z.infer<typeof changeSchema>
export type MemoryRepairPlan = z.infer<typeof planSchema>
/** Fixed repair failure code suitable for operator output and startup logs. */
export class MemoryRepairError extends Error {}

function fail(code: string): never { throw new MemoryRepairError(code) }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const canonicalTopic = (value: string) => value.normalize('NFKC').trim()
const readSources = z.array(z.string()).min(1).max(100)

/** Check only the existing retained evidence for a selected target. No message replay or model call. */
function selected(db: DatabaseSync, userId: string, target: string, cutoff: number) {
  const row = db.prepare(`SELECT m.status,m.scope,m.expires_at,m.current_revision,d.topic,d.goal_id,
    d.category,d.assertion,d.source_ids,d.source_seq,d.content_hash,r.status AS revision_status,r.content
    FROM memory m JOIN memory_detail d ON d.memory_id=m.id
    JOIN memory_revision r ON r.memory_id=m.id AND r.revision=m.current_revision
    WHERE m.id=? AND m.user_id=?`).get(target, userId)
  if (!row || row.scope !== row.goal_id || row.status !== row.revision_status || typeof row.content !== 'string' ||
    typeof row.topic !== 'string' || topic.safeParse(row.topic).data !== row.topic ||
    (row.status !== 'active' && row.status !== 'conflict') || row.assertion !== 'explicit') fail('memory_repair_ineligible_record')
  if (row.goal_id !== null && !db.prepare(`SELECT 1 FROM goal g WHERE g.id=? AND g.user_id=? AND g.status='active'
    AND NOT EXISTS(SELECT 1 FROM meta WHERE key=?||g.id)`).get(row.goal_id!, userId, GOAL_DELETED_PREFIX))
    fail('memory_repair_ineligible_goal')
  const encoded = readSources.safeParse(JSON.parse(String(row.source_ids)))
  if (!encoded.success || new Set(encoded.data).size !== encoded.data.length) fail('memory_repair_invalid_sources')
  const source = db.prepare(`SELECT m.id,m.text,m.seq,m.event_id FROM message m
    LEFT JOIN event_inbox e ON e.event_id=m.event_id AND e.user_id=m.user_id
    WHERE m.id=? AND m.user_id=? AND m.role='user' AND m.direction='inbound' AND m.audience='conversation'
    AND (e.event_id IS NULL OR (e.event_type='along.user_message' AND e.status='accepted'))
    AND NOT EXISTS(SELECT 1 FROM memory_blocked_source b WHERE b.user_id=m.user_id AND b.message_id=m.id)
    AND NOT EXISTS(SELECT 1 FROM message_audience_audit a WHERE a.user_id=m.user_id AND a.message_id=m.id)
    AND NOT EXISTS(SELECT 1 FROM message_goal_link l JOIN meta d ON d.key=?||l.goal_id
      WHERE l.user_id=m.user_id AND l.message_id=m.id)
    AND (? IS NULL OR EXISTS(SELECT 1 FROM message_goal_link l WHERE l.user_id=m.user_id
      AND l.message_id=m.id AND l.goal_id=? AND l.relation='direct'))`)
  const evidence = encoded.data.map(messageId =>
    source.get(messageId, userId, GOAL_DELETED_PREFIX, row.goal_id!, row.goal_id!))
  const content = row.content
  if (evidence.some(item => item === undefined) || !evidence.some(item => String(item?.text).includes(content)) ||
    Math.max(...evidence.map(item => Number(item?.seq))) !== Number(row.source_seq)) fail('memory_repair_invalid_sources')
  const preReset = evidence.some(item => Number(item?.seq) <= cutoff)
  // Only a global quote that was already governed and active can cross the reset fence.
  if (preReset && (row.goal_id !== null || (row.status === 'conflict' && !db.prepare(`SELECT 1 FROM memory_revision
    WHERE memory_id=? AND revision<? AND status='active' AND content=?`).get(target, row.current_revision!, content))))
    fail('memory_repair_workspace_reset')
  return { row, status: row.status, content, topic: row.topic, goal: row.goal_id === null ? null : String(row.goal_id),
    evidenceDigest: digest([row, evidence]) }
}

function projection(db: DatabaseSync, request: RepairRequest): Omit<MemoryRepairPlan, 'digest'> {
  const { userId, operations } = request
  if (!db.prepare('SELECT 1 FROM user WHERE id=?').get(userId)) fail('memory_repair_unknown_user')
  const reset = db.prepare('SELECT value FROM meta WHERE key=?').get('workspace_reset:' + userId)
  const workspace = reset ? JSON.parse(String(reset.value)) as { messageSeq: number; version: number } : { messageSeq: 0, version: 0 }
  const { messageSeq: cutoff, version } = workspace
  if (!Number.isSafeInteger(cutoff) || cutoff < 0 || !Number.isSafeInteger(version) || version < 0) fail('memory_repair_workspace_reset')
  const changes: RepairChange[] = []
  for (const op of operations) {
    if (op.kind === 'downgrade_question') {
      const item = selected(db, userId, op.id, cutoff)
      if (item.status !== 'active' || item.row.category !== 'fact' || !/[?？]\s*$/.test(item.content))
        fail('memory_repair_not_active_question')
      changes.push({ id: op.id, revision: Number(item.row.current_revision), goalId: item.goal, before: 'active', after: 'candidate',
        fromTopic: item.topic, toTopic: item.topic, evidenceDigest: item.evidenceDigest })
      continue
    }
    const members = op.members.map(member => ({ ...member, item: selected(db, userId, member.id, cutoff) }))
    const first = members[0]!.item
    for (const { id: target, topic: newTopic, item } of members) {
      if (item.status !== 'conflict' || item.topic !== first.topic || item.goal !== first.goal ||
        !['fact', 'preference'].includes(String(item.row.category)) || /[?？]\s*$/.test(item.content) ||
        canonicalTopic(newTopic) === canonicalTopic(item.topic) ||
        (item.row.expires_at !== null && !(Date.parse(String(item.row.expires_at)) > Date.now())))
        fail('memory_repair_invalid_conflict_group')
      if (db.prepare(`SELECT 1 FROM memory_suppression WHERE user_id=? AND through_seq>=?
        AND (scope='*' OR scope=?) AND (topic IN (?,?) OR content_hash=?)`)
        .get(userId, item.row.source_seq!, item.goal ?? '*', item.topic, newTopic, item.row.content_hash!))
        fail('memory_repair_suppressed_record')
      changes.push({ id: target, revision: Number(item.row.current_revision), goalId: item.goal, before: 'conflict', after: 'active',
        fromTopic: item.topic, toTopic: newTopic, evidenceDigest: item.evidenceDigest })
    }
  }
  if (changes.length > 20 || new Set(changes.map(change => change.id)).size !== changes.length) fail('memory_repair_duplicate_record')
  const reserved = new Set(db.prepare(`SELECT d.topic,d.goal_id FROM memory m JOIN memory_detail d ON d.memory_id=m.id
    WHERE m.user_id=? AND m.status IN ('active','conflict') AND (m.expires_at IS NULL OR julianday(m.expires_at)>julianday('now'))`)
    .all(userId).map(row => JSON.stringify([row.goal_id, canonicalTopic(String(row.topic))])))
  for (const change of changes.filter(change => change.after === 'active')) {
    const destination = JSON.stringify([change.goalId, canonicalTopic(change.toTopic)])
    if (reserved.has(destination)) fail('memory_repair_topic_in_use')
    reserved.add(destination)
  }
  return { format: planFormat, request, workspaceVersion: version, messageCutoff: cutoff, changes }
}

export function prepareMemoryRepair(db: DatabaseSync, input: unknown): MemoryRepairPlan {
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) fail('memory_repair_invalid_request')
  const planned = projection(db, parsed.data)
  return { ...planned, digest: digest(planned) }
}

function parsePlan(input: unknown): MemoryRepairPlan {
  const parsed = planSchema.safeParse(input)
  if (!parsed.success) fail('memory_repair_invalid_plan')
  const { digest: expected, ...body } = parsed.data
  if (digest(body) !== expected) fail('memory_repair_plan_changed')
  return parsed.data
}

/** Caller owns AlongStore's transaction under its Runtime lock. */
export function validateMemoryRepair(db: DatabaseSync, input: unknown) {
  const plan = parsePlan(input)
  const receiptKey = memoryRepairReceiptPrefix(plan.request.userId) + plan.digest
  const receipt = db.prepare('SELECT value FROM meta WHERE key=?').get(receiptKey)
  if (receipt) return { plan, receiptKey, appliedAt: String(receipt.value) }
  if (prepareMemoryRepair(db, plan.request).digest !== plan.digest) fail('memory_repair_stale_plan')
  return { plan, receiptKey }
}

/** A private regular file read is bounded and does not follow symlinks. */
export function readMemoryRepairFile(path: string, optional = false): unknown {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return fail('memory_repair_file_unreadable')
  }
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || (file.mode & 0o077) || (process.getuid && file.uid !== process.getuid()) ||
      file.size < 1 || file.size > maxFileBytes) fail('memory_repair_insecure_file')
    const contents = Buffer.alloc(file.size + 1)
    const size = readSync(fd, contents, 0, contents.length, null)
    if (size !== file.size) fail('memory_repair_file_changed')
    try { return JSON.parse(contents.toString('utf8', 0, size)) as unknown }
    catch { return fail('memory_repair_invalid_json') }
  } finally { closeSync(fd) }
}

/** Administrative dry run. The database is opened read-only and output contains no private message content. */
export function prepareMemoryRepairFromFile(dataDir: string, requestFile: string): MemoryRepairPlan {
  const input = readMemoryRepairFile(requestFile)
  return readOnly(dataDir, db => prepareMemoryRepair(db, input))
}

/** Reports the persisted outcome for the reviewed plan without printing identifiers or message content. */
export function memoryRepairStatusFromFile(dataDir: string, planFile: string) {
  const plan = parsePlan(readMemoryRepairFile(planFile))
  return readOnly(dataDir, db => {
    try {
      const { appliedAt } = validateMemoryRepair(db, plan)
      return appliedAt !== undefined
        ? { status: 'applied' as const, digest: plan.digest, changed: plan.changes.length, appliedAt }
        : { status: 'ready' as const, digest: plan.digest, changed: 0 }
    } catch (error) {
      if (!(error instanceof MemoryRepairError)) throw error
      return { status: 'skipped' as const, digest: plan.digest, changed: 0, reason: error.message }
    }
  })
}

function readOnly<T>(dataDir: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, 'along.sqlite'), { readOnly: true })
  try {
    db.exec('BEGIN')
    return work(db)
  } finally { db.close() }
}
