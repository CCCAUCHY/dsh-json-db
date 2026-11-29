/**
 * JSON value helpers and immutable path operations used by the database.
 *
 * Paths are arrays of string segments. Object segments become own data
 * properties (never prototype assignments), array segments must be canonical
 * decimal indices, and deletes on arrays remove the element instead of leaving
 * a hole.
 *
 * @module dsh-json-db/json
 */

import { DbError } from './errors.js'

/** Normalize -0 to 0 so memory and serialized JSON agree. */
function normalizeNegativeZero(value) {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) value[index] = normalizeNegativeZero(value[index])
    return value
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const normalized = normalizeNegativeZero(value[key])
      if (normalized !== value[key]) defineOwn(value, key, normalized)
    }
  }
  return value
}

/** Deep-clone one lossless JSON value. */
export function cloneJson(value) {
  return normalizeNegativeZero(structuredClone(value))
}

/** Whether a value is a non-null, non-array object. */
export function isJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Define an own enumerable data property, safe for keys such as `__proto__`. */
function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

/** Structural equality for lossless JSON values, independent of object key order. */
export function deepEqual(left, right) {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index++) {
      if (!deepEqual(left[index], right[index])) return false
    }
    return true
  }
  if (!isJsonObject(left) || !isJsonObject(right)) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !deepEqual(left[key], right[key])) return false
  }
  return true
}

/**
 * Reject values JSON cannot represent losslessly (undefined, functions,
 * symbols, bigint, non-finite numbers, class instances, cyclic structures).
 * @param {unknown} value - candidate value.
 * @param {string} [label] - path used in the diagnostic.
 * @param {Set<object>} [seen] - recursion guard.
 */
export function assertJsonValue(value, label = 'value', seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new DbError('INVALID_VALUE', label + ' must be a finite JSON number')
    return
  }
  if (typeof value !== 'object') throw new DbError('INVALID_VALUE', label + ' is not a JSON value')
  if (seen.has(value)) throw new DbError('INVALID_VALUE', label + ' contains a cycle')
  seen.add(value)
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new DbError('INVALID_VALUE', label + ' contains symbol-keyed properties')
    }
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length || Object.getOwnPropertyNames(value).length !== value.length + 1) {
        throw new DbError('INVALID_VALUE', label + ' contains non-index properties')
      }
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new DbError('INVALID_VALUE', label + ' contains a sparse array')
        assertJsonValue(value[index], label + '[' + index + ']', seen)
      }
      return
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new DbError('INVALID_VALUE', label + ' must be a plain JSON object or array')
    }
    if (Object.getOwnPropertyNames(value).length !== Object.keys(value).length) {
      throw new DbError('INVALID_VALUE', label + ' contains non-enumerable properties')
    }
    for (const key of Object.keys(value)) {
      assertJsonValue(value[key], label + '.' + key, seen)
    }
  } finally {
    seen.delete(value)
  }
}

/** Read one own path from a JSON value. */
export function getAtPath(root, path) {
  let current = root
  for (const key of path) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return { found: false }
      const index = Number(key)
      if (index >= current.length || !Object.hasOwn(current, index)) return { found: false }
      current = current[index]
      continue
    }
    if (!isJsonObject(current) || !Object.hasOwn(current, key)) return { found: false }
    current = current[key]
  }
  return { found: true, value: current }
}

/**
 * Return a new root with the value at `path` replaced. Missing intermediate
 * objects are created; intermediate arrays are traversed by numeric segment.
 * @param {unknown} root - current JSON root.
 * @param {string[]} path - object/array path.
 * @param {unknown} value - replacement value.
 * @returns {unknown} the new root.
 */
export function setAtPath(root, path, value) {
  if (path.length === 0) throw new DbError('INVALID_PATH', 'path must not be empty')
  let current = isJsonObject(root) || Array.isArray(root) ? cloneJson(root) : {}
  const result = current
  for (let index = 0; index < path.length; index++) {
    const key = path[index]
    const last = index === path.length - 1
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) {
        throw new DbError('INVALID_PATH', 'cannot use non-numeric path segment ' + JSON.stringify(key) + ' on an array')
      }
      const arrayIndex = Number(key)
      if (!Number.isSafeInteger(arrayIndex)) {
        throw new DbError('INVALID_PATH', 'array index ' + JSON.stringify(key) + ' is not a safe integer')
      }
      if (arrayIndex > current.length) {
        throw new DbError('INVALID_PATH', 'array index ' + JSON.stringify(key) + ' would create a sparse array')
      }
      if (last) {
        current[arrayIndex] = cloneJson(value)
        continue
      }
      let child = current[arrayIndex]
      if (!isJsonObject(child) && !Array.isArray(child)) {
        child = {}
        current[arrayIndex] = child
      }
      current = child
      continue
    }
    if (!isJsonObject(current)) {
      throw new DbError('INVALID_PATH', 'cannot traverse a non-object value at ' + JSON.stringify(key))
    }
    if (last) {
      defineOwn(current, key, cloneJson(value))
      continue
    }
    let child = Object.hasOwn(current, key) ? current[key] : undefined
    if (!isJsonObject(child) && !Array.isArray(child)) {
      child = {}
      defineOwn(current, key, child)
    }
    current = child
  }
  return result
}

/**
 * Return a new root with `path` removed. Deleting an array element splices it
 * out; a missing path returns the original root and `found: false`.
 * @param {unknown} root - current JSON root.
 * @param {string[]} path - object/array path.
 * @returns {{root: unknown, found: boolean}}
 */
export function deleteAtPath(root, path) {
  if (path.length === 0) throw new DbError('INVALID_PATH', 'cannot delete a namespace root')
  const next = cloneJson(root)
  let current = next
  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index]
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return { root: next, found: false }
      const arrayIndex = Number(key)
      if (arrayIndex >= current.length || !Object.hasOwn(current, arrayIndex)) return { root: next, found: false }
      current = current[arrayIndex]
    } else if (isJsonObject(current) && Object.hasOwn(current, key)) {
      current = current[key]
    } else {
      return { root: next, found: false }
    }
    if (!isJsonObject(current) && !Array.isArray(current)) return { root: next, found: false }
  }
  const last = path[path.length - 1]
  if (Array.isArray(current)) {
    if (!/^(0|[1-9][0-9]*)$/.test(last)) return { root: next, found: false }
    const arrayIndex = Number(last)
    if (arrayIndex >= current.length || !Object.hasOwn(current, arrayIndex)) return { root: next, found: false }
    current.splice(arrayIndex, 1)
    return { root: next, found: true }
  }
  if (!isJsonObject(current) || !Object.hasOwn(current, last)) return { root: next, found: false }
  delete current[last]
  return { root: next, found: true }
}
