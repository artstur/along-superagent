import { z } from 'zod'

/** Stable client IDs shared across event validation and inbox lookup. */
export const EVENT_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
export const EVENT_ID_SCHEMA = z.string().regex(EVENT_ID_SHAPE)

export const LOCATION_EVENT_TYPE = 'along.location_observed'
