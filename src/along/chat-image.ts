/**
 * Bounded staging of the one image a paired phone may attach to a chat message (ATS-216).
 *
 * The phone uploads the encoded bytes to `POST /along-source/api/chat/images/stage` **before** it queues the
 * `along.user_message` envelope, and the envelope only carries the small `payload.attachment_id` reference.
 * That keeps the ordinary 128 KiB loopback JSON entry, the Host's 32,000-character event entry and the phone's
 * localStorage event queue unchanged, and it keeps image bytes out of the durable event queue and of sync.
 *
 * Admission here is deliberately independent of the DSH attachment service: this module owns the *staging*
 * contract (canonical base64, decoded size, declared-vs-actual format, intrinsic dimensions), while
 * `attachments.saveImage()` remains the authoritative full-decode admission at the moment the bytes reach a
 * Worker. Staging checks the declared format and dimensions only. A valid header can still precede incomplete image data.
 */
import { createHash, randomBytes } from 'node:crypto'

/** Raster formats accepted for a staged chat image; the same vocabulary `dsh-attachment` normalizes. */
export const CHAT_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export type ChatImageMediaType = typeof CHAT_IMAGE_MEDIA_TYPES[number]

/** Encoded-byte ceiling of one staged image (the client encodes to at most this before uploading). */
export const CHAT_IMAGE_MAX_BYTES = 1024 * 1024
/** Long-edge ceiling of one staged image, matching what the client encodes. */
export const CHAT_IMAGE_MAX_DIMENSION = 2048
/** Loopback JSON body ceiling of the staging route: base64 of the byte ceiling plus the small JSON envelope. */
export const CHAT_IMAGE_STAGE_BODY_BYTES = Math.ceil(1.5 * 1024 * 1024)
/** How long an unbound staged image stays usable before the sweeper drops it. */
export const CHAT_IMAGE_STAGE_TTL_MS = 30 * 60_000
/** Unbound staged images retained per user; the oldest is dropped beyond this. */
export const CHAT_IMAGE_STAGE_CAP = 20

/** Stable refusal codes; the loopback API answers them verbatim and never leaks internal detail. */
export type ChatImageRefusal =
  | 'invalid_request' | 'invalid_base64' | 'image_too_large' | 'unsupported_media_type'
  | 'image_format_mismatch' | 'image_dimensions_invalid' | 'stage_capacity_reached'

/** A staging refusal carrying only its stable code. */
export class ChatImageError extends Error {
  constructor(readonly code: ChatImageRefusal) { super(code) }
}

/** Decodes canonical base64 only: a re-encode of the decoded bytes must reproduce the submitted text exactly. */
export function decodeCanonicalBase64(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new ChatImageError('invalid_base64')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length === 0 || bytes.toString('base64') !== value) throw new ChatImageError('invalid_base64')
  return new Uint8Array(bytes)
}

const be32 = (data: Uint8Array, at: number): number =>
  ((data[at]! << 24) >>> 0) + (data[at + 1]! << 16) + (data[at + 2]! << 8) + data[at + 3]!
const be16 = (data: Uint8Array, at: number): number => (data[at]! << 8) + data[at + 1]!
const le16 = (data: Uint8Array, at: number): number => data[at]! + (data[at + 1]! << 8)
const startsWith = (data: Uint8Array, at: number, signature: readonly number[]): boolean =>
  signature.every((byte, offset) => data[at + offset] === byte)

/** PNG: 8-byte signature, then an `IHDR` chunk whose first two big-endian words are width and height. */
function pngSize(data: Uint8Array): { width: number; height: number } | undefined {
  if (!startsWith(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return undefined
  if (data.length < 24 || !startsWith(data, 12, [0x49, 0x48, 0x44, 0x52])) return undefined
  return { width: be32(data, 16), height: be32(data, 20) }
}

/** JPEG: walk the marker segments to the first start-of-frame, whose payload starts with height then width. */
function jpegSize(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined
  for (let at = 2; at + 3 < data.length;) {
    if (data[at] !== 0xff) return undefined
    // 0xFF fill bytes may pad a marker without changing it (ISO/IEC 10918-1 B.1.1.2).
    while (data[at + 1] === 0xff && at + 3 < data.length) at += 1
    if (at + 3 >= data.length) return undefined
    const marker = data[at + 1]!
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue }
    const length = be16(data, at + 2)
    if (length < 2 || at + 2 + length > data.length) return undefined
    // SOF0..SOF15 except the DHT/JPG/DAC markers (0xc4, 0xc8, 0xcc) carry the frame dimensions.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return undefined
      return { height: be16(data, at + 5), width: be16(data, at + 7) }
    }
    if (marker === 0xda) return undefined // start of scan: no frame header before the entropy-coded data
    at += 2 + length
  }
  return undefined
}

/** GIF: 6-byte signature, then little-endian logical-screen width and height. */
function gifSize(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.length < 10) return undefined
  const signature = String.fromCharCode(...data.subarray(0, 6))
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return undefined
  return { width: le16(data, 6), height: le16(data, 8) }
}

/** WebP: `RIFF` size `WEBP`, then one of the three chunk layouts that carry the canvas dimensions. */
function webpSize(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.length < 30 || !startsWith(data, 0, [0x52, 0x49, 0x46, 0x46]) || !startsWith(data, 8, [0x57, 0x45, 0x42, 0x50])) return undefined
  const chunk = String.fromCharCode(...data.subarray(12, 16))
  if (chunk === 'VP8 ') {
    if (!startsWith(data, 23, [0x9d, 0x01, 0x2a])) return undefined
    return { width: le16(data, 26) & 0x3fff, height: le16(data, 28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    if (data[20] !== 0x2f) return undefined
    const bits = data[21]! | (data[22]! << 8) | (data[23]! << 16) | (data[24]! << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    const width = data[24]! | (data[25]! << 8) | (data[26]! << 16)
    const height = data[27]! | (data[28]! << 8) | (data[29]! << 16)
    return { width: width + 1, height: height + 1 }
  }
  return undefined
}

const SNIFFERS: Record<ChatImageMediaType, (data: Uint8Array) => { width: number; height: number } | undefined> = {
  'image/png': pngSize, 'image/jpeg': jpegSize, 'image/gif': gifSize, 'image/webp': webpSize,
}

export function isChatImageMediaType(value: unknown): value is ChatImageMediaType {
  return typeof value === 'string' && (CHAT_IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
}

/**
 * Verifies that `data` really is an image of the declared `mediaType` and reads its intrinsic dimensions.
 * A declared format that disagrees with the bytes is refused (`image_format_mismatch`) so a disguised upload
 * never reaches a row; a format this build cannot read is refused the same way rather than guessed at.
 */
export function inspectStagedImage(data: Uint8Array, mediaType: ChatImageMediaType): { width: number; height: number } {
  const size = SNIFFERS[mediaType](data)
  if (!size) throw new ChatImageError('image_format_mismatch')
  if (!Number.isInteger(size.width) || !Number.isInteger(size.height) || size.width <= 0 || size.height <= 0
    || size.width > CHAT_IMAGE_MAX_DIMENSION || size.height > CHAT_IMAGE_MAX_DIMENSION) {
    throw new ChatImageError('image_dimensions_invalid')
  }
  return size
}

/** Content digest of the decoded bytes; the same-id idempotency anchor of the staging route. */
export function chatImageDigest(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Stable server-side reference of one staged image; it is never a path and never a bearer URL. */
export function newChatImageId(): string {
  return `img_${randomBytes(16).toString('hex')}`
}
