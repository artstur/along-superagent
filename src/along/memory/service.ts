/** Memory governance. SDK writes/recall are untrusted proposals; only SQLite facts leave this service. */
import { createHash } from 'node:crypto'
import type { AlongStore, MessageRow } from '../store.ts'
import { MemoryBackendError, MemoryCandidateSchema, type GovernedMemory, type MemoryBackend, type MemoryCandidate, type MemorySource, type UsedMemoryEvidence } from './model.ts'
import { derivedMemories, feedbackMemoryId, tradingMemory, tradingMemoryId, type DerivedMemory } from './observations.ts'
import type { SourceReadScope } from '../source-state.ts'

type Scope = { userId: string; goalId?: string }
const statement = (item: GovernedMemory) => ({
  id: item.id, kind: 'statement' as const, attributeKey: item.topic, goalId: item.goalId, status: item.status,
  content: item.content, category: item.category, expiresAt: item.expiresAt, revision: item.revision, sourceIds: item.sourceMessageIds,
})
type MemoryEntry = ReturnType<typeof statement> | DerivedMemory
type MemoryRead = { ticketId: string; scope: Scope; workspaceVersion: number; evidence: UsedMemoryEvidence; source?: SourceReadScope }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fingerprint = (item: MemoryEntry) => digest(item.kind === 'feedback'
  ? { ...item, window: undefined } // The cutoff's clock advances even when the persisted sample set is identical.
  : item)

/** Governs SDK proposals and serves only current, owned, applicable SQLite memories to planning callers. */
export class MemoryService {
  private busy: Promise<unknown> | undefined
  private closed = false
  private readonly reads = new Map<string, MemoryRead>()
  constructor(private readonly store: AlongStore, private readonly backend: MemoryBackend) {}

  /** One batch per call. The stage-E scheduler repeats while processed>0, without overlapping work. */
  runBatch(userId: string, throughSeq?: number): Promise<{ processed: number; saved: number; status: 'idle' | 'done' | 'pending'; reason?: string }> {
    if (this.closed) return Promise.reject(new Error('memory service closed'))
    // Calls from separate schedulers share the same in-flight operation, never cross users.
    if (this.busy) return Promise.reject(new Error('memory batch already running'))
    const work = this.process(userId, throughSeq)
    this.busy = work
    return work.finally(() => { this.busy = undefined })
  }
  private async process(userId: string, throughSeq?: number): Promise<{ processed: number; saved: number; status: 'idle' | 'done' | 'pending'; reason?: string }> {
    const memory = this.store.memory
    const generation = memory.cleanupGeneration(userId)
    if (generation !== undefined) {
      try { await this.backend.clearUser(userId) }
      catch { return { processed: 0, saved: 0, status: 'pending' } }
      if (this.closed) return { processed: 0, saved: 0, status: 'pending' }
      memory.finishCleanup(userId, generation)
      if (memory.cleanupGeneration(userId) !== undefined) return { processed: 0, saved: 0, status: 'pending' }
    }
    const operation = memory.prepare(userId, throughSeq)
    if (!operation) {
      memory.finishRebuild(userId)
      return { processed: 0, saved: 0, status: 'idle' }
    }
    const attemptId = memory.startAttempt(operation)
    const workspace = this.store.workspace(userId)
    try {
      const sources = memory.sources(userId, operation.sourceIds)
      // All sources can have been withdrawn since this operation was queued. Do not send old text to Python.
      const result = sources.length === 0 ? { candidates: [], backendIds: [] } : await this.backend.extract({
        userId, operationId: operation.id, attemptId, sources, existing: memory.memories(userId).filter(item => item.status !== 'withdrawn' &&
          (!item.goalId || (!this.store.isGoalDeleted(item.goalId) &&
            (!workspace.version || this.store.getGoal(userId, item.goalId)?.status === 'active')))),
      })
      if (this.closed) return { processed: 0, saved: 0, status: 'pending' }
      if (this.store.workspace(userId).version !== workspace.version) return { processed: 0, saved: 0, status: 'idle' }
      if (!Array.isArray(result.candidates) || result.candidates.length > 100 || !Array.isArray(result.backendIds)
        || result.backendIds.some(id => typeof id !== 'string')) throw new Error('invalid memory response')
      // Validate the entire proposal before committing anything; malformed output must stay retryable.
      const candidates = result.candidates.map(candidate => MemoryCandidateSchema.parse(candidate))
      memory.recordSdkResult(attemptId, result.requestId, result.backendIds)
      let saved = 0
      memory.finish(operation, attemptId, result.requestId, result.backendIds, () => {
        // Re-read evidence after awaiting Python. A concurrent forget takes priority over extraction.
        const currentSources = memory.sources(userId, operation.sourceIds)
        for (const candidate of candidates.sort((a, b) => Math.max(...a.sourceMessageIds.map(id => currentSources.find(source => source.id === id)?.seq ?? 0))
          - Math.max(...b.sourceMessageIds.map(id => currentSources.find(source => source.id === id)?.seq ?? 0)))) {
          if (this.apply(userId, candidate, currentSources, result.backendIds)) saved++
        }
      })
      return { processed: operation.sourceIds.length, saved, status: 'done' }
    } catch (error) {
      if (!this.closed) memory.failAttempt(attemptId)
      // The reason code travels to the worker, so a failing batch says why instead of stalling silently.
      return { processed: 0, saved: 0, status: 'pending', reason: error instanceof MemoryBackendError ? error.reason : 'memory_unavailable' }
    }
  }

