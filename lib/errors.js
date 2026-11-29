/**
 * Stable error codes shared by the JSON database and its model-facing tools.
 *
 * A code is part of the tool contract: callers can branch on `error.code`
 * while the message stays readable in a model transcript.
 *
 * @module dsh-json-db/errors
 */

/** A database or key error carrying a stable machine-readable code. */
export class DbError extends Error {
  /**
   * @param {string} code - stable uppercase error code.
   * @param {string} message - human-readable explanation.
   */
  constructor(code, message) {
    super(code + ': ' + message)
    this.name = 'DbError'
    this.code = code
  }
}
