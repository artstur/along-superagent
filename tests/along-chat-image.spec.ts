/**
 * Chat image staging, binding and projection (ATS-216).
 *
 * The phone uploads the encoded bytes to `chat/images/stage` and queues an `along.user_message` that carries only
 * `payload.attachment_id`. These tests pin the admission boundary (canonical base64, decoded size, declared versus
 * actual format, intrinsic dimensions), the same-id idempotency a lost staging response relies on, the receive
 * machine's binding check (own account, own event, own workspace, still inside the window), and the rule that
 * business sync carries a marker while the bytes stay in the staging table.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { alongSourceRequest, type AlongApiHost } from '../src/along/api.ts'
import { AlongService } from '../src/along/service.ts'
import { AlongStore } from '../src/along/store.ts'
import { createInbox } from '../src/along/inbox.ts'
import { createChangeSetModule } from '../src/along/changeset.ts'
import { envelopeForTrigger } from '../src/along/envelope.ts'
import { decodeCanonicalBase64, inspectStagedImage, ChatImageError } from '../src/along/chat-image.ts'

const BRIDGE_TOKEN = 'a'.repeat(64)
const USER_A = 'u_aaaa1111'
const DEVICE_A = 'd_aaaa1111'
const USER_B = 'u_bbbb2222'
const DEVICE_B = 'd_bbbb2222'

/** A minimal PNG header: signature plus an `IHDR` chunk declaring `width` x `height`. */
const png = (width: number, height: number): Uint8Array => new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  (width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff,
  (height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff,
  0x08, 0x06, 0x00, 0x00, 0x00,
])
/** A minimal JPEG: SOI, then a baseline start-of-frame declaring `width` x `height`. */
const jpeg = (width: number, height: number): Uint8Array => new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
  0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
])
const gif = (width: number, height: number): Uint8Array => new Uint8Array([
  ...[0x47, 0x49, 0x46, 0x38, 0x39, 0x61], width & 0xff, (width >> 8) & 0xff, height & 0xff, (height >> 8) & 0xff, 0x00, 0x00,
])
const webpLossless = (width: number, height: number): Uint8Array => {
  const bits = (width - 1) | ((height - 1) << 14)
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x4c, 0x0d, 0x00, 0x00, 0x00, 0x2f,
    bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff, 0x00, 0x00, 0x00, 0x00, 0x00,
  ])
}
const base64 = (data: Uint8Array): string => Buffer.from(data).toString('base64')

let directory: string
let store: AlongStore
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'along-chat-image-'))
  store = new AlongStore(join(directory, 'along.sqlite'))
  store.assertUser(USER_A, DEVICE_A)
  store.assertUser(USER_B, DEVICE_B)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const service = () => new AlongService(store, { inbox: createInbox(store), changeset: createChangeSetModule(store) })
const host = (): AlongApiHost => ({ along: service(), ready: () => true, bridgeToken: BRIDGE_TOKEN,
  settings: { block: () => ({ block: 'policy', revision: 1, value: {} }), save: async () => ({ saved: true, revision: 2, policy_changed: false, restarting: false, context_delivery: 'injected' as const }) } })

function call(h: AlongApiHost, path: string, body: unknown, user = USER_A, device = DEVICE_A) {
  return alongSourceRequest(h, { method: 'POST', path, query: new URLSearchParams(), headers: {
    'x-along-bridge': '1', 'x-along-bridge-token': BRIDGE_TOKEN, 'x-along-user': user, 'x-along-device': device,
  }, body: async () => body })
}

const stage = (eventId: string, data: Uint8Array, mediaType = 'image/png', user = USER_A, device = DEVICE_A, workspaceVersion = 0) =>
  call(host(), 'chat/images/stage', { event_id: eventId, workspace_version: workspaceVersion, media_type: mediaType, data_base64: base64(data) }, user, device)

const message = (eventId: string, extra: Record<string, unknown> = {}, text = '看看这张图') => ({
  event_id: eventId, schema_version: '1', event_type: 'along.user_message',
  occurred_at: '2026-12-05T08:00:00Z', timezone: 'Asia/Shanghai', workspace_version: 0,
  payload: { event_type: 'along.user_message', text, ...extra },
})