  async runDocument(userId: string, now: Date, canPublish: () => boolean, clock: () => Date) {
    const { backend } = this
    if (this.closed || !backend.summarize || !backend.verify) return
    return this.store.memoryDocument.run(userId, now, {
      summarize: input => backend.summarize!(input),
      verify: input => backend.verify!(input),
    }, () => !this.closed && canPublish(), clock)
  }

  async runBackfill(userId: string, canCommit: () => boolean, clock: () => Date) {
    const { memory } = this.store, workspace = this.store.workspace(userId).version
    if (this.closed || !this.backend.backfill) return
    const state = this.store.atomic(() => memory.startBackfill(userId, workspace))
    if (state.cursor >= state.through || (state.retryAt && state.retryAt > clock().toISOString())) return
    const sources = memory.sources(userId, undefined, false, state.through, state.cursor)
    const ids = sources.map(item => item.id)
    try {
      const existing = memory.documentFacts(userId, clock().getTime())
      const proposals = ids.length ? await this.backend.backfill({ userId, sources, existing }) : []
      const candidates = MemoryCandidateSchema.array().max(100).parse(proposals)
      if (candidates.some(candidate => candidate.backendIds.length)) throw new Error('backfill cannot claim SDK nodes')
      return this.store.atomic(() => {
        if (this.closed || !canCommit() || this.store.workspace(userId).version !== workspace ||
            memory.backfill(userId, workspace)?.cursor !== state.cursor) return
        const current = memory.sources(userId, ids, false, state.through, state.cursor)
        const next = sources.at(-1)?.seq ?? state.through
        const order = new Map(current.map(item => [item.id, item.seq]))
        const sourceSeq = (candidate: MemoryCandidate) => Math.max(...candidate.sourceMessageIds.map(id => order.get(id) ?? 0))
        let saved = 0, conflicts = 0
        for (const candidate of candidates.sort((a, b) => sourceSeq(a) - sourceSeq(b))) {
          if (this.apply(userId, candidate, current, [])) {
            saved++
            if (candidate.conflictsWith.length) conflicts++
          }
        }
        memory.advanceBackfill(userId, workspace, state.cursor, next, null)
        if (saved) this.store.memoryDocument.queue(userId, clock())
        return { workspace, cursor: next, processed: sources.length, saved, conflicts, pending: next < state.through }
      })
    } catch {
      if (!this.closed && canCommit() && this.store.workspace(userId).version === workspace) {
        const retryAt = new Date(clock().getTime() + Math.min(30, 2 ** state.failures) * 60_000).toISOString()
        this.store.atomic(() => memory.advanceBackfill(userId, workspace, state.cursor, state.cursor, retryAt))
        return { workspace, cursor: state.cursor, processed: 0, saved: 0, conflicts: 0, pending: true, reason: 'memory_backfill_unavailable', retryAt }
      }
    }
  }

