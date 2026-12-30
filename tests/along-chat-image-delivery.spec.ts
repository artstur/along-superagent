/**
 * The chat image gate must read the same model selection the next step will infer with (ATS-216 follow-up).
 *
 * Production failure this pins: a brand-new Worker has no request header yet, so a gate that read the header
 * first and then `agent.options` resolved DSH's global default (`MiniMax-M4`, text-only) and refused an image
 * the Worker's own role model (`MiniMax-M3.1-Flash`, `["text","image"]`) would have accepted — before inference
 * ever ran. The fix reads `agent.model.current()`, whose precedence (recorded choice → last request header →
 * live options) is DSH's own, so these cases build a real `AgentModel` over a real Session log rather than
 * stubbing the answer.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentModel, modelSelectionProjectionDefinition,
  type Agent, type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { AlongStore } from '../src/along/store.ts'
import { createInbox } from '../src/along/inbox.ts'
import { resolveChatImage, ChatImageDeliveryError, markChatImageDelivered } from '../src/along/chat-image-delivery.ts'
import type { Trigger } from '../src/core/index.ts'

const USER = 'u_aaaa1111'
const DEVICE = 'd_aaaa1111'
const EVENT = 'evt-image'
/** DSH's global default: text-only, and what the old gate wrongly resolved for a Worker with no header yet. */
const GLOBAL_DEFAULT = { provider: 'minimax', model: 'MiniMax-M4' }
/** The Worker's role model: accepts images. */
const ROLE_MODEL = { provider: 'minimax', model: 'MiniMax-M3.1-Flash' }
const MODALITIES: Record<string, string[]> = {
  'minimax/MiniMax-M4': ['text'],
  'minimax/MiniMax-M3.1-Flash': ['text', 'image'],
}

const png = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x06, 0x08, 0x06, 0x00, 0x00, 0x00,
])

let directory: string
let store: AlongStore
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'along-chat-image-delivery-'))
  store = new AlongStore(join(directory, 'along.sqlite'))
  store.assertUser(USER, DEVICE)
  const staged = store.stageChatImage({ userId: USER, deviceId: DEVICE, eventId: EVENT, workspaceVersion: 0,
    mediaType: 'image/png', data: png })
  expect(staged.conflict).toBe(false)
  const receipt = createInbox(store).acceptEvent({
    event_id: EVENT, schema_version: '1', event_type: 'along.user_message',
    occurred_at: '2026-12-05T08:00:00Z', timezone: 'Asia/Shanghai', workspace_version: 0,
    payload: { event_type: 'along.user_message', text: '看看这张图', attachment_id: staged.attachment_id },
  } as never, { userId: USER, deviceId: DEVICE })
  expect(receipt.status).toBe('accepted')
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const trigger: Trigger = {
  id: `along:${USER}:${EVENT}`, source: 'along', threads: [{ source: 'along', id: 'thread-1' }],
  actor: { source: 'along', id: USER }, human: true, addressed: 'direct',
  at: '2026-12-05T08:00:01Z', text: '看看这张图', meta: { event_type: 'along.user_message', has_image: true },
}

/** A Worker whose Agent-owned selection is folded from its real Session log, as the driver folds it. */
function worker(options: { header?: { provider: string; model: string }; pending?: { provider: string; model: string } }) {
  const session = Session.create(SessionId('worker-image'))
  if (options.header) session.append('request/header', { header: { config: options.header }, reason: 'initial' })
  if (options.pending) session.append('model/selection', options.pending)
  const readState = (): ModelSelectionProjectionState => session.snapshotEvents().reduce<ModelSelectionProjectionState>(
    (state, event) => modelSelectionProjectionDefinition.apply(state, event), { lastUsed: null, pending: null })
  const saved: unknown[] = []
  const agent = {
    ctx: { get: (name: string) => name === 'attachments'
      ? { saveImage: async (input: { mediaType: string }) => { saved.push(input); return { attachmentId: 'att-1', mediaType: input.mediaType, bytes: png.length, width: 8, height: 6 } } }
      : name === 'llm'
        ? { resolveModelInfo: async (provider: string, model: string) => ({ inputModalities: MODALITIES[`${provider}/${model}`] ?? ['text'] }) }
        : undefined },
    session, options: GLOBAL_DEFAULT, model: new AgentModel(readState, session, GLOBAL_DEFAULT),
  } as unknown as Agent
  return { agent, saved }
}