describe('staging admission', () => {
  it('reads the intrinsic dimensions of every accepted raster format', () => {
    expect(inspectStagedImage(png(12, 7), 'image/png')).toEqual({ width: 12, height: 7 })
    expect(inspectStagedImage(jpeg(640, 480), 'image/jpeg')).toEqual({ width: 640, height: 480 })
    // JPEG permits any number of 0xFF fill bytes before a marker; decoders treat them as padding.
    const padded = new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, ...jpeg(640, 480).subarray(2)])
    expect(inspectStagedImage(padded, 'image/jpeg')).toEqual({ width: 640, height: 480 })
    expect(inspectStagedImage(gif(3, 5), 'image/gif')).toEqual({ width: 3, height: 5 })
    expect(inspectStagedImage(webpLossless(20, 10), 'image/webp')).toEqual({ width: 20, height: 10 })
  })

  it('refuses bytes that are not the declared format, so a disguised upload never reaches a row', () => {
    expect(() => inspectStagedImage(jpeg(4, 4), 'image/png')).toThrow(ChatImageError)
    expect(() => inspectStagedImage(png(4, 4), 'image/jpeg')).toThrow(ChatImageError)
    expect(() => inspectStagedImage(new Uint8Array([1, 2, 3, 4]), 'image/png')).toThrow(ChatImageError)
  })

  it('refuses an image beyond the long-edge ceiling and non-canonical base64', () => {
    expect(() => inspectStagedImage(png(2049, 10), 'image/png')).toThrow(ChatImageError)
    expect(() => decodeCanonicalBase64('AAA')).toThrow(ChatImageError)
    expect(() => decodeCanonicalBase64('AB==')).toThrow(ChatImageError)
    expect(() => decodeCanonicalBase64('A A=')).toThrow(ChatImageError)
    expect(Array.from(decodeCanonicalBase64('AQID'))).toEqual([1, 2, 3])
  })

  it('answers a reference and an expiry for a valid upload', async () => {
    const result = await stage('evt-1', png(8, 8))
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ attachment_id: expect.stringMatching(/^img_[0-9a-f]{32}$/), expires_at: expect.any(String) })
  })

  it('refuses an oversized upload, an unsupported media type and a mismatched format', async () => {
    const big = png(8, 8)
    const padded = new Uint8Array(1024 * 1024 + 1)
    padded.set(big)
    expect(await stage('evt-big', padded)).toEqual({ status: 400, body: { error: 'image_too_large' } })
    expect(await stage('evt-type', png(8, 8), 'image/tiff')).toEqual({ status: 400, body: { error: 'unsupported_media_type' } })
    expect(await stage('evt-fake', jpeg(8, 8), 'image/png')).toEqual({ status: 400, body: { error: 'image_format_mismatch' } })
  })

  it('does not stage new bytes for a device after replacement', async () => {
    store.assertUser(USER_A, 'd_12345678')
    expect((await stage('evt-late', png(8, 8))).status).toBe(404)
    expect(store.findStagedChatImage(USER_A, 'evt-late')).toBeUndefined()
  })

  it('does not reuse or bind an unbound reference across devices of the same account', async () => {
    const first = await stage('evt-repair', png(8, 8))
    const device = 'd_12345678'
    store.assertUser(USER_A, device)
    expect(await stage('evt-repair', png(8, 8), 'image/png', USER_A, device))
      .toEqual({ status: 409, body: { error: 'conflict' } })
    const { attachment_id } = first.body as { attachment_id: string }
    expect(await call(host(), 'events', message('evt-repair', { attachment_id }), USER_A, device))
      .toMatchObject({ status: 400, body: { reason: 'attachment_unavailable' } })
    expect(store.findStagedChatImage(USER_A, 'evt-repair')?.status).toBe('staged')
  })

  it('replays a lost response under the same event id and refuses a different image for it', async () => {
    const first = await stage('evt-retry', png(8, 8))
    expect(await stage('evt-retry', png(8, 8))).toEqual(first)
    expect(await stage('evt-retry', png(9, 9))).toEqual({ status: 409, body: { error: 'conflict' } })
  })

  it('refuses a staging call against a stale workspace version', async () => {
    expect(await stage('evt-stale', png(8, 8), 'image/png', USER_A, DEVICE_A, 3)).toEqual({ status: 409, body: { error: 'workspace_version_changed' } })
  })

  it('keeps one account out of another account\'s staging rows', async () => {
    const mine = await stage('evt-shared', png(8, 8))
    expect(mine.status).toBe(200)
    // A different account reusing the same event id stages its own image; neither can read the other's row.
    const theirs = await stage('evt-shared', png(6, 6), 'image/png', USER_B, DEVICE_B)
    expect(theirs.status).toBe(200)
    expect(store.findStagedChatImage(USER_A, 'evt-shared')?.attachmentId).not.toBe((theirs.body as { attachment_id: string }).attachment_id)
  })
})