  /** Consecutive failed attempts of this user's pending operations; a completed page resets the streak. */
  failureStreak(userId: string): number { return this.store.memory.failureStreak(userId) }

  private apply(userId: string, candidate: MemoryCandidate, sources: MemorySource[], backendIds: string[]): boolean {
    const memory = this.store.memory
    if (!['preference', 'fact'].includes(candidate.category)) return false
    const evidence = candidate.sourceMessageIds.map(id => sources.find(source => source.id === id))
    if (evidence.some(source => source === undefined)) return false
    const verified = evidence as MemorySource[]
    // Return the user's actual words as content: an LLM cannot smuggle invented facts into an otherwise valid quote.
    const matching = verified.filter(source => source.text.includes(candidate.quote))
    if (!matching.length) return false
    if (candidate.assertion === 'explicit' && /[?？]\s*$/.test(candidate.quote)) return false
    if (verified.some(source => source.feedbackGoalId !== undefined && source.feedbackGoalId !== candidate.goalId)) return false
    if (candidate.goalId !== undefined && !verified.every(source => source.goalIds.includes(candidate.goalId!))) return false
    if (candidate.backendIds.some(id => !backendIds.includes(id))) throw new Error('unknown SDK reference')
    const sourceSeq = Math.max(...matching.map(source => source.seq))
    if (memory.suppressed(userId, candidate, sourceSeq)) return false
    const previous = memory.memories(userId)
    const cutoff = this.store.workspace(userId).messageSeq
    if (verified.some(source => source.seq <= cutoff)) {
      const retained = previous.find(item => item.status === 'active' && item.goalId === undefined && candidate.goalId === undefined
        && item.topic === candidate.topic && item.category === candidate.category && item.content === candidate.quote
        && candidate.sourceMessageIds.every(id => item.sourceMessageIds.includes(id)))
      if (retained) memory.indexRetained(retained, candidate.backendIds)
      return false
    }
    const related = previous.filter(item => item.topic === candidate.topic && item.goalId === candidate.goalId
      && (item.status === 'active' || item.status === 'conflict'))
    const now = Date.now()
    // Expired history remains a valid relationship target, but cannot create a current conflict.
    const current = related.filter(item => item.expiresAt === undefined || Date.parse(item.expiresAt) > now)
    // Rebuilding the projection or replaying a backlog cannot undo a newer governed user statement.
    if (related.some(item => item.sourceSeq > sourceSeq)) return false
    const relationshipIds = [...candidate.replaces, ...candidate.conflictsWith]
    const targets = relationshipIds.map(id => related.find(item => item.id === id))
    // Never let generated ids supersede another user's fact, another scope or a newer input.
    if (targets.some(item => item === undefined || item.sourceSeq >= sourceSeq)) return false
    if (candidate.replaces.some(id => candidate.conflictsWith.includes(id))) return false
    const same = current.find(item => item.content === candidate.quote)
    let status: GovernedMemory['status'] = candidate.assertion === 'explicit' ? 'active' : 'candidate'
    if (candidate.expiresAt && Date.parse(candidate.expiresAt) <= now) status = 'candidate'
    if (!relationshipIds.length && same?.status === status && same.sourceSeq === sourceSeq && candidate.sourceMessageIds.every(id => same.sourceMessageIds.includes(id))
      && candidate.backendIds.every(id => same.backendIds.includes(id))) return false
    if (status === 'active') {
      const unresolved = current.filter(item => item.id !== same?.id && !candidate.replaces.includes(item.id))
      const conflicts = current.filter(item => candidate.conflictsWith.includes(item.id))
      if (conflicts.length) {
        status = 'conflict'
        for (const item of conflicts) memory.setStatus(userId, item.id, 'conflict')
      } else if (unresolved.length) {
        // A classifier topic alone cannot invalidate an existing statement.
        status = 'candidate'
      } else {
        for (const id of candidate.replaces) memory.setStatus(userId, id, 'superseded')
      }
    } else if (relationshipIds.length) return false // inference cannot invalidate an explicit preference
    memory.save(userId, candidate, sourceSeq, candidate.backendIds, status)
    return true
  }

