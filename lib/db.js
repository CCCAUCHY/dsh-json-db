/**
 * dsh-json-db durable storage.
 *
 * A session namespace is a checkpoint plus at most two append-only redo files.
 * The checkpoint is the state at a known journal sequence; a redo file starts
 * with a header containing the SHA-256 of the checkpoint bytes it replays.
 * When a redo file reaches the configured size, a new checkpoint is written,
 * a new redo file is started, and the old redo file is removed.
 *
 * @module dsh-json-db/db
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DbError } from './errors.js'
import { assertJsonValue, cloneJson, deleteAtPath, getAtPath, isJsonObject, setAtPath } from './json.js'

const REDO_VERSION = 1
const CHECKPOINT_NAME = 'checkpoint.json'
const DEFAULT_MAX_REDO_BYTES = 16 * 1024 * 1024
const REDO_PATTERN = /^redo-([0-9]{6})\.jsonl$/

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** Resolve the configured data directory against DSH_HOME. */
export function resolveDataDir(configured) {
  const text = typeof configured === 'string' ? configured.trim() : ''
  if (text === '') return join(dshHome(), '.dsh-json-db')
  return isAbsolute(text) ? text : resolve(dshHome(), text)
}

function globalFilePath(dataDir) {
  return join(dataDir, 'global.json')
}

/** Directory that stores one session namespace. */
export function sessionNamespaceDir(dataDir, sessionId) {
  return join(dataDir, 'sessions', namespaceDirName(sessionId))
}

/** A filesystem-safe directory name for a session id. */
function namespaceDirName(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new DbError('INVALID_SESSION', 'session id must be a non-empty string')
  }
  const readable = /^[A-Za-z0-9_-]+$/.test(sessionId)
    && !sessionId.startsWith('b64-')
    && sessionId !== '.'
    && sessionId !== '..'
    && sessionId.length <= 120
  if (readable) return sessionId
  return 'b64-' + Buffer.from(sessionId, 'utf8').toString('base64url')
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function serializeCheckpoint(state) {
  return JSON.stringify(state, null, 2) + '\n'
}

function redoFileName(fileSeq) {
  return 'redo-' + String(fileSeq).padStart(6, '0') + '.jsonl'
}

function redoFileSeq(name) {
  const match = REDO_PATTERN.exec(name)
  return match === null ? undefined : Number(match[1])
}

async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function writeBytesAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp'
  const handle = await open(temporary, 'w', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  try {
    const directory = await open(dirname(path), 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  } catch {
    // Directory fsync is best effort on filesystems that do not permit it.
  }
}

async function listRedoFiles(directory) {
  let names
  try {
    names = await readdir(directory)
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return []
    throw error
  }
  return names
    .map(name => ({ name, seq: redoFileSeq(name) }))
    .filter(item => item.seq !== undefined)
    .sort((left, right) => left.seq - right.seq)
    .map(item => ({ seq: item.seq, path: join(directory, item.name) }))
}

/** Parse one timestamp argument to epoch milliseconds. */
function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const text = value.trim()
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(text)
    if (match !== null) {
      const year = Number(match[1])
      const month = Number(match[2])
      const day = Number(match[3])
      const hour = Number(match[4])
      const minute = Number(match[5])
      const second = Number(match[6])
      const offset = match[7]
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
      const offsetHour = offset === 'Z' ? 0 : Number(offset.slice(1, 3))
      const offsetMinute = offset === 'Z' ? 0 : Number(offset.slice(-2))
      if (month >= 1 && month <= 12 && day >= 1 && day <= monthDays[month - 1]
        && hour <= 23 && minute <= 59 && second <= 59
        && offsetHour <= 23 && offsetMinute <= 59) {
        const parsed = Date.parse(text)
        if (!Number.isNaN(parsed)) return parsed
      }
    }
  }
  throw new DbError('INVALID_TIMESTAMP', 'timestamp must be a valid ISO-8601 timestamp or epoch milliseconds')
}