const deliveryFailed = () => store.workspaceSync(USER, 0, 200, 1).items.filter(item => item.kind === 'delivery_failed')

describe('chat image gate route source', () => {
  it('uses the role selection when the Worker has no request header yet', async () => {
    // The regression: no header, so the old gate fell through to `agent.options` and resolved the text-only
    // global default. `agent.model.current()` already names the role model the step will infer with.
    const { agent, saved } = worker({ pending: ROLE_MODEL })
    expect(agent.model.current()).toEqual(ROLE_MODEL)
    const images = await resolveChatImage(store, agent, trigger, new AbortController().signal)
    expect(images).toHaveLength(1)
    expect(saved).toHaveLength(1)
    expect(deliveryFailed()).toEqual([])
    // Resolving only prepares the attachment; the row stays readable until the Worker prompt actually succeeds.
    expect(store.findStagedChatImage(USER, EVENT)?.status).toBe('bound')
  })

  it('keeps a resolved image readable across retries and a newer upload until the prompt is persisted', async () => {
    const { agent } = worker({ pending: ROLE_MODEL })
    expect(await resolveChatImage(store, agent, trigger, new AbortController().signal)).toHaveLength(1)
    expect(store.findStagedChatImage(USER, EVENT)?.status).toBe('bound')
    // Another upload sweeps released rows; a resolved-but-not-yet-persisted image must survive a launch retry.
    expect(store.stageChatImage({ userId: USER, deviceId: DEVICE, eventId: 'evt-next', workspaceVersion: 0,
      mediaType: 'image/png', data: png }).conflict).toBe(false)
    expect(store.chatImageBytes(USER, EVENT)).toBeDefined()
    expect(await resolveChatImage(store, agent, trigger, new AbortController().signal)).toHaveLength(1)
    markChatImageDelivered(store, trigger)
    expect(store.findStagedChatImage(USER, EVENT)?.status).toBe('delivered')
    expect(store.stageChatImage({ userId: USER, deviceId: DEVICE, eventId: 'evt-next-2', workspaceVersion: 0,
      mediaType: 'image/png', data: png }).conflict).toBe(false)
    expect(store.findStagedChatImage(USER, EVENT)).toBeUndefined()
  })

  it('prefers a pending selection over a stale request header', async () => {
    const { agent, saved } = worker({ header: GLOBAL_DEFAULT, pending: ROLE_MODEL })
    // The header still names the text-only default; the recorded choice that has not run yet wins.
    expect(agent.model.current()).toEqual(ROLE_MODEL)
    const images = await resolveChatImage(store, agent, trigger, new AbortController().signal)
    expect(images).toHaveLength(1)
    expect(saved).toHaveLength(1)
    expect(deliveryFailed()).toEqual([])
  })

  it('records delivery_failed when the model actually selected cannot take an image', async () => {
    // No recorded choice and no header: the step itself would infer with the text-only global default, so the
    // image must be refused terminally rather than silently dropped from a plain-text reply.
    const { agent, saved } = worker({})
    expect(agent.model.current()).toEqual(GLOBAL_DEFAULT)
    await expect(resolveChatImage(store, agent, trigger, new AbortController().signal))
      .rejects.toThrow(ChatImageDeliveryError)
    expect(saved).toEqual([])
    const failures = deliveryFailed()
    expect(failures).toHaveLength(1)
    expect(failures[0]!.payload).toMatchObject({ event_id: EVENT, error: 'model_image_unsupported' })
    expect(store.findStagedChatImage(USER, EVENT)?.status).toBe('failed')
  })

  it('leaves a trigger without an image alone', async () => {
    const { agent, saved } = worker({ pending: ROLE_MODEL })
    const plain = { ...trigger, meta: { event_type: 'along.user_message' } } as Trigger
    expect(await resolveChatImage(store, agent, plain, new AbortController().signal)).toEqual([])
    expect(saved).toEqual([])
  })
})