describe('receive binding', () => {
  it('binds the staged image to the accepted event and projects only a marker into sync', async () => {
    const staged = await stage('evt-bind', png(8, 8))
    const attachmentId = (staged.body as { attachment_id: string }).attachment_id
    const receipt = service().acceptEvent(message('evt-bind', { attachment_id: attachmentId }) as never, { userId: USER_A, deviceId: DEVICE_A })
    expect(receipt).toMatchObject({ status: 'accepted', event_id: 'evt-bind' })
    expect(store.findStagedChatImage(USER_A, 'evt-bind')?.status).toBe('bound')
    const page = store.workspaceSync(USER_A, 0, 50, 1)
    const item = page.items.find(row => row.kind === 'message')
    expect(item?.payload).toMatchObject({ has_image: true })
    // The reference and the bytes stay server-side: neither is part of the projected payload.
    expect(JSON.stringify(item?.payload)).not.toContain(attachmentId)
    expect(JSON.stringify(item?.payload)).not.toContain('data_base64')
  })

  it('replays an accepted image event as a duplicate without needing the staged row again', async () => {
    const staged = await stage('evt-dup', png(8, 8))
    const attachmentId = (staged.body as { attachment_id: string }).attachment_id
    const envelope = message('evt-dup', { attachment_id: attachmentId })
    const inbox = service()
    expect(inbox.acceptEvent(envelope as never, { userId: USER_A, deviceId: DEVICE_A }).status).toBe('accepted')
    store.purgeExpiredChatImages(Date.now() + 3600_000)
    expect(inbox.acceptEvent(envelope as never, { userId: USER_A, deviceId: DEVICE_A })).toMatchObject({ status: 'duplicate' })
  })

  it('refuses an event whose reference resolves to nothing, to another account, or to a different event', async () => {
    const staged = await stage('evt-real', png(8, 8))
    const attachmentId = (staged.body as { attachment_id: string }).attachment_id
    const inbox = service()
    expect(inbox.acceptEvent(message('evt-missing', { attachment_id: 'img_00000000000000000000000000000000' }) as never,
      { userId: USER_A, deviceId: DEVICE_A })).toMatchObject({ status: 'rejected', reason: 'attachment_unavailable' })
    expect(inbox.acceptEvent(message('evt-real', { attachment_id: attachmentId }) as never,
      { userId: USER_B, deviceId: DEVICE_B })).toMatchObject({ status: 'rejected' })
    expect(inbox.acceptEvent(message('evt-other', { attachment_id: attachmentId }) as never,
      { userId: USER_A, deviceId: DEVICE_A })).toMatchObject({ status: 'rejected', reason: 'attachment_unavailable' })
  })

  it('refuses an expired unbound staging row', async () => {
    const staged = await stage('evt-expiring', png(8, 8))
    const attachmentId = (staged.body as { attachment_id: string }).attachment_id
    store.purgeExpiredChatImages(Date.now() + 3600_000)
    expect(service().acceptEvent(message('evt-expiring', { attachment_id: attachmentId }) as never,
      { userId: USER_A, deviceId: DEVICE_A })).toMatchObject({ status: 'rejected', reason: 'attachment_unavailable' })
  })

  it('drops the account\'s staged images on a workspace reset', async () => {
    await stage('evt-reset', png(8, 8))
    expect(store.findStagedChatImage(USER_A, 'evt-reset')).toBeDefined()
    expect(store.resetWorkspace(USER_A, 'reset-1', 0, () => [])).toMatchObject({ version: 1 })
    expect(store.findStagedChatImage(USER_A, 'evt-reset')).toBeUndefined()
  })

  it('keeps a plain text message unchanged when it carries no image', async () => {
    expect(service().acceptEvent(message('evt-text') as never, { userId: USER_A, deviceId: DEVICE_A })).toMatchObject({ status: 'accepted' })
    const item = store.workspaceSync(USER_A, 0, 50, 1).items.find(row => row.kind === 'message')
    expect(item?.payload).not.toHaveProperty('has_image')
  })
})

describe('trigger projection', () => {
  it('marks a chat trigger that carries an image and leaves a plain one unmarked', () => {
    const withImage = envelopeForTrigger({ ...message('evt-trigger', { attachment_id: 'img_1' }),
      received_at: '2026-12-05T08:00:01Z' } as never, { userId: USER_A, deviceId: DEVICE_A }, 'thread-1')
    expect(withImage.meta.has_image).toBe(true)
    // The reference itself never reaches a model context.
    expect(JSON.stringify(withImage)).not.toContain('img_1')
    const plain = envelopeForTrigger({ ...message('evt-plain'), received_at: '2026-12-05T08:00:01Z' } as never,
      { userId: USER_A, deviceId: DEVICE_A }, 'thread-1')
    expect(plain.meta.has_image).toBeUndefined()
  })
})