function parseRedoHeader(header, path, expectedFile) {
  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' has no object header')
  }
  if (header.type !== 'redo-header' || header.v !== REDO_VERSION) {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' has an invalid header')
  }
  if (!Number.isInteger(header.file) || header.file !== expectedFile) {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' has an invalid file sequence')
  }
  if (!Number.isInteger(header.baseSeq) || header.baseSeq < 0) {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' has an invalid base sequence')
  }
  if (typeof header.checkpointHash !== 'string' || !/^[0-9a-f]{64}$/.test(header.checkpointHash)) {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' has an invalid checkpoint hash')
  }
  if (header.baseAt !== null && (typeof header.baseAt !== 'string' || Number.isNaN(Date.parse(header.baseAt)))) {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' has an invalid base timestamp')
  }
  return header
}

function applyRecord(state, record, expectedSeq, lineNumber) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' is not a JSON object')
  }
  if (record.v !== REDO_VERSION) {
    throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' has an unsupported version')
  }
  if (record.seq !== expectedSeq) {
    throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' has seq ' + String(record.seq) + ', expected ' + String(expectedSeq))
  }
  if (typeof record.at !== 'string' || Number.isNaN(Date.parse(record.at))) {
    throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' has an invalid timestamp')
  }
  if (record.op !== 'put' && record.op !== 'del') {
    throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' has an unknown operation')
  }
  if (typeof record.key !== 'string' || !Array.isArray(record.path)
    || record.path.length === 0
    || record.path.some(part => typeof part !== 'string' || part.length === 0 || part.includes('@'))) {
    throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' has an invalid key or path')
  }
  if (record.op === 'put') {
    if (!Object.hasOwn(record, 'value')) {
      throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' is missing its value')
    }
    try {
      assertJsonValue(record.value)
      return setAtPath(state, record.path, record.value)
    } catch (error) {
      throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' has an invalid value or path: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const result = deleteAtPath(state, record.path)
  if (!result.found) {
    throw new DbError('CORRUPT_REDO', 'redo line ' + lineNumber + ' deletes a missing key')
  }
  return result.root
}

async function readRedo(path, fileSeq) {
  const text = await readFile(path, 'utf8')
  const lines = text.split('\n')
  if (lines.length === 0 || lines[0].trim() === '') {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' is empty')
  }
  let header
  try {
    header = JSON.parse(lines[0])
  } catch {
    throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' has an invalid header')
  }
  const checked = parseRedoHeader(header, path, fileSeq)
  const records = []
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]
    if (line === '') continue
    if (index === lines.length - 1 && line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch (error) {
      throw new DbError('CORRUPT_REDO', 'redo file ' + path + ' line ' + String(index + 1) + ' is not valid JSON')
    }
    records.push({ record, lineNumber: index + 1 })
  }
  return { header: checked, records }
}

/** Resolve a replay request to a sequence number. */
function resolveTarget(baseSeq, latestSeq, records, checkpointAt, seq, timestamp) {
  if (seq !== undefined && timestamp !== undefined) {
    throw new DbError('INVALID_ARGUMENT', 'pass either seq or timestamp, not both')
  }
  if (seq !== undefined) {
    if (!Number.isInteger(seq) || seq < 0) throw new DbError('INVALID_SEQ', 'seq must be a non-negative integer')
    if (seq < baseSeq) throw new DbError('HISTORY_UNAVAILABLE', 'history before journal seq ' + String(baseSeq) + ' is no longer available')
    return Math.min(seq, latestSeq)
  }
  if (timestamp !== undefined) {
    const targetMillis = parseTimestamp(timestamp)
    if (checkpointAt !== null && targetMillis < Date.parse(checkpointAt)) {
      throw new DbError('HISTORY_UNAVAILABLE', 'history before the checkpoint timestamp is no longer available')
    }
    let target = baseSeq
    for (const { record } of records) {
      if (Date.parse(record.at) <= targetMillis) target = record.seq
    }
    return target
  }
  return latestSeq
}

/** Rebuild a state at one sequence from a checkpoint and the current redo records. */
function stateAt(checkpointState, records, baseSeq, targetSeq) {
  if (targetSeq <= baseSeq) return cloneJson(checkpointState)
  let state = cloneJson(checkpointState)
  for (const { record, lineNumber } of records) {
    if (record.seq > targetSeq) break
    state = applyRecord(state, record, record.seq, lineNumber)
  }
  return state
}

