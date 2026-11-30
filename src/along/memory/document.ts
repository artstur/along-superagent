import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { AlongStore } from '../store.ts'

const FORMAT = 1
const STRATEGY = 1
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const normalize = (text: string) => text.normalize('NFKC').replace(/[\s\p{P}]/gu, '').toLowerCase()
const themes = { background: '个人背景', preferences: '日常偏好', activities: '活动偏好', constraints: '长期约束', other: '其他记忆' } as const
const Theme = z.enum(['background', 'preferences', 'activities', 'constraints', 'other'])
const Ref = z.strictObject({ memory_id: z.string().min(1).max(128), revision: z.number().int().positive() })
const Sentence = z.strictObject({
  text: z.string().trim().min(1).max(2000).refine(text => !/[\r\n]/.test(text)),
  evidence: z.array(Ref).min(1).max(20),
})
const Section = z.strictObject({
  goal_id: z.string().max(128).optional(), theme: Theme,
  paragraphs: z.array(z.array(Sentence).min(1).max(30)).min(1).max(200),
})
const Summary = z.array(Section).max(400)
type Summary = z.infer<typeof Summary>
type Sentence = z.infer<typeof Sentence>
type Ref = z.infer<typeof Ref>
type Theme = z.infer<typeof Theme>
type Correction = { event_id: string; text: string; evidence: Ref[] }
type Fact = Ref & { goal_id?: string; quote: string; topic: string; category: 'fact' | 'preference' }
type Snapshot = { workspace: number; hash: string; facts: Fact[]; goals: { id: string; title: string }[]; corrections: Correction[] }
type State = {
  workspace_version: number; format_version: number; input_hash: string | null; body: string;
  content_hash: string | null; updated_at: string | null; pending_hash: string | null; retry_at: string | null; failures: number; corrections: string
}
export interface MemoryDocumentModel {
  summarize(input: { facts: Fact[]; goals: Snapshot['goals']; corrections: Pick<Correction, 'text' | 'evidence'>[] }): Promise<unknown>
  verify(input: { sentences: { text: string; sources: string[] }[] }): Promise<unknown>
}
const numbers = (text: string) => text.normalize('NFKC').match(/\d+(?:[.,]\d+)*/g) ?? []
const refKey = (ref: Ref) => JSON.stringify([ref.memory_id, ref.revision])
const rejected = (sentence: Sentence, corrections: Correction[]) => corrections.some(item =>
  normalize(item.text) === normalize(sentence.text) && sentence.evidence.some(ref => item.evidence.some(prior => refKey(prior) === refKey(ref))))
const fallbackTheme = (fact: Fact): Theme => /限制|约束|工作日|时间偏好/.test(fact.topic) ? 'constraints'
  : /活动|徒步|运动|健身|球|跑步/.test(fact.topic) ? 'activities' : fact.category === 'fact' ? 'background' : 'preferences'

/** Persists account summaries and exposes only currently supported sentences and original evidence. */
export class MemoryDocument {
  constructor(private readonly store: AlongStore, private readonly db: DatabaseSync) {}

  private state(userId: string): State | undefined {
    return this.db.prepare('SELECT * FROM memory_document WHERE user_id=?').get(userId) as State | undefined
  }
  private snapshot(userId: string, state: State | undefined, now: Date): Snapshot {
    const workspace = this.store.workspace(userId).version
    const goals: Snapshot['goals'] = []
    const facts = this.store.memory.documentFacts(userId, now.getTime()).map(item => {
      if (item.goalId && !goals.some(goal => goal.id === item.goalId))
        goals.push({ id: item.goalId, title: this.store.currentGoalRevision(item.goalId)?.title || '目标记忆' })
      return { memory_id: item.id, revision: item.revision, goal_id: item.goalId, quote: item.content, topic: item.topic, category: item.category }
    }).sort((a, b) => a.memory_id.localeCompare(b.memory_id, 'en'))
    goals.sort((a, b) => a.id.localeCompare(b.id, 'en'))
    const corrections: Correction[] = JSON.parse(state?.corrections ?? '[]')
    // Include display-relevant data as well as revisions. Administrative topic repair may preserve the same revision.
    return { workspace, facts, goals, corrections, hash: digest([userId, workspace, FORMAT, STRATEGY, facts, goals, corrections.length]) }
  }

