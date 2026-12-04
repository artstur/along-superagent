/** Memory governance. SDK writes/recall are untrusted proposals; only SQLite facts leave this service. */
import { createHash } from 'node:crypto'
import type { AlongStore, MessageRow } from '../store.ts'
import { MemoryBackendError, MemoryCandidateSchema, type GovernedMemory, type MemoryBackend, type MemoryCandidate, type MemorySource, type UsedMemoryEvidence } from './model.ts'
import { derivedMemories, feedbackMemoryId, tradingMemory, tradingMemoryId, type DerivedMemory } from './observations.ts'
import { currentAvailability, decisionWindow, isLimit, memoryTerms, relevantObservations, relevantStatements } from './recall.ts'
import { InteractiveRecall } from './interactive-recall.ts'
import { civilDayBounds, civilMinutesAfter } from '../task-schedule.ts'
import type { SourceReadScope } from '../source-state.ts'

type Scope = { userId: string; goalId?: string; ticketId?:string; historyRequest?:string }
type RecallView = ReturnType<AlongStore['memory']['recallView']>
type DecisionHints = {userId:string;goalId?:string;workspace:number;query:string;ids:string[];degraded:boolean}
type HistoricalMemory = Omit<GovernedMemory,'status'> & {status:GovernedMemory['status']|'expired'}
type Presented<T> = T & {evidence_id?:string}
const statement = (item: GovernedMemory) => ({
  id: item.id, kind: 'statement' as const, attributeKey: item.topic, goalId: item.goalId, status: item.status,
  content: item.content, planningScope:item.planningScope, category: item.category, expiresAt: item.expiresAt, revision: item.revision, sourceIds: item.sourceMessageIds,
})
type MemoryEntry = ReturnType<typeof statement> | DerivedMemory
type TaskWindow = NonNullable<UsedMemoryEvidence['taskWindow']>
const asEntry=(item:MemoryEntry|GovernedMemory):MemoryEntry => 'kind' in item ? item : statement(item)
type MemoryRead = { ticketId: string; scope: Scope; workspaceVersion: number; evidence: UsedMemoryEvidence; source?: SourceReadScope }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fingerprint = (item: MemoryEntry) => digest(item.kind === 'feedback'
  ? { ...item, window: undefined } // The cutoff's clock advances even when the persisted sample set is identical.
  : item)