/** One session namespace: checkpoint plus a bounded append-only redo history. */
export class SessionDatabase {
  /**
   * @param {string} directory - namespace directory.
   * @param {{maxRedoBytes?: number}} [options]
   */
  constructor(directory, options = {}) {
    this.directory = directory
    this.checkpointPath = join(directory, CHECKPOINT_NAME)
    this.maxRedoBytes = options.maxRedoBytes ?? DEFAULT_MAX_REDO_BYTES
    if (!Number.isSafeInteger(this.maxRedoBytes) || this.maxRedoBytes < 1) {
      throw new DbError('INVALID_ARGUMENT', 'maxRedoBytes must be a positive safe integer')
    }
    this.checkpointState = {}
    this.checkpointAt = null
    this.checkpointHash = undefined
    this.state = {}
    this.records = []
    this.baseSeq = 0
    this.seq = 0
    this.redoPath = undefined
    this.redoSeq = 0
    this.exists = false
    this.opened = false
    this.openPromise = undefined
    this.lock = Promise.resolve()
  }

  /**
   * Open (or reuse) a namespace. create:false never creates files.
   * @param {{create?: boolean}} [options]
   * @returns {Promise<this>}
   */
  open(options = {}) {
    const create = options.create !== false
    if (this.opened) {
      if (create && !this.exists) return this._createEmpty()
      if (create && this.redoPath === undefined) return this._createRedoForCurrent()
      return Promise.resolve(this)
    }
    this.openPromise ??= this._open(create).then(() => {
      this.opened = true
      return this
    }, error => {
      this.openPromise = undefined
      throw error
    })
    return this.openPromise
  }

