/**
 * Hands a chat message's staged image to the Worker that is answering it (ATS-216).
 *
 * The Router and the business sync only ever see the `has_image` marker; the bytes stay in the Along business
 * database until a Worker that already owns this user's ticket asks for them. Resolution is server-side and
 * derived from the accepted event — never from anything the model or the trigger text says — so a Worker can
 * only obtain the image of an event its own account sent, and only while that image is still staged.
 *
 * Reuse, not reimplementation: `attachments.saveImage()` (the same call `src/sources/feishu-image.ts` uses)
 * performs the authoritative full-decode admission and normalization, and `llm.resolveModelInfo()` decides
 * whether the effective route can take an image at all. A refusal here is terminal for the image: it records the
 * stable reason on the original message through the existing one-time `delivery_failed` projection and throws,
 * so the message stops waiting instead of degrading into a plain-text reply that silently lost the picture.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { Trigger } from '../core/index.ts'
import { ALONG_SOURCE, eventIdFromTriggerId } from './worklink.ts'
import type { AlongStore } from './store.ts'

/** Terminal reasons an image never reaches a model; each is recorded on the original message. */
export type ChatImageDeliveryFailure =
  | 'attachment_unavailable' | 'attachment_service_missing' | 'model_route_unresolved'
  | 'model_image_unsupported' | 'attachment_rejected'

/** A terminal image delivery failure carrying only its stable code; the Worker must not retry it. */
export class ChatImageDeliveryError extends Error {
  constructor(readonly code: ChatImageDeliveryFailure) { super(code) }
}

/** True when `trigger` is an Along chat message that was accepted with an image. */
export function triggerHasImage(trigger: Trigger | undefined): trigger is Trigger {
  return !!trigger && trigger.source === ALONG_SOURCE && trigger.meta?.has_image === true
}

/**
 * Resolves the durable DSH attachment reference of `trigger`'s image for `agent`'s effective route.
 *
 * @returns the reference to attach to the same user message, or `[]` when the trigger carries no image.
 * @throws ChatImageDeliveryError after recording the terminal reason on the original message.
 */
export async function resolveChatImage(store: AlongStore, agent: Agent, trigger: Trigger, signal: AbortSignal): Promise<readonly ImageAttachmentRef[]> {
  if (!triggerHasImage(trigger)) return []
  const eventId = eventIdFromTriggerId(trigger.id)
  const userId = trigger.actor.id
  if (eventId === undefined || trigger.id !== `along:${userId}:${eventId}`) throw new ChatImageDeliveryError('attachment_unavailable')
  const fail = (code: ChatImageDeliveryFailure): never => {
    try { store.failChatImage(userId, eventId, code) } catch { /* the original message must still stop waiting. */ }
    throw new ChatImageDeliveryError(code)
  }
  // Ownership and acceptance are read back from the durable rows, not from the trigger: a foreign, rejected or
  // never-received event resolves to nothing.
  const event = store.findInboxEvent(userId, eventId)
  if (event === undefined || event.status !== 'accepted' || event.eventType !== 'along.user_message') return fail('attachment_unavailable')
  const staged = store.chatImageBytes(userId, eventId)
  if (staged === undefined) return fail('attachment_unavailable')
  const attachments = agent.ctx.get('attachments')
  if (!attachments) return fail('attachment_service_missing')
  // The gate must read the very selection the next step will infer with, not an earlier approximation of it.
  // `agent.model.current()` is that source: a recorded choice wins over the last request header, which in turn
  // wins over the Agent's live options. Reading the header first made a brand-new Worker — no header yet — fall
  // back to the global default and refuse an image its own role model accepts, before inference ever ran.
  const selection = agent.model.current()
  const llm = agent.ctx.get('llm')
  if (!llm) return fail('attachment_service_missing')
  if (!selection) return fail('model_route_unresolved')
  signal.throwIfAborted()
  let info
  try { info = await llm.resolveModelInfo(selection.provider, selection.model, signal) }
  catch (error) {
    // 中止不是「模型不支持图片」：写成终态会让这条消息永久停在 delivery_failed，
    // 而重试仍会把同一张图再投一次，用户同时看到失败与带图回复。上面两处 throwIfAborted
    // 说明这条路径本来就会中止。
    if (signal.aborted) throw error
    return fail('model_image_unsupported')
  }
  if (!info.inputModalities?.includes('image')) return fail('model_image_unsupported')
  signal.throwIfAborted()
  try {
    return [await attachments.saveImage({ data: staged.data, mediaType: staged.mediaType, name: `${staged.attachmentId}` })]
  } catch { return fail('attachment_rejected') }
}

/** Records delivery only after the Worker persisted the image into a DSH message. */
export function markChatImageDelivered(store: AlongStore, trigger: Trigger): void {
  if (!triggerHasImage(trigger)) return
  const eventId = eventIdFromTriggerId(trigger.id), userId = trigger.actor.id
  if (eventId === undefined || trigger.id !== `along:${userId}:${eventId}`) return
  store.markChatImageDelivered(userId, eventId)
}
