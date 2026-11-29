/**
 * Dotted-key parsing for the database tools.
 *
 * A key read by `get` is a dotted path. Without a leading `@`, the path lives
 * in the caller's session namespace. A leading `@` selects the global file or
 * another session by its full id:
 *
 * - `notes.today`            → current session, ["notes","today"]
 * - `@<exact-session-id>.notes` → session with that exact DSH id, ["notes"]
 *   (both `session-<uuid>` and a bare UUID are exact ids)
 * - `@global.notes`          → global.json, ["notes"]
 *
 * Put and del only accept session keys and reject every `@` character.
 *
 * @module dsh-json-db/keys
 */

import { DbError } from './errors.js'

/** Split a dotted path into non-empty segments. */
function splitDottedPath(text) {
  if (typeof text !== 'string') throw new DbError('INVALID_KEY', 'key must be a string')
  if (text === '') return []
  if (text.startsWith('.') || text.endsWith('.') || text.includes('..')) {
    throw new DbError('INVALID_KEY', 'key must not contain empty path segments')
  }
  const segments = text.split('.')
  for (const segment of segments) {
    if (segment.includes('@')) {
      throw new DbError('INVALID_KEY', 'key must not contain "@" inside a path segment')
    }
  }
  return segments
}

/**
 * Parse one get key into a target.
 * @param {string} raw
 * @returns {{namespace: 'session'|'global', id?: string|null, path: string[]}}
 */
export function parseGetKey(raw) {
  if (typeof raw !== 'string') throw new DbError('INVALID_KEY', 'key must be a string')
  if (raw === '') throw new DbError('INVALID_KEY', 'key must not be empty')
  if (!raw.startsWith('@')) {
    return { namespace: 'session', id: null, path: splitDottedPath(raw) }
  }
  const body = raw.slice(1)
  if (body === '') throw new DbError('INVALID_KEY', 'key must name a namespace after "@"')
  if (body.endsWith('.') || body.includes('..')) {
    throw new DbError('INVALID_KEY', 'key must not contain empty path segments')
  }
  const dot = body.indexOf('.')
  const head = dot < 0 ? body : body.slice(0, dot)
  const path = dot < 0 ? [] : splitDottedPath(body.slice(dot + 1))
  if (head === '') throw new DbError('INVALID_KEY', 'key must name a session id or @global after "@"')
  if (head === 'global') return { namespace: 'global', path }
  const SESSION_ID = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!SESSION_ID.test(head)) throw new DbError('INVALID_KEY', 'invalid DSH session id ' + JSON.stringify(head))
  return { namespace: 'session', id: head, path }
}

/**
 * Parse one put/del key. These operations always address the caller's own
 * session namespace, so any `@` is rejected.
 * @param {string} raw
 * @returns {string[]}
 */
export function parseWriteKey(raw) {
  if (typeof raw !== 'string') throw new DbError('INVALID_KEY', 'key must be a string')
  if (raw.includes('@')) throw new DbError('INVALID_KEY', 'put/del keys must not contain "@"')
  const path = splitDottedPath(raw)
  if (path.length === 0) throw new DbError('INVALID_KEY', 'put/del key must not be empty')
  return path
}