  async _createEmpty() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const state = {}
    const bytes = Buffer.from(serializeCheckpoint(state), 'utf8')
    const hash = sha256(bytes)
    await writeBytesAtomic(this.checkpointPath, bytes)
    await this._createRedo(1, 0, null, hash)
    this.checkpointState = state
    this.checkpointAt = null
    this.checkpointHash = hash
    this.state = state
    this.baseSeq = 0
    this.seq = 0
    this.exists = true
    return this
  }

  async _createRedoForCurrent() {
    const hash = this.checkpointHash ?? sha256(Buffer.from(serializeCheckpoint(this.checkpointState), 'utf8'))
    await this._createRedo(this.redoSeq + 1 || 1, this.baseSeq, this.checkpointAt, hash)
    this.checkpointHash = hash
    return this
  }

  async _createRedo(fileSeq, baseSeq, baseAt, checkpointHash) {
    const path = join(this.directory, redoFileName(fileSeq))
    const header = {
      type: 'redo-header',
      v: REDO_VERSION,
      file: fileSeq,
      baseSeq,
      baseAt,
      checkpointHash,
      createdAt: new Date().toISOString(),
    }
    await writeBytesAtomic(path, Buffer.from(JSON.stringify(header) + '\n', 'utf8'))
    this.redoPath = path
    this.redoSeq = fileSeq
    return this
  }

  async _open(create) {
    const legacyState = await readTextIfExists(join(this.directory, 'state.json'))
    if (legacyState !== undefined) throw new DbError('CORRUPT_STATE', 'state.json is not supported by the segmented storage format')
    const legacyRedo = await readTextIfExists(join(this.directory, 'redo.jsonl'))
    if (legacyRedo !== undefined) throw new DbError('CORRUPT_REDO', 'redo.jsonl is not supported by the segmented storage format')
    const checkpointText = await readTextIfExists(this.checkpointPath)
    if (checkpointText === undefined) {
      const entries = await listRedoFiles(this.directory)
      if (entries.length > 0) throw new DbError('CORRUPT_REDO', 'redo files exist without checkpoint.json')
      if (!create) {
        this.checkpointState = {}
        this.state = {}
        this.records = []
        this.baseSeq = 0
        this.seq = 0
        this.exists = false
        return this
      }
      await this._createEmpty()
      return this
    }

    let checkpointState
    try {
      checkpointState = JSON.parse(checkpointText)
    } catch {
      throw new DbError('CORRUPT_STATE', 'checkpoint.json is not valid JSON')
    }
    if (!isJsonObject(checkpointState)) throw new DbError('CORRUPT_STATE', 'checkpoint.json must contain a JSON object')
    const checkpointBytes = Buffer.from(checkpointText, 'utf8')
    const checkpointHash = sha256(checkpointBytes)
    const entries = await listRedoFiles(this.directory)
    if (entries.length > 2) throw new DbError('CORRUPT_REDO', 'more than two redo files are present')

    const candidates = []
    for (const entry of entries) {
      const parsed = await readRedo(entry.path, entry.seq)
      if (parsed.header.checkpointHash === checkpointHash) candidates.push({ entry, parsed })
    }
    if (candidates.length === 0) {
      if (entries.length === 0 && Object.keys(checkpointState).length === 0) {
        this.checkpointState = checkpointState
        this.state = checkpointState
        this.records = []
        this.baseSeq = 0
        this.seq = 0
        this.checkpointAt = null
        this.checkpointHash = checkpointHash
        this.exists = true
        if (create) await this._createRedoForCurrent()
        return this
      }
      throw new DbError('CORRUPT_REDO', 'no redo file matches checkpoint.json')
    }

    // If the old and new checkpoint bytes happen to be identical, both redo
    // files can match the same hash; the highest file sequence is current.
    candidates.sort((left, right) => right.entry.seq - left.entry.seq)
    if (create) {
      for (const item of entries) {
        if (item.seq !== candidates[0].entry.seq) await unlink(item.path).catch(() => {})
      }
    }

    const { entry, parsed } = candidates[0]
    this.checkpointState = checkpointState
    this.checkpointAt = parsed.header.baseAt
    this.checkpointHash = checkpointHash
    this.baseSeq = parsed.header.baseSeq
    this.redoPath = entry.path
    this.redoSeq = entry.seq
    this.records = parsed.records
    let state = checkpointState
    let expected = parsed.header.baseSeq + 1
    for (const item of parsed.records) {
      state = applyRecord(state, item.record, expected, item.lineNumber)
      expected++
    }
    this.state = state
    this.seq = expected - 1
    this.exists = true
    return this
  }

  /** Serialize one operation against memory and files. */
  _locked(run) {
    const next = this.lock.then(run, run)
    this.lock = next.then(() => undefined, () => undefined)
    return next
  }

  async _appendRecord(record) {
    if (this.redoPath === undefined) await this._createRedoForCurrent()
    const handle = await open(this.redoPath, 'a', 0o600)
    try {
      await handle.writeFile(JSON.stringify(record) + '\n', 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  async _commit(record, nextState) {
    await this._appendRecord(record)
    this.records.push({ record, lineNumber: this.records.length + 1 })
    this.seq = record.seq
    this.state = nextState
    if ((await stat(this.redoPath)).size >= this.maxRedoBytes) {
      await this._rotate()
    }
    return record
  }

  async _rotate() {
    const bytes = Buffer.from(serializeCheckpoint(this.state), 'utf8')
    const hash = sha256(bytes)
    const nextSeq = this.redoSeq + 1
    const oldPath = this.redoPath
    const lastAt = this.records.length > 0 ? this.records[this.records.length - 1].record.at : this.checkpointAt
    const nextPath = join(this.directory, redoFileName(nextSeq))
    const header = {
      type: 'redo-header',
      v: REDO_VERSION,
      file: nextSeq,
      baseSeq: this.seq,
      baseAt: lastAt,
      checkpointHash: hash,
      createdAt: new Date().toISOString(),
    }
    await writeBytesAtomic(nextPath, Buffer.from(JSON.stringify(header) + '\n', 'utf8'))
    try {
      await writeBytesAtomic(this.checkpointPath, bytes)
    } catch (error) {
      await unlink(nextPath).catch(() => {})
      throw new DbError('STORAGE_ERROR', 'could not write checkpoint: ' + (error instanceof Error ? error.message : String(error)))
    }
    this.checkpointState = cloneJson(this.state)
    this.checkpointAt = lastAt
    this.checkpointHash = hash
    this.baseSeq = this.seq
    this.records = []
    this.redoPath = nextPath
    this.redoSeq = nextSeq
    await unlink(oldPath).catch(() => {})
  }

  /**
   * Read one path, optionally replaying within the available checkpoint window.
   * @param {string[]} path
   * @param {{seq?: number, timestamp?: string|number}} [options]
   */
  read(path, options = {}) {
    return this._locked(async () => {
      if (!Array.isArray(path) || path.some(part => typeof part !== 'string')) {
        throw new DbError('INVALID_KEY', 'path must be an array of strings')
      }
      const targetSeq = resolveTarget(this.baseSeq, this.seq, this.records, this.checkpointAt, options.seq, options.timestamp)
      const state = targetSeq === this.seq ? this.state : stateAt(this.checkpointState, this.records, this.baseSeq, targetSeq)
      const result = getAtPath(state, path)
      const targetRecord = this.records.find(item => item.record.seq === targetSeq)?.record
      return {
        found: result.found,
        ...result.found ? { value: cloneJson(result.value) } : {},
        seq: targetSeq,
        at: targetRecord === undefined ? (targetSeq === this.baseSeq ? this.checkpointAt : null) : targetRecord.at,
      }
    })
  }

  /** Create or replace one path. */
  put(path, value, options = {}) {
    return this._locked(async () => {
      if (!Array.isArray(path) || path.some(part => typeof part !== 'string')) {
        throw new DbError('INVALID_KEY', 'path must be an array of strings')
      }
      if (path.length === 0) throw new DbError('INVALID_KEY', 'put key must not be empty')
      assertJsonValue(value)
      await this.open({ create: true })
      const before = getAtPath(this.state, path)
      const next = setAtPath(this.state, path, value)
      const record = {
        v: REDO_VERSION,
        seq: this.seq + 1,
        at: new Date().toISOString(),
        op: 'put',
        key: typeof options.key === 'string' ? options.key : path.join('.'),
        path: [...path],
        value: cloneJson(value),
      }
      await this._commit(record, next)
      return { action: before.found ? 'overwritten' : 'created', seq: record.seq, at: record.at }
    })
  }

  /** Remove one existing path. */
  del(path, options = {}) {
    return this._locked(async () => {
      if (!Array.isArray(path) || path.some(part => typeof part !== 'string')) {
        throw new DbError('INVALID_KEY', 'path must be an array of strings')
      }
      if (path.length === 0) throw new DbError('INVALID_KEY', 'cannot delete a namespace root')
      await this.open({ create: false })
      if (!this.exists) return { deleted: false, seq: this.seq, at: null }
      const result = deleteAtPath(this.state, path)
      if (!result.found) return { deleted: false, seq: this.seq, at: null }
      const record = {
        v: REDO_VERSION,
        seq: this.seq + 1,
        at: new Date().toISOString(),
        op: 'del',
        key: typeof options.key === 'string' ? options.key : path.join('.'),
        path: [...path],
      }
      await this._commit(record, result.root)
      return { deleted: true, seq: record.seq, at: record.at }
    })
  }
}

/**
 * Create one plugin-instance-local cache of writers. Keeping the cache out of
 * module scope makes plugin reload/HMR dispose its state with the plugin.
 */
export function createSessionDatabaseCache() {
  const databases = new Map()
  return function sessionDatabase(directory, options = {}) {
    let database = databases.get(directory)
    if (database === undefined) {
      database = new SessionDatabase(directory, options)
      databases.set(directory, database)
    }
    return database
  }
}

/** The user-editable, session-read-only global namespace. */
export class GlobalStore {
  constructor(dataDir) {
    this.path = globalFilePath(dataDir)
  }

  async ensure() {
    const text = await readTextIfExists(this.path)
    if (text !== undefined) return
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    let handle
    try {
      handle = await open(this.path, 'wx', 0o600)
      await handle.writeFile('{}\n', 'utf8')
      await handle.sync()
    } catch (error) {
      if (error === null || typeof error !== 'object' || error.code !== 'EEXIST') throw error
    } finally {
      if (handle !== undefined) await handle.close()
    }
  }

  async read() {
    const text = await readTextIfExists(this.path)
    if (text === undefined) return {}
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new DbError('CORRUPT_GLOBAL', 'global.json is not valid JSON')
    }
    if (!isJsonObject(parsed)) throw new DbError('CORRUPT_GLOBAL', 'global.json must contain a JSON object')
    return parsed
  }
}