const shortWindow=/(?:今天|今日|本周|这周|这个星期|本星期|\btoday\b|\bthis week\b)/iu
// A bare dislike is a candidate. An explicit ongoing instruction about future scheduling has different authority.
const negativePreference=/(?:不(?:太|大|怎么|再|那么)?(?:喜欢|喜爱|偏好|爱好)|没(?:有)?(?:那么)?喜欢|\b(?:do not|don['’]t|never)\s+(?:really\s+)?(?:like|enjoy|prefer)\b|\bdislike\b)/iu
const futureLimit=/(?:以后|今后|从今|长期|每次|from now on|going forward).{0,80}(?:绝不|不要|别|不(?:能|得|再)|避免|never|do not|don['’]t).{0,20}(?:安排|排在|排到|提醒|推荐|通知|发送|加入|添加|schedule|remind|recommend|send|include)/iu
const negation=/不|没|别|避免|禁止|\b(?:not|never|don['’]t|avoid)\b/iu
function sourceAssertion(candidate:MemoryCandidate,sources:MemorySource[]):MemoryCandidate['assertion']|undefined {
  const quote=candidate.quote.trim()
  let bare=false,direct=false
  for(const {text} of sources){
    // Inspect the whole original clause so a substring cannot turn “不喜欢” into “喜欢”.
    for(let offset=text.indexOf(quote);offset>=0;offset=text.indexOf(quote,offset+quote.length)){
      const prefix=text.slice(0,offset).split(/[。！？!?；;，,\n]/u).at(-1)??''
      const suffix=/[。.!！]$/u.test(quote)?'':text.slice(offset+quote.length).split(/[。！？!?；;，,\n]/u)[0]??''
      const clause=prefix+quote+suffix
      if(futureLimit.test(clause) && !negation.test(quote))return
      if(negativePreference.test(clause)){
        if(!negativePreference.test(quote))return
        bare=true
      }
      if(!prefix.trim() && !suffix.replace(/[。.!！]/gu,'').trim() && futureLimit.test(quote) &&
        !/[“”「」"？?]|假设|如果|比如|例如|他说|她说|据说|\b(?:suppose|example|if)\b/iu.test(text))direct=true
    }
  }
  if(bare&&!direct&&candidate.assertion==='explicit')return 'negated'
  if(futureLimit.test(quote)&&!direct&&candidate.assertion==='explicit')return 'negated'
  if(direct&&candidate.assertion==='negated')return 'explicit'
  return candidate.assertion
}
function temporaryExpiry(quote:string, source:MemorySource):string|undefined {
  if (!source.timezone || !source.receivedAt || !shortWindow.test(quote)) return
  // A qualified part of a day or an additional relative limit cannot be widened to the whole week.
  if (/(?:(?:这|本)(?:周|星期)|星期)[一二三四五六日天末]|周末|明天|下周|之前|截至|截止|直到|从.{0,10}起|(?:至|到)(?:周|星期|\d)|[午晚]前|\b(?:until|before|from|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.test(quote)) return
  try {
    const [start,end]=civilDayBounds(source.receivedAt,source.timezone)
    if (/今天|今日|\btoday\b/iu.test(quote)) return end
    const weekday=new Intl.DateTimeFormat('en-US',{timeZone:source.timezone,weekday:'short'}).format(Date.parse(source.receivedAt))
    const index=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].indexOf(weekday)
    return index<0 ? undefined : civilMinutesAfter(start,source.timezone,(7-index)*1440)
  } catch { return undefined }
}

function evidenceMatches(item:MemoryEntry|undefined, evidence:UsedMemoryEvidence):boolean {
  return item?.status==='active' && item.kind===evidence.kind && item.id===evidence.id && fingerprint(item)===evidence.fingerprint
    && JSON.stringify(item.sourceIds)===JSON.stringify(evidence.sourceIds)
}

/** Future applicability is valid only while this owned task still holds the host-read clock. */
function taskWindowTime(store:AlongStore,scope:Scope,window:TaskWindow) {
  if(!scope.goalId)return
  const task=store.getTask(scope.userId,window.taskId)
  if(task?.goalId!==scope.goalId || task.status!=='open'||!task.scheduledAt||Date.parse(task.scheduledAt)!==Date.parse(window.scheduledAt))return
  return Math.max(Date.now(),Date.parse(window.scheduledAt))
}
function windowEvidence(store:AlongStore,scope:Scope,window:TaskWindow,proposedAt?:string) {
  const original=taskWindowTime(store,scope,window)
  const at=original===undefined || !proposedAt ? original : Math.max(Date.now(),Date.parse(proposedAt))
  if(at===undefined || !Number.isFinite(at))return new Map<string,ReturnType<typeof statement>>()
  return new Map(store.memory.effective(scope.userId,scope.goalId,at).map(row=>[row.id,statement(row)]))
}

/** A later suggestion acceptance can only reuse evidence that SQLite can independently reconstruct. */
export function isCurrentMemoryEvidence(store:AlongStore,scope:Scope,used:UsedMemoryEvidence[],proposedAt?:string):boolean {
  const statements=store.memory.effective(scope.userId,scope.goalId).map(statement)
  const derived=scope.goalId && used.some(item=>item.kind!=='statement') ? derivedMemories(store,scope.userId,scope.goalId,Date.now()) : []
  const current=new Map<string,MemoryEntry>([...statements,...derived].map(row=>[row.id,row]))
  const time=proposedAt ? Date.parse(proposedAt) : undefined
  if(time!==undefined && !Number.isFinite(time))return false
  const proposed=time!==undefined && used.some(item=>item.kind==='statement'&&!item.taskWindow)
    ? new Map(store.memory.effective(scope.userId,scope.goalId,Math.max(Date.now(),time)).map(row=>[row.id,statement(row)])) : undefined
  const windows=new Map<string,ReturnType<typeof windowEvidence>>()
  const at=(item:UsedMemoryEvidence,window:TaskWindow,time?:string)=>{
    const key=JSON.stringify([window,time])
    if(!windows.has(key))windows.set(key,windowEvidence(store,scope,window,time))
    return evidenceMatches(windows.get(key)!.get(item.id),item)
  }
  return used.every(item=>{
    if(!item.taskWindow)return evidenceMatches(current.get(item.id),item) && (item.kind!=='statement' || !proposed || evidenceMatches(proposed.get(item.id),item))
    return at(item,item.taskWindow) && (!proposedAt || at(item,item.taskWindow,proposedAt))
  })
}

/** Governs SDK proposals and serves only current, owned, applicable SQLite memories to planning callers. */
export class MemoryService {
  private busy: Promise<unknown> | undefined
  private closed = false
  private readonly interactiveRecall=new InteractiveRecall()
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
      const candidates = result.candidates.map(raw => {const candidate=MemoryCandidateSchema.parse(raw);return {...candidate,planningScope:candidate.planningScope??'topic' as const}})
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

  /** A direct Worker can persist the person's own explicit statement before the next maintenance batch. */
  remember(scope:Scope,event:string|undefined,input:{quote:string;topic:string;category:'preference'|'fact'|'temporary';planningScope?:MemoryCandidate['planningScope'];scope:'account'|'goal';replaces?:string}) {
    return this.store.atomic(()=>{
      const {userId,goalId}=scope
      if (!event || this.store.findInboxEvent(userId,event)?.eventType!=='along.user_message'
        || !this.store.isCurrentChatInput(userId,event,goalId)) return {status:'unavailable',reason:'current_chat_required'}
      const message=this.store.getMessage(userId,`msg:${userId}:${event}`)
      if (!message || message.direction!=='inbound' || message.role!=='user' || message.audience!=='conversation'
        || (input.scope==='goal' && (!goalId || !this.store.messageLinkedToGoal(message.id,goalId)))) return {status:'unavailable',reason:'scope_mismatch'}
      const strip=(s:string)=>s.trim().replace(/[。.!！]+$/u,'').trim()
      // Whole statements protect qualifications such as “我朋友说”, “假设” and “这个目标”.
      const quote=strip(input.quote)
      const sentence=message.text.split(/(?<=[。！？!?])|\n/u).some(s=>strip(s)===quote)
      if (!sentence || !quote || !message.text.includes(input.quote) || /[?？]|[“”「」"]|假设|如果|例如|比如|据说|(?:朋友|别人|同事|他说|她说).{0,4}(?:说|喜欢)|不要记|别记|不用记|忘记|忘掉|\b(?:if|suppose|forget|hypothetical)\b/iu.test(quote)
        || !(input.category==='temporary' ? shortWindow.test(quote) : /请记|记住|以后|今后|长期|一直|通常|我(?:更)?(?:喜欢|偏好|习惯)|\b(?:remember|prefer|usually|always|from now on)\b/iu.test(quote))) {
        return {status:'unavailable',reason:'explicit_statement_required'}
      }
      if (input.scope==='account' && /(?:仅|只|本|这个|当前).{0,8}(?:目标|计划|项目)|\b(?:only (?:here|for)|this (?:goal|project))\b/iu.test(quote)) return {status:'unavailable',reason:'goal_scope_required'}
      if (input.replaces && !/更正|改(?:成|为|在|到)|改一下|取代|不再|而是|纠正|instead|correct|replace/iu.test(quote)) return {status:'unavailable',reason:'correction_required'}
      const source=this.store.memory.sources(userId,[message.id])
      const candidate:MemoryCandidate={quote:input.quote,topic:input.topic,category:input.category,planningScope:input.planningScope,assertion:'explicit',
        sourceMessageIds:[message.id],...(input.scope==='goal'?{goalId}:{}),backendIds:[],replaces:input.replaces?[input.replaces]:[],conflictsWith:[]}
      const changed=this.apply(userId,candidate,source,[])
      const record=this.store.memory.memories(userId).find(m=>m.goalId===candidate.goalId && m.topic===input.topic && m.content===input.quote && m.sourceMessageIds.includes(message.id))
      if (changed) this.store.memoryDocument.queue(userId,new Date())
      return record?{status:record.status,memory_id:record.id,reused:!changed}:{status:'unavailable',reason:'statement_not_eligible'}
    })
  }

  private apply(userId: string, candidate: MemoryCandidate, sources: MemorySource[], backendIds: string[]): boolean {
    const memory = this.store.memory
    if (!['preference', 'fact','temporary'].includes(candidate.category)) return false
    const evidence = candidate.sourceMessageIds.map(id => sources.find(source => source.id === id))
    if (evidence.some(source => source === undefined)) return false
    const verified = evidence as MemorySource[]
    // Return the user's actual words as content: an LLM cannot smuggle invented facts into an otherwise valid quote.
    const matching = verified.filter(source => source.text.includes(candidate.quote))
    if (!matching.length) return false
    const assertion=sourceAssertion(candidate,matching)
    if(!assertion)return false
    if(assertion!==candidate.assertion)candidate={...candidate,assertion}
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
    // The fast path and background extractor may label the same quotation differently.
    // Reindex its existing decision without rewriting scope or reviving a superseded revision.
    const quote=candidate.quote.trim().replace(/[。！？.!?]+$/u,'')
    const replay=previous.find(row=>row.assertion==='explicit' && row.status!=='candidate'
      && quote.length>0 && row.content.includes(quote) && matching.every(source=>row.sourceMessageIds.includes(source.id)))
    if (replay) {
      if (replay.status!=='active') return false
      const classified=candidate.quote===replay.content && candidate.goalId===replay.goalId && candidate.category===replay.category
        && memory.classifyPlanning(replay,candidate.planningScope)
      const indexed=candidate.backendIds.some(id=>!replay.backendIds.includes(id))
      if(indexed)memory.indexRetained(replay,candidate.backendIds)
      return !!classified || indexed
    }
    if (candidate.category==='temporary') {
      if (candidate.assertion!=='explicit' || matching.length!==1 || !candidate.goalId && /(?:这个目标|本目标|这项任务)/u.test(candidate.quote)) return false
      const expiresAt=temporaryExpiry(candidate.quote,matching[0]!)
      if (!expiresAt || Date.parse(expiresAt)<=Date.now() || candidate.expiresAt && Date.parse(expiresAt)!==Date.parse(candidate.expiresAt)) return false
      // A temporary override never changes the durable statement or its revision.
      const row={...candidate,expiresAt}
      memory.save(userId,row,sourceSeq,candidate.backendIds,'active')
      return true
    }
    const clause=matching[0]!.text.split(/[。！？!？\n]/u).find(part=>part.includes(candidate.quote))??candidate.quote
    if (shortWindow.test(clause) && !/以后|长期|从今|从现在|每(?:天|周|次)|一直|from now on|always|usually/iu.test(candidate.quote)) return false
    const related = previous.filter(item => item.category!=='temporary' && item.topic === candidate.topic && item.goalId === candidate.goalId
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
      && candidate.backendIds.every(id => same.backendIds.includes(id)) && (!candidate.planningScope || same.planningScope===candidate.planningScope)) return false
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
  async search(scope: Scope, query: string, limit = 10): Promise<{
    memories: Presented<GovernedMemory>[]; history: HistoricalMemory[]; degraded: boolean; needsClarification: boolean
  }> {
    if (this.closed) throw new Error('memory service closed')
    if (typeof query !== 'string' || !query.trim() || query.length > 2000) throw new Error('invalid memory query')
    const size = Math.max(1, Math.min(50, Math.floor(limit)))
    if (!Number.isFinite(size)) throw new Error('invalid memory limit')
    let view = this.store.memory.recallView(scope.userId, scope.goalId)
    const workspace = this.store.workspace(scope.userId).version
    let ids: string[] = [], degraded = this.store.memory.projectionPending(scope.userId)
    if (!degraded && (!view.eligible.length || view.eligible.some(item => item.backendIds.length > 0))) {
      try {
        const input={userId:scope.userId,query,limit:size}
        ids=await (scope.ticketId ? this.interactiveRecall.search(this.backend,input) : this.backend.search(input))
      }
      catch { degraded = true }
      // Recheck the source and permissions only when an asynchronous lookup could have changed them.
      if (this.closed) throw new Error('memory service closed')
      view=this.store.memory.recallView(scope.userId, scope.goalId)
    }
    if (this.closed) throw new Error('memory service closed')
    degraded ||= this.store.memory.projectionPending(scope.userId) || this.store.workspace(scope.userId).version !== workspace
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) degraded = true
    const terms=memoryTerms(query)
    const matched=this.semantic(view,terms,degraded?[]:ids)
    degraded ||= !matched.length && view.eligible.some(item=>!item.backendIds.length || item.category==='temporary' || workspace>0)
    const local=degraded?view.eligible:view.eligible.filter(item=>!item.backendIds.length || item.category==='temporary')
    const ranked=this.current(view,[...matched,...relevantStatements(local,terms)])
    const historical=this.store.memory.history(scope.userId,scope.goalId,Date.now())
    const selected=decisionWindow(ranked,view.active,historical,undefined,size)
    const memories=this.recalled(scope,selected.items,scope.ticketId,'supplement')
    const history=this.history(scope,terms,memories,historical)
    const now=Date.now()
    const needsClarification=history.some(item=>item.status==='conflict' && (!item.expiresAt || Date.parse(item.expiresAt)>now))
    return { memories, history:history.slice(0,size), degraded, needsClarification }
  }
  private semantic(view:RecallView,terms:string[],ids:string[]) {
    if (!ids.length) return []
    const ranks=new Map(ids.map((id,index)=>[id,index]))
    const groups=new Map<number,GovernedMemory[]>()
    for(const item of view.eligible) {
      const rank=Math.min(...item.backendIds.map(id=>ranks.get(id)??Infinity))
      if (!Number.isFinite(rank)) continue
      const group=groups.get(rank)??[]
      group.push(item);groups.set(rank,group)
    }
    // One SDK node can describe a whole batch. Its ID alone does not rank siblings within that batch.
    return [...groups.entries()].sort(([a],[b])=>a-b).flatMap(([,rows])=>rows.length===1?rows:relevantStatements(rows,terms))
  }
  private current(view:RecallView,ranked:GovernedMemory[]) {
    return [...new Set(ranked.map(row=>view.overrides.get(row.topic)??row))]
  }
  /** The SDK only ranks candidates. The caller re-reads the current ticket, input, and SQLite facts after waiting. */
  decisionHints(scope:Scope,query:string):Promise<DecisionHints>|DecisionHints|undefined {
    if (this.closed) throw new Error('memory service closed')
    if (!query.trim() || scope.historyRequest || !this.store.memory.hasIndexedCandidate(scope.userId,scope.goalId)) return
    const view=this.store.memory.recallView(scope.userId,scope.goalId)
    if (!view.eligible.length) return
    const local=new Set(relevantStatements(view.eligible,memoryTerms(query)))
    const indexed=view.eligible.filter(row=>row.backendIds.length)
    // An incidental keyword match must not suppress a possible paraphrase of an indexed account constraint.
    if (local.size && !indexed.some(row=>row.goalId===undefined && !local.has(row) && isLimit(view.overrides.get(row.topic)??row))) return
    const hint={userId:scope.userId,goalId:scope.goalId,query,workspace:this.store.workspace(scope.userId).version}
    const unavailable={...hint,ids:[],degraded:true}
    if (!indexed.length || this.store.memory.projectionPending(scope.userId)) return unavailable
    return this.interactiveRecall.search(this.backend,{userId:scope.userId,query:query.slice(0,2000),limit:8})
      .then(ids=>Array.isArray(ids)&&ids.every(id=>typeof id==='string') ? {...hint,ids,degraded:false} : unavailable,()=>unavailable)
  }
  private history(scope: Scope, terms?:string[], matched:GovernedMemory[]=[],rows=this.store.memory.history(scope.userId,scope.goalId,Date.now())): HistoricalMemory[] {
    const now=Date.now()
    const expired=(row:GovernedMemory)=>row.expiresAt!==undefined && Date.parse(row.expiresAt)<=now
    const topics=new Set(matched.map(item=>JSON.stringify([item.goalId,item.topic])))
    const relevant=terms ? new Set(relevantStatements(rows,terms).map(item=>item.id)) : undefined
    const requested=scope.historyRequest ? new Set(relevantStatements(rows,memoryTerms(scope.historyRequest).filter(term=>!['偏好','记忆','记录','撤回','忘记','删除','追溯','回顾','查看','告诉','已经','曾经','过去','之前','原话','先前','原来','当时','memory','deleted','forgotten','withdrawn'].includes(term))).map(item=>item.id)) : undefined
    return rows.filter(item=>!relevant || relevant.has(item.id) || topics.has(JSON.stringify([item.goalId,item.topic]))).map(item=>{
      if (item.status!=='withdrawn' && !item.sourceMessageIds.some(id=>this.store.memory.blocked(scope.userId,id)) || requested?.has(item.id))
        return item.status==='active' && expired(item) ? {...item,status:'expired' as const} : item
      // Keep a tombstone for transparent status while withholding the original text and recovery paths.
      return {...item,content:'',topic:'',sourceMessageIds:[],backendIds:[]}
    })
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
    return { items: this.recalled(scope, page.slice(0, limit), ticketId,'supplement'), next_cursor: page.length > limit ? page[limit - 1]!.id : null }
  }
  /** Returns a projection only after the existing private read rechecks the bound scope and source. */
  sourceObservation(scope: SourceReadScope, requestId: string): DerivedMemory | undefined {
    if (this.closed) throw new Error('memory service closed')
    return tradingMemory(this.store, scope, requestId)
  }
  /** A write must refresh even if the Worker omitted the IDs of statements it just read. */
  needsMemoryRefresh(scope:Scope,ticketId:string):boolean {
    const read=this.store.memory.ticketRead(ticketId,scope.userId,scope.goalId)
    return !!read && (read.version!==this.store.workspace(scope.userId).version || !isCurrentMemoryEvidence(this.store,scope,read.statements))
  }
  releaseMemoryReads(ticketId:string):void {
    this.store.memory.releaseTicket(ticketId)
    for (const [id,read] of this.reads) if (read.ticketId===ticketId) this.reads.delete(id)
  }
  private recalled<T extends MemoryEntry | GovernedMemory>(scope:Scope,items:T[],ticketId?:string,mode:'context'|'supplement'='context',window?:TaskWindow):Presented<T>[] {
    const presented=this.present(scope,items,ticketId,undefined,window)
    if (ticketId) {
      const statements=presented.flatMap(row=>{
        const evidence=row.evidence_id && this.reads.get(row.evidence_id)?.evidence
        return evidence && evidence.kind==='statement' ? [evidence] : []
      })
      const version=this.store.workspace(scope.userId).version
      const prior=mode==='supplement'?this.store.memory.ticketRead(ticketId,scope.userId,scope.goalId):undefined
      // A narrow lookup or the next catalogue page cannot vouch for the rest of the decision context.
      // Reopening the normal context deliberately starts a fresh decision using today's evidence.
      if (!prior || prior.version===version) {
        const evidence=prior ? [...new Map([...prior.statements,...statements].map(row=>[JSON.stringify([row.id,row.taskWindow]),row])).values()] : statements
        this.store.memory.recordTicketRead(ticketId,scope.userId,scope.goalId,version,evidence)
      }
    }
    return presented
  }
  present<T extends MemoryEntry | GovernedMemory>(scope: Scope, items: T[], ticketId?: string, source?: SourceReadScope, taskWindow?:TaskWindow): (T & { evidence_id?: string })[] {
    if (!ticketId || !items.length) return items
    const workspaceVersion = this.store.workspace(scope.userId).version
    return items.map(item => {
      if (item.status !== 'active') return item
      const current=asEntry(item)
      const evidence = { id: current.id, kind: current.kind, sourceIds: current.sourceIds, fingerprint: fingerprint(current),...(taskWindow?{taskWindow}:{}) }
      const evidenceId = 'me_' + digest([ticketId, scope.userId, scope.goalId, workspaceVersion, item.id, evidence.fingerprint,...(taskWindow?[taskWindow]:[])]).slice(0, 40)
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
      const current = read.evidence.taskWindow ? windowEvidence(this.store,scope,read.evidence.taskWindow).get(read.evidence.id)
        : read.source ? this.sourceObservation(read.source, read.evidence.sourceIds[0]!)
        : [...statements, ...derived].find(item => item.id === read.evidence.id)
      if (!evidenceMatches(current,read.evidence)) return undefined
      used.push(read.evidence)
    }
    return used
  }
  feedbackVisible(userId: string, goalId: string | undefined, taskId: string | undefined, messageId: string): boolean {
    return !this.store.memory.blocked(userId, messageId) &&
      !(goalId && taskId && this.store.memory.derivedWithdrawn(userId, feedbackMemoryId(goalId, taskId), goalId))
  }
  forgetTargetMatches(scope:Scope,id:string,text:string):boolean {
    const records=this.store.memory.memories(scope.userId).filter(m=>!m.goalId || m.goalId===scope.goalId)
    const observations=this.derived(scope)
    const terms=memoryTerms(text).filter(t=>!['偏好','记忆','记录','时间','之前','忘记','忘掉','删除','请','我的','那条','这条','关于','已经','memory','forget','preference','delete','the'].includes(t))
    const target=records.find(m=>m.id===id)
    if (text.includes(id) || /(?:所有|全部).{0,4}(?:记忆|偏好)|all (?:my )?(?:memories|preferences)/iu.test(text)) return true
    if (target && (text.includes(target.content) || relevantStatements([target],terms).length)) return true
    if (relevantObservations(observations,terms).some(m=>m.id===id)) return true
    if (scope.goalId && id===tradingMemoryId(scope.goalId) && /交易|持仓|trading|positions/iu.test(text)) return true
    const effective=[...records.filter(m=>m.status==='active'),...observations]
    return /(?:刚才|这|那)(?:说的|说过的)?(?:一)?条|that (?:one|memory)/iu.test(text) && effective.length===1 && effective[0]!.id===id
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
  context<T extends Pick<MessageRow, 'id' | 'userId' | 'text'>>(scope:Scope,messages:T[],focus?:{query:string;taskId?:string;scheduledAt?:string;hints?:DecisionHints}): {
    messages:T[]; memories:Presented<GovernedMemory>[]; history:HistoricalMemory[]; derived:DerivedMemory[]
    recall?:{remaining:number;remaining_constraints:number;next_topics?:string[];degraded:boolean}
    applies_at?:string
  } {
    if (this.closed) throw new Error('memory service closed')
    const target=focus?.scheduledAt && Date.parse(focus.scheduledAt)>Date.now() ? focus.scheduledAt : undefined
    const windowProof=focus?.taskId && target ? {taskId:focus.taskId,scheduledAt:target} : undefined
    const verified=windowProof && taskWindowTime(this.store,scope,windowProof)!==undefined ? windowProof : undefined
    const view=this.store.memory.recallView(scope.userId,scope.goalId,target?Date.parse(target):Date.now())
    const terms=focus ? memoryTerms(focus.query) : undefined
    const hint=focus?.hints
    const usable=hint && hint.userId===scope.userId && hint.goalId===scope.goalId && hint.query===focus.query
      && hint.workspace===this.store.workspace(scope.userId).version && !this.store.memory.projectionPending(scope.userId)
    const historical=this.store.memory.history(scope.userId,scope.goalId,Date.now())
    const ranked=focus && terms ? this.current(view,[...this.semantic(view,terms,usable?hint.ids:[]),...relevantStatements(view.eligible,terms),
      ...currentAvailability(view.active,focus.query,focus.scheduledAt)]) : undefined
    const unindexed=!scope.historyRequest && !!terms?.length && ranked?.length===0 && view.eligible.length>0 && !view.eligible.some(row=>row.backendIds.length)
    const degraded=!!hint && (!usable || hint.degraded) || unindexed
    if (degraded && ranked?.length===0 && scope.goalId) ranked.push(...view.active.filter(row=>row.goalId===scope.goalId)
      .sort((a,b)=>b.sourceSeq-a.sourceSeq))
    const window=ranked ? decisionWindow(ranked,view.active,historical,scope.goalId,8) : undefined
    const selected=window?.items??view.active
    const derived=this.derived(scope)
    return { messages:messages.filter(message=>message.userId===scope.userId && this.store.memory.contextAllowed(scope.userId,message.id,message.text,scope.goalId)),
      ...(target?{applies_at:target}:{}),
      memories:this.recalled(scope,selected,target&&!verified?undefined:scope.ticketId,'context',verified), history:this.history(scope,terms,selected,historical).slice(0,20),
      ...(window&&(window.remaining||degraded)?{recall:{remaining:window.remaining,remaining_constraints:window.remainingConstraints,
        ...(window.nextTopics.length?{next_topics:window.nextTopics}:{}),degraded}}:{}),
      derived:(terms ? relevantObservations(derived,terms,focus?.taskId) : derived).slice(0,8) }
  }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.reads.clear()
    await this.backend.close()
    await this.busy?.catch(() => {})
  }
}