  private visible(snapshot: Snapshot, summary: Summary) {
    const facts = new Map(snapshot.facts.map(fact => [refKey(fact), fact]))
    const covered = new Set<string>()
    const sections = new Map<string, { title: string; paragraphs: string[] }>()
    const append = (goal: string | undefined, theme: Theme, text: string) => {
      const key = goal ?? theme
      const title = goal ? snapshot.goals.find(item => item.id === goal)?.title : themes[theme]
      if (!title) return
      if (!sections.has(key)) sections.set(key, { title, paragraphs: [] })
      const section = sections.get(key)!
      if (!section.paragraphs.includes(text)) section.paragraphs.push(text)
    }
    for (const section of summary) for (const paragraph of section.paragraphs) {
      const sentences = paragraph.filter(sentence =>
        sentence.evidence.every(ref => facts.get(refKey(ref))?.memory_id === ref.memory_id && facts.get(refKey(ref))?.goal_id === section.goal_id)
        && !rejected(sentence, snapshot.corrections))
      for (const sentence of sentences) for (const ref of sentence.evidence) covered.add(refKey(ref))
      if (sentences.length) append(section.goal_id, section.theme, sentences.map(sentence => sentence.text).join(''))
    }
    for (const fact of snapshot.facts) if (!covered.has(refKey(fact))) append(fact.goal_id, fallbackTheme(fact), fact.quote)
    return [...sections.values()]
  }

  private published(state: State | undefined, snapshot: Snapshot): Summary {
    return state?.workspace_version === snapshot.workspace && state.format_version === FORMAT
      ? Summary.parse(JSON.parse(state.body)) : []
  }

  read(userId: string, now = new Date()) {
    return this.store.atomic(() => {
      const state = this.state(userId), snapshot = this.snapshot(userId, state, now)
      const sections = this.visible(snapshot, this.published(state, snapshot))
      const version = digest(sections)
      return { version, workspace_version: snapshot.workspace,
        updated_at: state?.workspace_version === snapshot.workspace && state.content_hash === version ? state.updated_at : null, sections }
    })
  }

  /** Queue the snapshot inside the caller's maintenance transaction. Rechecking the same input preserves its backoff. */
  queue(userId: string, now: Date): void {
    const state = this.state(userId), snapshot = this.snapshot(userId, state, now)
    if (state?.pending_hash === snapshot.hash) return
    if (state?.input_hash === snapshot.hash) {
      this.db.prepare('UPDATE memory_document SET pending_hash=NULL,retry_at=NULL,failures=0 WHERE user_id=? AND pending_hash IS NOT NULL').run(userId)
      return
    }
    this.db.prepare(`INSERT INTO memory_document(user_id,pending_hash,retry_at) VALUES(?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET pending_hash=excluded.pending_hash,retry_at=excluded.retry_at,failures=0`)
      .run(userId, snapshot.hash, now.toISOString())
  }

  due(userId: string, at: Date): boolean {
    const state = this.state(userId)
    return !!state?.pending_hash && (!state.retry_at || state.retry_at <= at.toISOString())
  }

  async run(userId: string, now: Date, model: MemoryDocumentModel, canPublish: () => boolean, clock: () => Date) {
    const state = this.state(userId)
    if (!canPublish() || !state?.pending_hash || (state.retry_at && state.retry_at > now.toISOString())) return
    const snapshot = this.snapshot(userId, state, now)
    if (snapshot.hash !== state.pending_hash) {
      // Wait for the next maintenance checkpoint to queue the changed input.
      this.db.prepare('UPDATE memory_document SET pending_hash=NULL,retry_at=NULL,failures=0 WHERE user_id=? AND pending_hash=?')
        .run(userId, state.pending_hash)
      return
    }
    try {
      const summary = snapshot.facts.length ? await this.generate(snapshot, model, canPublish) : []
      if (!canPublish()) return
      return this.store.atomic(() => {
        const current = this.state(userId), currentTime = clock()
        if (current?.pending_hash !== snapshot.hash || this.snapshot(userId, current, currentTime).hash !== snapshot.hash) return
        const content = digest(this.visible(snapshot, summary))
        this.db.prepare(`UPDATE memory_document SET workspace_version=?,format_version=?,input_hash=?,body=?,
          content_hash=?,updated_at=?,pending_hash=NULL,retry_at=NULL,failures=0 WHERE user_id=?`)
          .run(snapshot.workspace, FORMAT, snapshot.hash, JSON.stringify(summary), content,
            current.content_hash === content ? current.updated_at : currentTime.toISOString(), userId)
        return { status: 'published', version: content, statements: snapshot.facts.length }
      })
    } catch {
      if (!canPublish()) return
      const retry = new Date(clock().getTime() + Math.min(30, 2 ** state.failures) * 60_000).toISOString()
      this.db.prepare('UPDATE memory_document SET retry_at=?,failures=failures+1 WHERE user_id=? AND pending_hash=?')
        .run(retry, userId, snapshot.hash)
      return { status: 'retry', statements: snapshot.facts.length, reason: 'memory_document_unavailable' }
    }
  }