  /** Missing recall never widens a scope; an outage returns explicitly marked SQLite fallback. */
  async search(scope: { userId: string; goalId?: string }, query: string, limit = 10): Promise<{
    memories: GovernedMemory[]; history: GovernedMemory[]; degraded: boolean; needsClarification: boolean
  }> {
    if (this.closed) throw new Error('memory service closed')
    if (typeof query !== 'string' || !query.trim() || query.length > 2000) throw new Error('invalid memory query')
    const size = Math.max(1, Math.min(50, Math.floor(limit)))
    if (!Number.isFinite(size)) throw new Error('invalid memory limit')
    const initial = this.store.memory.effective(scope.userId, scope.goalId) // validate ownership before calling a remote model
    const workspace = this.store.workspace(scope.userId).version
    let ids: string[] = [], degraded = this.store.memory.projectionPending(scope.userId)
    if (!degraded && (!initial.length || initial.some(item => item.backendIds.length > 0))) {
      try { ids = await this.backend.search({ userId: scope.userId, query, limit: size }) }
      catch { degraded = true }
    }
    if (this.closed) throw new Error('memory service closed')
    degraded ||= this.store.memory.projectionPending(scope.userId) || this.store.workspace(scope.userId).version !== workspace
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) degraded = true
    const effective = this.store.memory.effective(scope.userId, scope.goalId)
    const ranks = new Map(degraded ? [] : ids.map((id, index) => [id, index]))
    const rank = (item: GovernedMemory) => Math.min(...item.backendIds.map(id => ranks.get(id) ?? Infinity))
    const matched = degraded ? [] : effective.filter(item => Number.isFinite(rank(item))).sort((a, b) => rank(a) - rank(b))
    const unindexed = effective.filter(item => item.backendIds.length === 0)
    degraded ||= matched.length === 0 && (unindexed.length > 0 || workspace > 0 && effective.length > 0)
    const ranked = degraded ? effective : [...matched, ...unindexed]
    const now = Date.now()
    const needsClarification = this.store.memory.memories(scope.userId).some(item => item.status === 'conflict'
      && (item.goalId === undefined || item.goalId === scope.goalId)
      && (item.expiresAt === undefined || Date.parse(item.expiresAt) > now))
    return { memories: ranked.slice(0, size), history: this.history(scope).slice(0, size), degraded, needsClarification }
  }
  /** Non-current evidence remains intelligible to the planner, with its status and source order intact. */
  private history(scope: { userId: string; goalId?: string }): GovernedMemory[] {
    return this.store.memory.memories(scope.userId).filter(item => item.status !== 'active'
      && (item.goalId === undefined || item.goalId === scope.goalId))
      .sort((a, b) => b.sourceSeq - a.sourceSeq || b.revision - a.revision)
  }
  private derived(scope: { userId: string; goalId?: string }): DerivedMemory[] {
    return scope.goalId === undefined ? [] : derivedMemories(this.store, scope.userId, scope.goalId, Date.now())
  }
  /** Deterministic keyset pagination, independent of the embedding index. */
  list(scope: Scope, cursor?: string, limit = 10, ticketId?: string) {
    if (this.closed) throw new Error('memory service closed')
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('invalid memory list limit')
    const statements = this.store.memory.effective(scope.userId, scope.goalId).map(statement)
    const rows = [...statements, ...this.derived(scope)].sort((a, b) => a.id.localeCompare(b.id, 'en'))
    const page = rows.filter(item => cursor === undefined || item.id > cursor).slice(0, limit + 1)
    return { items: this.present(scope, page.slice(0, limit), ticketId), next_cursor: page.length > limit ? page[limit - 1]!.id : null }
  }
  /** Returns a projection only after the existing private read rechecks the bound scope and source. */
  sourceObservation(scope: SourceReadScope, requestId: string): DerivedMemory | undefined {
    if (this.closed) throw new Error('memory service closed')
    return tradingMemory(this.store, scope, requestId)
  }
  present<T extends MemoryEntry>(scope: Scope, items: T[], ticketId?: string, source?: SourceReadScope): (T & { evidence_id?: string })[] {
    if (!ticketId || !items.length) return items
    const workspaceVersion = this.store.workspace(scope.userId).version
    return items.map(item => {
      if (item.status !== 'active') return item
      const evidence = { id: item.id, kind: item.kind, sourceIds: item.sourceIds, fingerprint: fingerprint(item) }
      const evidenceId = 'me_' + digest([ticketId, scope.userId, scope.goalId, workspaceVersion, item.id, evidence.fingerprint]).slice(0, 40)
      this.reads.delete(evidenceId)
      this.reads.set(evidenceId, { ticketId, scope, workspaceVersion, evidence, source })
      if (this.reads.size > 2048) this.reads.delete(this.reads.keys().next().value!)
      return { ...item, evidence_id: evidenceId }
    })
  }
  verifyEvidence(scope: Scope, ticketId: string, ids: string[]): UsedMemoryEvidence[] | undefined {
    const version = this.store.workspace(scope.userId).version
    const statements = this.store.memory.effective(scope.userId, scope.goalId).map(statement)
    const derived = this.derived(scope)
    const used: UsedMemoryEvidence[] = []
    for (const id of new Set(ids)) {
      const read = this.reads.get(id)
      if (!read || read.ticketId !== ticketId || read.workspaceVersion !== version
        || read.scope.userId !== scope.userId || read.scope.goalId !== scope.goalId) return undefined
      const current = read.source ? this.sourceObservation(read.source, read.evidence.sourceIds[0]!)
        : [...statements, ...derived].find(item => item.id === read.evidence.id)
      if (!current || current.status !== 'active' || fingerprint(current) !== read.evidence.fingerprint) return undefined
      used.push(read.evidence)
    }
    return used
  }
  feedbackVisible(userId: string, goalId: string | undefined, taskId: string | undefined, messageId: string): boolean {
    return !this.store.memory.blocked(userId, messageId) &&
      !(goalId && taskId && this.store.memory.derivedWithdrawn(userId, feedbackMemoryId(goalId, taskId), goalId))
  }
  /** Synchronous and local. Chat history and goals/tasks are deliberately untouched (D13/D16). */
  forget(scope: Scope & { ticketId?: string }, memoryId: string): { withdrawnIds: string[] } {
    if (this.closed) throw new Error('memory service closed')
    if (scope.goalId !== undefined) this.store.memory.assertGoal(scope.userId, scope.goalId)
    const receivedPrivate = scope.goalId !== undefined && scope.ticketId !== undefined && memoryId === tradingMemoryId(scope.goalId)
      && [...this.reads.values()].some(read => read.ticketId === scope.ticketId && read.scope.userId === scope.userId
        && read.scope.goalId === scope.goalId && read.evidence.id === memoryId && read.workspaceVersion === this.store.workspace(scope.userId).version)
    if (scope.goalId !== undefined && memoryId.startsWith('dmem_') && (receivedPrivate
      || this.derived(scope).some(item => item.id === memoryId)
      || this.store.memory.derivedWithdrawn(scope.userId, memoryId, scope.goalId))) {
      this.store.memory.forgetDerived(scope.userId, memoryId, scope.goalId)
      return { withdrawnIds: [memoryId] }
    }
    const item = this.store.memory.memories(scope.userId).find(memory => memory.id === memoryId)
    if (!item || (item.goalId !== undefined && item.goalId !== scope.goalId)) throw new Error('memory resource not found')
    return { withdrawnIds: this.store.memory.forget(scope.userId, memoryId) }
  }
  /** Host context builder: current facts and labelled history stay distinct; unrelated old conversation remains readable. */
  context<T extends Pick<MessageRow, 'id' | 'userId' | 'text'>>(scope: { userId: string; goalId?: string }, messages: T[]): {
    messages: T[]; memories: GovernedMemory[]; history: GovernedMemory[]; derived: DerivedMemory[]
  } {
    return { messages: messages.filter(message => message.userId === scope.userId && this.store.memory.contextAllowed(scope.userId, message.id, message.text)),
      memories: this.store.memory.effective(scope.userId, scope.goalId), history: this.history(scope).slice(0, 20),
      derived: this.derived(scope).slice(0, 8) }
  }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.reads.clear()
    await this.backend.close()
    await this.busy?.catch(() => {})
  }
}
