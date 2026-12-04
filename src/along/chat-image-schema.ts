/**
 * DDL of the chat image staging table (ATS-216, schema 29).
 *
 * One row per staged upload, anchored on `(user_id, event_id)`: the phone generates the candidate `event_id`
 * before uploading, so a lost staging response can be replayed with the same id — the same digest returns the
 * original reference, a different digest is a conflict. `status` tracks the row's life:
 * `staged` (uploaded, not yet bound to an accepted event) → `bound` (the event committed with this image) →
 * `delivered` (a Worker persisted the image into a DSH message). Only `staged` rows expire; a bound row keeps
 * its bytes until delivery confirms or the row fails, so a crash between accept and delivery can retry.
 */
export const CHAT_IMAGE_DDL = `
CREATE TABLE IF NOT EXISTS chat_image_stage (
  attachment_id     TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  device_id         TEXT NOT NULL,
  event_id          TEXT NOT NULL,
  workspace_version INTEGER NOT NULL,
  media_type        TEXT NOT NULL,
  bytes             INTEGER NOT NULL,
  width             INTEGER NOT NULL,
  height            INTEGER NOT NULL,
  digest            TEXT NOT NULL,
  data              BLOB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'staged' CHECK(status IN ('staged','bound','delivered','failed')),
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  bound_at          TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_image_stage_event ON chat_image_stage(user_id, event_id);
CREATE INDEX IF NOT EXISTS chat_image_stage_sweep ON chat_image_stage(status, expires_at);
`