  private async generate(snapshot: Snapshot, model: MemoryDocumentModel, canPublish: () => boolean): Promise<Summary> {
    // Each scope gets its own input. Bounded batches keep long history readable even when parts need fallback.
    const scopes = [undefined, ...snapshot.goals.map(goal => goal.id)]
    const sections: Summary = []
    for (const goal of scopes) {
      const scoped = snapshot.facts.filter(fact => fact.goal_id === goal)
      for (let offset = 0; offset < scoped.length; offset += 30) {
        if (!canPublish()) return []
        const facts = scoped.slice(offset, offset + 30), byId = new Map(facts.map(fact => [refKey(fact), fact]))
        const corrections = snapshot.corrections.filter(item => item.evidence.some(ref => byId.has(refKey(ref))))
          .map(({ text, evidence }) => ({ text, evidence }))
        const summary = Summary.parse(await model.summarize({ facts, goals: snapshot.goals.filter(item => item.id === goal), corrections }))
        if (!canPublish()) return []
        const candidates = summary.filter(section => section.goal_id === goal).flatMap(section => section.paragraphs.flat())
          .filter(sentence => {
            if (!sentence.evidence.every(ref => byId.has(refKey(ref))) || rejected(sentence, snapshot.corrections)) return false
            const supported = new Set(sentence.evidence.flatMap(ref => numbers(byId.get(refKey(ref))!.quote)))
            return numbers(sentence.text).every(number => supported.has(number))
          })
          .slice(0, 100)
        if (!candidates.length) continue
        const verified = z.array(z.boolean()).length(candidates.length).parse(await model.verify({
          sentences: candidates.map(sentence => ({ text: sentence.text, sources: sentence.evidence.map(ref => byId.get(refKey(ref))!.quote) })),
        }))
        const accepted = new Set(candidates.filter((_, index) => verified[index]))
        sections.push(...summary.filter(section => section.goal_id === goal).map(section => ({ ...section,
          paragraphs: section.paragraphs.map(paragraph => paragraph.filter(sentence => accepted.has(sentence))).filter(paragraph => paragraph.length),
        })).filter(section => section.paragraphs.length))
      }
    }
    return sections.slice(0, 400)
  }

  /** Only text identified in a trusted current chat can select a published sentence for correction. */
  correct(userId: string, eventId: string, phrase: string, now = new Date()): 'corrected' | 'needs_sentence' {
    return this.store.atomic(() => {
      const message = this.store.getMessage(userId, `msg:${userId}:${eventId}`)
      const needle = normalize(phrase)
      if (needle.length < 4 || !message || message.role !== 'user' || message.direction !== 'inbound' ||
          message.audience !== 'conversation' || !normalize(message.text).includes(needle) ||
          this.store.findInboxEvent(userId, eventId)?.status !== 'accepted' ||
          !this.store.memory.contextAllowed(userId, message.id, message.text) ||
          !this.store.isCurrentChatInput(userId, eventId, this.store.goalForEvent(userId, eventId))) return 'needs_sentence'
      const state = this.state(userId), snapshot = this.snapshot(userId, state, now)
      if (snapshot.corrections.some(item => item.event_id === eventId && normalize(item.text).includes(needle))) return 'corrected'
      const facts = new Set(snapshot.facts.map(refKey))
      const matches = this.published(state, snapshot).flatMap(section => section.paragraphs.flat())
        .filter(sentence => normalize(sentence.text).includes(needle) && sentence.evidence.every(ref => facts.has(refKey(ref))) &&
          !rejected(sentence, snapshot.corrections))
      if (matches.length !== 1) return 'needs_sentence'
      const sentence = matches[0]!
      this.db.prepare('UPDATE memory_document SET corrections=? WHERE user_id=?')
        .run(JSON.stringify([...snapshot.corrections, { event_id: eventId, text: sentence.text, evidence: sentence.evidence }]), userId)
      return 'corrected'
    })
  }
}
